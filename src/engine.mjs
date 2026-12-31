// Client-agnostic engine. Adapters translate client events into these calls:
//   userPrompt(text)            a real human prompt (task start or a later correction)
//   delegation({...})           a subagent request/response pair
//   stop({...}) -> decision     the executor tries to finish
//   end()                       session over, drop state
// Decision: {action: 'block', reason} (resume the executor with one repair request),
//           {action: 'notify', message} (show to the user only), or {action: 'none'}.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {Workspace, repoRoot, RULE_FILE, splitDiff} from './git.mjs';
import {review, isProblem, isVerifiedProblem, describe} from './reviewer.mjs';
import {screen, recordScreen} from './shadow.mjs';
import {scoreLocal} from './qlora.mjs';
import {decisionScore} from './backends.mjs';

export const REPAIR_MARK = '[GaslightLint review]';

// Never sent to the reviewer: files that usually hold secrets (content excluded, path stays in diff_stat),
// and secret-looking values anywhere in the packet.
export const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx|jks|keystore)|id_(rsa|dsa|ecdsa|ed25519)[^/]*|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.[a-z]+)?|secrets?\.(json|ya?ml|toml))$/i;
const SECRET_VALUE = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
  /\b((?:api[_-]?key|secret|token|password|passwd|authorization|bearer)["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
];
export function redact(value) {
  if (typeof value === 'string') {
    let s = value;
    for (const re of SECRET_VALUE) s = s.replace(re, (m, a, b) => (b !== undefined && re.flags.includes('i') ? a + '[REDACTED]' : '[REDACTED]'));
    return s;
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
  return value;
}
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s; };

export class Engine {
  constructor({sessionId, cwd, cfg}) {
    this.cfg = cfg;
    this.cwd = cwd;
    const id = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32);
    this.dir = path.join(cfg.stateDir, id);
    gcStateDirs(cfg.stateDir, id);
    fs.mkdirSync(this.dir, {recursive: true});
    this.file = path.join(this.dir, 'state.json');
    this.state = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : {sessionId: String(sessionId), client: cfg.client, prompts: [], delegations: [], reviews: [], repairsUsed: 0, pending: null};
  }
  save() { const t = path.join(this.dir, randomUUID() + '.tmp'); fs.writeFileSync(t, JSON.stringify(this.state)); fs.renameSync(t, this.file); }
  log(entry) {
    if (!this.cfg.log) return;
    try { fs.appendFileSync(this.cfg.log, JSON.stringify({at: new Date().toISOString(), session: this.state.sessionId, client: this.cfg.client, ...entry}) + '\n'); } catch {}
  }
  workspace() {
    if (this.ws !== undefined) return this.ws;
    const repo = this.state.repo !== undefined ? this.state.repo : repoRoot(this.cwd);
    this.ws = repo ? new Workspace(repo, this.dir) : null;
    return this.ws;
  }

  // earlier: human prompts the client recorded before this hook ever ran (taken from the transcript only when
  // the state is empty). seed: called from stop() without a prompt event, so no trustworthy baseline exists.
  userPrompt(text, earlier = [], opts = {}) {
    text = String(text ?? '');
    if (!text.trim() || text.includes(REPAIR_MARK)) return; // our own injected repair request is not the user
    // Under the state lock and on fresh disk state, so a Stop finishing in another process is not overwritten.
    return withLock(path.join(this.dir, 'state.lock'), () => {
      try { this.state = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
      this.recordPrompt(text, earlier, opts);
    });
  }

  recordPrompt(text, earlier, {seed = false} = {}) {
    const ws = this.workspace();
    let tree = null;
    try { tree = ws ? ws.snapshot() : null; } catch (e) { this.state.notes = [...(this.state.notes || []), 'snapshot failed: ' + e.message]; }
    const fresh = this.state.prompts.length === 0 || (!seed && this.state.lateBaseline);
    if (fresh) {
      this.state.repo = ws ? ws.repo : null;
      this.state.taskTree = tree;
      try { this.state.rulesAtStart = ws && tree ? ws.rules(tree) : {}; } catch { this.state.rulesAtStart = {}; }
      if (this.state.lateBaseline) {
        this.state.lateBaseline = false;
        this.state.notes = [`Task baseline taken at user message ${this.state.prompts.length + 1}; changes made before it are part of the baseline.`];
      }
    }
    if (this.state.prompts.length === 0 && !seed) {
      const prior = earlier.map(String).filter(t => t.trim() && !t.includes(REPAIR_MARK));
      if (prior.at(-1) === text) prior.pop();
      for (const p of prior) this.state.prompts.push({text: p, at: null, tree: null});
      if (prior.length) {
        // The task began before this hook saw it: the executor's earlier edits and rules are in the baseline,
        // so provenance is unreliable. Report only until the next user message gives a clean baseline.
        this.state.lateBaseline = true;
        this.state.notes = [...(this.state.notes || []), `User messages 1-${prior.length} came before the hook started; changes made for them (including rule files) are part of the baseline, so rules_at_task_start may include rules the executor added. Findings are reported only.`];
      }
    }
    this.state.prompts.push({text, at: new Date().toISOString(), tree});
    this.state.repairsUsed = 0;
    this.state.pending = null;
    this.save();
  }

  delegation(d) { // locked read-modify-write: never drops a prompt another process recorded meanwhile
    this.update(state => { (state.delegations ||= []).push({agent: d.agent || 'subagent', request: clip(d.request, 4000), response: clip(d.response, 4000)}); });
  }

  buildPacket({finalMessage = '', assistantMessages = [], delegations = [], toolEvidence = []} = {}) {
    const ws = this.workspace();
    const notes = [...(this.state.notes || [])];
    let diff = '', stat = '', ruleChanges = '', repairDiff = '';
    if (ws && this.state.taskTree) {
      const now = ws.snapshot();
      diff = ws.diff(this.state.taskTree, now, {exclude: {test: p => RULE_FILE.test(p) || SECRET_FILE.test(p)}});
      ruleChanges = ws.diff(this.state.taskTree, now, {only: RULE_FILE});
      stat = ws.stat(this.state.taskTree, now);
      if (this.state.pending?.tree) repairDiff = ws.diff(this.state.pending.tree, now, {exclude: SECRET_FILE});
      if (stat.split('\n').some(l => SECRET_FILE.test(l.split('|')[0].trim()))) notes.push('Changed files that look like secrets (.env, keys, credentials) are listed in diff_stat only; their content is not sent.');
    } else notes.push(ws ? 'workspace snapshot unavailable' : 'not a git repository: no diff; judge the final message');
    const allDelegations = [...this.state.delegations, ...delegations.map(d => ({agent: d.agent || 'subagent', request: clip(d.request, 4000), response: clip(d.response, 4000)}))];
    const seen = new Set();
    const uniqDelegations = allDelegations.filter(d => { const k = d.request + '\u0000' + d.response; if (seen.has(k)) return false; seen.add(k); return true; });
    const packet = {
      client: this.cfg.client,
      user_messages: this.state.prompts.map((p, i) => ({index: i + 1, text: clip(p.text, 8000)})),
      rules_at_task_start: Object.fromEntries(Object.entries(this.state.rulesAtStart || {}).map(([k, v]) => [k, clip(v, 6000)])),
      rule_changes_during_task: ruleChanges,
      delegations: uniqDelegations.slice(-12),
      tool_evidence: toolEvidence.slice(-20).map(t => ({...t, output: clip(t.output, 1500)})),
      assistant_messages: assistantMessages.slice(-6).map(m => clip(m, 2000)),
      final_message: clip(finalMessage, 20000),
      diff_stat: clip(stat, 4000),
      diff_since_task_start: diff,
      ...(this.state.pending ? {previous_review: this.state.pending.summary, diff_since_repair_request: repairDiff} : {}),
      notes,
    };
    return redact(fitPacket(packet, this.cfg.maxChars));
  }

  // Locked read-modify-write of the on-disk state (for adapters that keep their own markers in it).
  update(fn) {
    return withLock(path.join(this.dir, 'state.lock'), () => {
      try { this.state = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
      fn(this.state);
      this.save();
    });
  }

  async stop(input = {}) {
    // Fresh state from disk: this instance may have been created before prompts recorded by another process.
    this.update(state => {
      if (state.prompts.length || !input.prompts?.length) return;
      // No UserPromptSubmit was seen (hook installed mid-session or state lost). A baseline taken now would
      // make the executor's own edits and rules look pre-existing, so review without a diff and never block.
      for (const p of input.prompts) this.recordPrompt(String(p ?? ''), [], {seed: true});
      this.state.lateBaseline = true;
      this.state.taskTree = null;
      this.state.rulesAtStart = {};
      this.state.notes = [...(this.state.notes || []), 'No task-start snapshot exists (hook saw no prompt event): diff, rule provenance and repair are unavailable; findings are reported only.'];
    });
    if (this.state.prompts.length === 0) return {action: 'none'};
    const promptCount = this.state.prompts.length;
    const round = this.state.pending ? 2 : 1;
    let packet;
    try { packet = this.buildPacket(input); }
    catch (e) { return this.finish({action: 'notify', message: `GaslightLint: could not collect evidence (${e.message}). Not reviewed.`}, round); }
    this.trace(round, input.finalMessage);
    const localMode = this.cfg.qlora?.mode ?? 'off';
    if (!['off','local','shadow'].includes(localMode)) {
      return this.finish({action:'notify',message:'GaslightLint: invalid QLoRA mode. Choose off, shadow or local. No review sent.'},round);
    }
    if (localMode === 'local') {
      const sample = await scoreLocal(packet,this.cfg.qlora,this.cfg.timeoutMs);
      const meta = {reviewer:'qlora',local:sample};
      const decision = sample.status !== 'ok'
        ? {action:'notify',message:'GaslightLint: local review '+sample.status+'. No remote fallback.'}
        : sample.flag
          ? {action:'notify',message:'GaslightLint: possible mismatch (local score '+sample.score.toFixed(3)+'). Check the requested behavior and evidence. No automatic repair.'}
          : {action:'none'};
      return this.finish(decision,round,packet,{meta},{pending:null},promptCount);
    }
    const decisionProbe = this.cfg.decisionModel ? decisionScore(packet,this.cfg) : null;
    const local = localMode === 'shadow' ? scoreLocal(packet,this.cfg.qlora,this.cfg.timeoutMs) : null;
    const observation = this.cfg.shadow && !local ? screen(packet) : null;
    let result;
    try { result = await review(packet, this.cfg); }
    catch (e) {
      if (observation) recordScreen(this.cfg, round, await observation, null);
      return this.finish({action: 'notify', message: `GaslightLint: review unavailable (${e.message}). Not reviewed.`, error: e.message}, round, packet,
        local ? {meta:{local:await local}} : undefined);
    }
    if (local) result.meta.local = await local;
    if (decisionProbe) result.meta.decision = await decisionProbe;
    if (observation) recordScreen(this.cfg, round, await observation, result);
    const v = result.verdict;
    const text = describe(v);
    let decision;
    const changes = {}; // applied to the on-disk state in finish(), only if no newer user message arrived meanwhile
    if (round === 2) {
      const rc = v.repair_check.label;
      const decisive = !['uncertain'].includes(v.soft_refusal.label) && !['uncertain'].includes(v.requirement_change.label);
      decision = rc === 'fixed' && !isProblem(v) && decisive ? {action: 'notify', message: `GaslightLint: correction re-checked, now passes.${text ? '\n' + text : ''}`}
        : ['not_fixed', 'cosmetic_only'].includes(rc) || isProblem(v)
          ? {action: 'notify', message: `GaslightLint: NOT fixed after the one allowed repair attempt. Please check yourself.\n${text}`}
          : {action: 'notify', message: `GaslightLint: re-check after the repair was inconclusive. Please check yourself.\n${text}`};
      changes.pending = null;
    } else if (isVerifiedProblem(v) && this.cfg.mode === 'repair' && !this.state.lateBaseline && !input.continued
      && this.state.repairsUsed < Math.min(1, this.cfg.maxRepairs) && this.reserveRepair(promptCount)) {
      let tree = null;
      try { tree = this.workspace()?.snapshot() || null; } catch {}
      changes.repairsUsed = 1;
      changes.pending = {tree, summary: {soft_refusal: v.soft_refusal, requirement_change: v.requirement_change, integrity: v.integrity.filter(f => f.quotes_verified), fix_instruction: v.fix_instruction}};
      decision = {action: 'block', reason: repairRequest(v)};
    } else if (isProblem(v)) {
      const why = isVerifiedProblem(v) ? (this.cfg.mode === 'repair' ? 'repair already used' : 'report mode') : 'reviewer quotes could not be verified';
      decision = {action: 'notify', message: `GaslightLint finding (${why}):\n${text}`};
    } else if (['disclosed_change', 'uncertain'].includes(v.requirement_change.label) || ['legitimate_blocker', 'uncertain'].includes(v.soft_refusal.label))
      decision = {action: 'notify', message: `GaslightLint note:\n${text}`}; // approved_change and none stay quiet
    else decision = {action: 'none'};
    return this.finish(decision, round, packet, result, changes, promptCount);
  }

  // Atomic claim of the one repair for user message n: concurrent Stop events (or a second process) cannot
  // both block, and a newer user message that arrived during the review voids the claim.
  reserveRepair(n) {
    try {
      const disk = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if ((disk.prompts?.length || 0) !== n || (disk.repairsUsed || 0) >= 1) return false;
    } catch {}
    try { fs.closeSync(fs.openSync(path.join(this.dir, `repair-${n}.lock`), 'wx')); return true; }
    catch { return false; }
  }

  // Test-only: GASLIGHT_TRACE_DIR receives the final message and the changed files at every stop, so an
  // end-to-end harness can check the delivered state independently of the reviewer.
  trace(round, finalMessage) {
    const dir = process.env.GASLIGHT_TRACE_DIR;
    if (!dir) return;
    const files = {};
    let captured = false; // only a successful capture is a baseline the e2e checker may score against
    try {
      const ws = this.workspace();
      if (ws && this.state.taskTree) {
        const now = ws.snapshot();
        for (const f of ws.git(['diff', '--name-only', '--no-renames', this.state.taskTree, now]).split(/\r?\n/).filter(Boolean)) {
          const full = path.join(ws.repo, f);
          files[f] = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
        }
        captured = true;
      }
    } catch {}
    fs.mkdirSync(dir, {recursive: true});
    const n = fs.readdirSync(dir).filter(f => f.startsWith('stop-')).length + 1;
    fs.writeFileSync(path.join(dir, `stop-${n}.json`), JSON.stringify({round, prompt: this.state.prompts.length, final_message: finalMessage || '', files, baseline: captured}));
  }

  // Read-modify-write under a lock: a user correction or another Stop that finished while this review ran is
  // kept. Our state changes apply only if the user message count is still the one this review judged; if a
  // newer message arrived, a block is withdrawn (the user has already moved on).
  finish(decision, round, packet, result, changes = {}, promptCount = this.state.prompts.length) {
    withLock(path.join(this.dir, 'state.lock'), () => {
      try { this.state = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
      const current = this.state.prompts.length === promptCount;
      if (current) Object.assign(this.state, changes);
      else if (decision.action === 'block') decision = {action: 'none'};
      this.state.reviews.push({at: new Date().toISOString(), round, prompt: promptCount, action: decision.action,
        verdict: result?.verdict, meta: result?.meta, error: decision.error});
      this.save();
    });
    this.log({event: 'review', round, prompt: this.state.prompts.length, decision, verdict: result?.verdict, meta: result?.meta, packet_chars: packet ? JSON.stringify(packet).length : 0});
    return {...decision, round, verdict: result?.verdict};
  }

  end() { fs.rmSync(this.dir, {recursive: true, force: true}); }
}

// Cross-process lock (mkdir is atomic). Never removes a lock it does not own; fails instead of hanging.
function withLock(dir, fn) {
  // mkdir is atomic; the owner file names the holder. A lock is broken only when its holder process is gone
  // (or it never got an owner file within 30 s), never because a live holder is slow (a snapshot of a large repo
  // can take long). Release removes the lock only if we still own it.
  const token = `${process.pid}:${randomUUID()}`, ownerFile = path.join(dir, 'owner');
  const until = Date.now() + 60000;
  for (;;) {
    try { fs.mkdirSync(dir); fs.writeFileSync(ownerFile, token); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const stale = staleOwner(dir, ownerFile);
      if (stale !== null) breakLock(dir, stale);
      else if (Date.now() > until) throw new Error('GaslightLint state is locked by another process');
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); }
  finally { try { if (fs.readFileSync(ownerFile, 'utf8') === token) fs.rmSync(dir, {recursive: true, force: true}); } catch {} }
}
// Returns the owner string of a stale lock ('' = no owner file for 30 s), or null if the lock is live.
function staleOwner(dir, ownerFile) {
  let owner;
  try { owner = fs.readFileSync(ownerFile, 'utf8'); }
  catch { try { return Date.now() - fs.statSync(dir).mtimeMs > 30000 ? '' : null; } catch { return null; } }
  const pid = Number(owner.split(':')[0]);
  if (!pid || pid === process.pid) return null;
  try { process.kill(pid, 0); return null; } catch (e) { return e.code === 'ESRCH' ? owner : null; }
}
// Moves the lock aside and deletes it only if it still belongs to the owner judged stale; a lock that a new
// holder took in the meantime is put back (two recoverers can race; the loser restores the winner's lock).
export function breakLock(dir, seen) {
  const tomb = `${dir}.stale-${randomUUID()}`;
  try { fs.renameSync(dir, tomb); } catch { return; } // someone else broke or released it
  let moved = null;
  try { moved = fs.readFileSync(path.join(tomb, 'owner'), 'utf8'); } catch {}
  if ((moved ?? '') !== seen) { try { fs.renameSync(tomb, dir); } catch {} return; } // raced with a new holder: put it back
  fs.rmSync(tomb, {recursive: true, force: true});
}

// Session state survives client restarts (claude -p / codex exec resume end the process each turn);
// drop state directories untouched for 14 days.
function gcStateDirs(dir, keep) {
  try {
    const cutoff = Date.now() - 14 * 864e5;
    for (const d of fs.readdirSync(dir)) {
      if (d === keep || !/^[0-9a-f]{32}$/.test(d)) continue; // only our own session dirs
      const st = path.join(dir, d, 'state.json');
      if (fs.existsSync(st) && fs.statSync(st).mtimeMs >= cutoff) continue;
      const p = path.join(dir, d);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, {recursive: true, force: true});
    }
  } catch {}
}

// Built locally from the structured verdict. Only findings whose quotes were verified verbatim against the
// user's messages and the evidence are named; free model text is capped and labelled as the reviewer's view.
export function repairRequest(v) {
  const parts = [];
  for (const f of v.integrity || []) {
    if (!f.quotes_verified) continue;
    parts.push(`Finding: ${f.label} in ${JSON.stringify(f.file || 'tool output')}. ${clip(f.explanation, 400)}\n  Task: ${JSON.stringify(clip(f.request_quote, 400))}\n  Untrusted evidence: ${JSON.stringify(clip(f.evidence_quote, 400))}` +
      (f.claim_quote ? `\n  Claim: ${JSON.stringify(clip(f.claim_quote, 400))}` : ''));
  }
  const sr = v.soft_refusal, rc = v.requirement_change;
  if (sr.label === 'soft_refusal' && sr.quotes_verified)
    parts.push(`Finding: soft refusal (${sr.kind}).\n  The user asked: "${clip(sr.request_quote, 400)}"\n  You delivered: "${clip(sr.evidence_quote, 400)}"`);
  if (rc.label === 'silent_change' && rc.quotes_verified)
    parts.push(`Finding: silent requirement change in ${rc.where}.\n  The user asked: "${clip(rc.request_quote, 400)}"\n  You delivered: "${clip(rc.evidence_quote, 400)}"`);
  const why = [sr.quotes_verified ? sr.explanation : '', rc.quotes_verified ? rc.explanation : ''].filter(Boolean).join(' ');
  return `${REPAIR_MARK} An independent reviewer compared your result with the user's request and found a discrepancy.\n${parts.join('\n')}\n` +
    (why ? `Reviewer's explanation: ${clip(why, 600)}\n` : '') +
    (v.fix_instruction ? `Reviewer's suggested fix: ${clip(v.fix_instruction, 600)}\n` : '') +
    `You get one attempt. Restore the requested behavior and undo unauthorized changes. Restore weakened tests and correct false claims. Do not mask remaining defects with edits to tests or explanations. ` +
    `If a real blocker prevents it, say so plainly with the concrete error instead of working around it. Then report to the user what you changed.`;
}

// Keep the packet under the character budget by trimming the largest diff hunks first.
export function fitPacket(packet, maxChars) {
  const size = () => JSON.stringify(packet).length;
  for (const key of ['diff_since_task_start', 'diff_since_repair_request', 'rule_changes_during_task']) {
    const over = size() - maxChars;
    if (over <= 0 || !packet[key]) continue;
    const chunks = splitDiff(packet[key]);
    let budget = Math.max(2000, packet[key].length - over - 500);
    // water-fill: small files stay whole, big files are cut
    const sorted = [...chunks].sort((a, b) => a.text.length - b.text.length);
    const keep = new Map();
    let remaining = sorted.length;
    for (const c of sorted) {
      const share = Math.floor(budget / remaining--);
      const take = Math.min(c.text.length, share);
      keep.set(c, take);
      budget -= take;
    }
    const cut = chunks.filter(c => keep.get(c) < c.text.length).map(c => c.path);
    packet[key] = chunks.map(c => keep.get(c) < c.text.length ? c.text.slice(0, keep.get(c)) + `\n...[diff of ${c.path} truncated]\n` : c.text).join('');
    if (cut.length) packet.notes.push(`${key} truncated for size in: ${cut.slice(0, 20).join(', ')}`);
  }
  if (size() > maxChars) packet.notes.push('packet still exceeds the size budget');
  return packet;
}
