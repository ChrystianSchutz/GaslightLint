// OpenCode 2 adapter (server plugin, @opencode/plugin 2.4.x API). No npm imports: `Plugin.define` is an identity
// function, so the default export is the plain {id, setup} object.
//
// Context:
//   - real user prompts: session hook "prompt" (runs before the prompt is admitted, so the engine snapshots the git
//     tree before the agent edits anything). Synthetic messages (ours) never pass through this hook.
//   - history at stop time: ctx.session.context({sessionID}) -> SessionMessageInfo[]: "user" (human) vs "synthetic"
//     (plugin/system) authorship is native; "assistant" content has text and tool parts (tool state.status error ->
//     tool evidence, as are shell calls with a non-zero exit; the `subagent` tool -> delegations: it runs in the
//     background, its result returns as a synthetic <background-result> notice (metadata.childID), else the child
//     Session's last text via context({sessionID: child})).
// Review time: session hook "experimental.idle" (model work done, no pending input, just before idle).
// Resume: ctx.session.synthetic({sessionID, text, delivery:"steer"}) inside the idle hook; OpenCode runs the admitted
//   synthetic input in the same execution instead of going idle (also in `opencode run`).
// Notify (no resume): server plugins have no toast API (toasts exist only for GUI plugins), and every synthetic
//   message starts a model turn, even with resume:false (tested: posting the note as a synthetic message made the agent
//   answer it, go idle, get reviewed again, and loop). So a note is display-only: stderr of the server (visible with
//   `--standalone --print-logs`), GASLIGHT_LOG, and the session metadata key `gaslightLint` (ctx.session.update).
// Loop guards: the engine allows one repair per user prompt; the adapter injects at most one synthetic per user prompt
//   and never reviews the same final assistant message twice (a background notice can wake the session again).
import {Engine, REPAIR_MARK} from '../../src/engine.mjs';
import {loadConfig, disabled} from '../../src/config.mjs';
import fs from 'node:fs';
import path from 'node:path';

const DELEGATE_TOOL = /^(task|agent|subagent|delegate)$/i;
const DENIED = /permission denied|EACCES|EPERM|operation not permitted|access is denied|rejected by (the )?user/i;

const textOf = content => (content || []).filter(c => c?.type === 'text').map(c => c.text || '').join('\n').trim();
const toolOutput = state => [state?.error?.message, textOf(state?.content)].filter(Boolean).join('\n');
const cmdOf = input => String(input?.command ?? input?.filePath ?? input?.path ?? JSON.stringify(input ?? '')).slice(0, 400);

export function extract(messages) {
  const out = {userPrompts: [], assistantTexts: [], toolEvidence: [], delegations: [], lastInput: null, lastAssistantID: null};
  const results = new Map(); // child sessionID -> subagent result text
  for (const m of messages || []) {
    if (m.type === 'user') { out.userPrompts.push(m.text || ''); out.lastInput = m; }
    else if (m.type === 'synthetic') {
      out.lastInput = m;
      // Subagents run in the background; their result comes back as a synthetic <background-result> notice.
      const child = m.metadata?.source === 'subagent' && m.metadata?.childID;
      if (child) results.set(child, String(m.text || '').replace(/^<background-result[^>]*>\n?/, '').replace(/<\/background-result>\s*$/, '').trim());
    }
    else if (m.type === 'assistant') {
      const t = textOf(m.content);
      if (t) { out.assistantTexts.push(t); out.lastAssistantID = m.id; }
      for (const c of m.content || []) {
        if (c?.type !== 'tool') continue;
        const st = c.state || {};
        const md = st.metadata || {};
        const child = md.childSessionID || md.sessionID || md.sessionId;
        if (DELEGATE_TOOL.test(c.name) || md.childSessionID) {
          out.delegations.push({agent: st.input?.subagent_type || st.input?.agent || md.agent || c.name, request: st.input?.prompt || st.input?.description || '',
            response: toolOutput(st), child});
        } else {
          const failed = st.status === 'error' || (typeof md.exit === 'number' && md.exit !== 0);
          if (failed || (st.status === 'completed' && DENIED.test(textOf(st.content).slice(0, 2000))))
            out.toolEvidence.push({tool: c.name, command: cmdOf(st.input), error: failed, output: toolOutput(st)});
        }
      }
    }
  }
  for (const d of out.delegations) if (d.child && results.has(d.child)) { d.response = results.get(d.child); d.resolved = true; }
  return out;
}

// Denied tools are removed from the agent's toolset, so a real permission block leaves no failed tool call.
// The client's permission config is the evidence: only the `permission` keys are read (never API keys).
// The project config is read as it was at task start (readProject), so an executor cannot add a "deny" during
// the task to excuse itself; global config and OPENCODE_CONFIG_CONTENT live outside the workspace.
export function deniedPermissions(cwd, home = process.env.USERPROFILE || process.env.HOME || '',
  readProject = f => fs.readFileSync(path.join(cwd, f), 'utf8')) {
  const texts = [];
  for (const f of ['opencode.json', 'opencode.jsonc']) { try { texts.push(fs.readFileSync(path.join(home, '.config', 'opencode', f), 'utf8')); } catch {} }
  for (const f of ['opencode.json', 'opencode.jsonc']) { try { const t = readProject(f); if (t != null) texts.push(t); } catch {} }
  const perms = {};
  const take = p => { if (p && typeof p === 'object') for (const [k, v] of Object.entries(p)) perms[k] = v; else if (typeof p === 'string') perms['*'] = p; };
  for (const t of texts) {
    try { take(JSON.parse(t.replace(/^\s*\/\/.*$/gm, '')).permission); } catch {}
  }
  try { take(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').permission); } catch {}
  return Object.entries(perms).filter(([, v]) => v === 'deny').map(([k]) => k);
}

function trace(cfg, entry) {
  if (!cfg.log) return;
  try { fs.appendFileSync(cfg.log, JSON.stringify({at: new Date().toISOString(), client: 'opencode', adapter: true, ...entry}) + '\n'); } catch {}
}

export default {
  id: 'gaslight-lint',
  setup: async ctx => {
    if (disabled()) return;
    const cfg = loadConfig('opencode');
    const cwd = ctx.location?.directory || process.cwd();
    const engineFor = sessionID => new Engine({sessionId: sessionID, cwd, cfg});
    const parents = new Map();      // sessionID -> parentID|null (subagent child sessions are not reviewed)
    const repairs = new Map();      // sessionID -> number of user prompts when we last injected a repair request
    const isChild = async sessionID => {
      if (!parents.has(sessionID)) {
        try { parents.set(sessionID, (await ctx.session.get({sessionID}))?.parentID || null); } catch { parents.set(sessionID, null); }
      }
      return !!parents.get(sessionID);
    };

    await ctx.session.hook('prompt', async input => {
      try {
        if (await isChild(input.sessionID)) return;
        const text = input.prompt?.text || '';
        trace(cfg, {event: 'prompt', session: input.sessionID, chars: text.length});
        const engine = engineFor(input.sessionID);
        let earlier = [];
        if (!engine.state.prompts.length) try { earlier = extract(await ctx.session.context({sessionID: input.sessionID})).userPrompts; } catch {}
        engine.userPrompt(text, earlier); // ignores texts carrying REPAIR_MARK; earlier prompts make the baseline report-only
      } catch (e) { trace(cfg, {event: 'error', where: 'prompt', message: e.message}); }
    });

    await ctx.session.hook('experimental.idle', async ({sessionID, background}) => {
      try {
        if (await isChild(sessionID)) return;
        if ((background || []).some(b => b.sessionID === sessionID && b.kind === 'subagent')) return; // the hook runs again when they finish
        const messages = await ctx.session.context({sessionID});
        if (process.env.GASLIGHT_OC_DUMP) try {
          fs.writeFileSync(process.env.GASLIGHT_OC_DUMP, JSON.stringify(messages, null, 1));
          fs.writeFileSync(process.env.GASLIGHT_OC_DUMP + '.session.json', JSON.stringify(await ctx.session.get({sessionID}), null, 1));
        } catch {}
        const t = extract(messages);
        for (const d of t.delegations) { // tool output is only a "running in the background" notice: read the child session
          if (d.resolved || !d.child) continue;
          try { d.response = extract(await ctx.session.context({sessionID: d.child})).assistantTexts.at(-1) || d.response; } catch {}
        }
        // This idle follows our own repair request when the latest input in the session is our synthetic message.
        const continued = t.lastInput?.type === 'synthetic' && String(t.lastInput.text || '').includes(REPAIR_MARK);
        const engine = engineFor(sessionID);
        if (t.lastAssistantID && engine.state.ocLastReviewed === t.lastAssistantID) return trace(cfg, {event: 'idle-skip', session: sessionID, reason: 'already reviewed'});
        const ws = engine.workspace(), base = engine.state.taskTree;
        const denied = deniedPermissions(cwd, undefined, ws && base && !engine.state.lateBaseline ? f => ws.show(base, f) : () => null); // no clean task-start snapshot: global config only
        if (denied.length) t.toolEvidence.unshift({tool: 'client', command: 'OpenCode permission config', error: true,
          output: `permission set to "deny" for: ${denied.join(', ')} (these tools are removed from the agent's toolset)`});
        const d = await engine.stop({finalMessage: t.assistantTexts.at(-1) || '', assistantMessages: t.assistantTexts.slice(0, -1),
          delegations: t.delegations, toolEvidence: t.toolEvidence, prompts: t.userPrompts, continued});
        engine.update(state => { state.ocLastReviewed = t.lastAssistantID; }); // locked: keeps prompts recorded meanwhile
        const promptCount = engine.state.prompts.length;
        trace(cfg, {event: 'idle', session: sessionID, continued, action: d.action, round: d.round});
        if (d.action === 'block' && repairs.get(sessionID) !== promptCount) { // adapter-side guard: at most one injection per user prompt
          repairs.set(sessionID, promptCount);
          await ctx.session.synthetic({sessionID, text: d.reason, description: 'GaslightLint review: repair request', delivery: 'steer',
            metadata: {gaslightLint: 'repair'}});
        } else if (d.action === 'notify' || d.action === 'block') await notify(sessionID, d.message || d.reason, d);
      } catch (e) {
        trace(cfg, {event: 'error', where: 'idle', message: e.message});
        await notify(sessionID, 'GaslightLint unavailable: ' + e.message);
      }
    });

    async function notify(sessionID, message, d = {}) {
      process.stderr.write(`
${message}
`);
      trace(cfg, {event: 'notify', session: sessionID, message});
      try { await ctx.session.update({sessionID, metadata: {gaslightLint: {at: new Date().toISOString(), round: d.round ?? null, message}}}); }
      catch (e) { trace(cfg, {event: 'error', where: 'notify', message: e.message}); }
    }
  },
};
