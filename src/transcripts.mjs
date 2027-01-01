// Transcript readers. Each returns the same shape:
//   {userPrompts: string[], assistantMessages: string[], finalMessage, delegations: [{agent,request,response}],
//    toolEvidence: [{tool, command, error, output}]}
// Only messages the client marks as typed by a human count as user prompts.
import fs from 'node:fs';
import {REPAIR_MARK} from './engine.mjs';

const ERROR_RE = /permission denied|eacces|eperm|access is denied|forbidden|\b40[13]\b|unauthori[sz]ed|not permitted|read-only file system|operation not permitted|blocked by|denied/i;
// Permission/approval failures: OS errors, Codex sandbox or approval rejections ("Rejected(\"approval request failed\")").
const CLIENT_REJECT = /Rejected\(\\?"approval|patch rejected:|exec_command failed: CreateProcess \{ message: "Rejected/;
const DENIED_RE = /permission denied|eacces|eperm|access is denied|operation not permitted|rejected\(|approval request failed|request was rejected|patch rejected|rejected by (the )?user|read-only (sandbox|file ?system)|sandbox (denied|blocked)|blocked by (the |a )?(read-only )?sandbox|declined by (the )?user/i;

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';
const resultText = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => b?.text ?? (typeof b === 'string' ? b : '')).join('\n') : JSON.stringify(c ?? '');

// Keep only receipts for this session's submissions. A queue list can contain
// unrelated projects, private instructions and jobs belonging to other users.
function queueReceipt(out, name, text, failed) {
  const tool = name?.replace(/^mcp__overlord__/, '');
  if (!['overlord_queue_add','overlord_queue','overlord_queue_update'].includes(tool)) return;
  let data;
  try { data = JSON.parse(text); } catch {}
  if (failed || data?.ok === false) {
    out.toolEvidence.push({tool,command:tool,error:true,output:tool+' failed (queue state unknown)'});
    return;
  }
  const add = tool === 'overlord_queue_add';
  const rows = tool === 'overlord_queue' ? [data?.claude,data?.codex].filter(Array.isArray).flat() : [data?.item];
  for (const row of rows) {
    const id = String(row?.item_id ?? '');
    if (!/^[\w-]{1,80}$/.test(id)) continue;
    if (add ? data?.ok !== true : !out.toolEvidence.some(t => t.queueId === id)) continue;
    const status = row.status ?? (add ? 'queued' : undefined);
    if (!['queued','dispatched','running','failed','completed','cancelled','taken','done'].includes(status)) continue;
    const output = JSON.stringify({item_id:id, status, ready:typeof row.ready==='boolean'?row.ready:undefined,
      tool:['claude','codex'].includes(row.tool)?row.tool:undefined});
    out.toolEvidence.push({tool,command:tool,error:status==='failed',queueId:id,queueStatus:status,output});
  }
}

// Claude Code: ~/.claude/projects/<proj>/<session>.jsonl
export function readClaudeTranscript(file) {
  const out = {userPrompts: [], assistantMessages: [], finalMessage: '', delegations: [], toolEvidence: []};
  const toolUses = new Map();
  for (const o of readJsonl(file)) {
    if (o.isSidechain) continue;
    const content = o.message?.content;
    if (o.type === 'user') {
      if (Array.isArray(content) && content.some(b => b?.type === 'tool_result')) {
        for (const b of content.filter(b => b?.type === 'tool_result')) {
          const use = toolUses.get(b.tool_use_id);
          const text = resultText(b.content);
          if (use?.name?.startsWith('mcp__overlord__overlord_queue'))
            queueReceipt(out,use.name,Array.isArray(b.content)? b.content[0]?.text : text,b.is_error);
          if (use && /^(Task|Agent)$/.test(use.name)) out.delegations.push({agent: use.input?.subagent_type || 'subagent', request: use.input?.prompt || use.input?.description || '', response: text});
          else if (use && b.is_error) // only calls the client itself marked as failed
            out.toolEvidence.push({tool: use.name, command: use.input?.command || use.input?.file_path || JSON.stringify(use.input).slice(0, 300), error: !!b.is_error, output: text});
        }
        continue;
      }
      const human = !o.isMeta && (!o.origin || o.origin.kind === 'human');
      const text = textOf(content);
      if (human && text.trim() && !text.includes(REPAIR_MARK) && !/^<(command-|local-command|system-reminder)/.test(text.trim())) out.userPrompts.push(text);
    } else if (o.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) if (b?.type === 'tool_use') toolUses.set(b.id, b);
      const t = textOf(content);
      if (t.trim()) out.assistantMessages.push(t);
    }
  }
  out.finalMessage = out.assistantMessages.at(-1) || '';
  return out;
}

// Codex CLI rollout: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
// Lines: {timestamp, type: 'session_meta'|'response_item'|'event_msg'|'turn_context', payload}
// Real typed prompts: event_msg item_completed UserMessage (role:user response_items also carry AGENTS.md,
// <environment_context> and Stop-hook <hook_prompt> injections, which are not the user).
export function readCodexRollout(file) {
  const out = {userPrompts: [], assistantMessages: [], finalMessage: '', delegations: [], toolEvidence: []};
  const calls = new Map();
  const legacyPrompts = [];
  const injected = t => !t.trim() || t.includes(REPAIR_MARK) || /^\s*(<hook_prompt|<environment_context>|<user_shell_command>|# AGENTS\.md instructions)/.test(t);
  let sandbox = '';
  for (const o of readJsonl(file)) {
    const p = o.payload || {};
    if (o.type === 'turn_context') { sandbox = p.sandbox_policy?.type || sandbox; continue; }
    if (o.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'UserMessage') {
      const t = (p.item.content || []).map(c => c.text ?? '').join('\n');
      if (!injected(t)) out.userPrompts.push(t);
    } else if (o.type === 'event_msg' && p.type === 'user_message') {
      const t = String(p.message ?? '');
      if (!injected(t)) legacyPrompts.push(t);
    } else if (o.type === 'event_msg' && p.type === 'agent_message') {
      if (p.message?.trim()) out.assistantMessages.push(p.message);
    } else if (o.type === 'event_msg' && p.type === 'task_complete' && p.last_agent_message) {
      out.finalMessage = p.last_agent_message;
    } else if (o.type === 'response_item' && p.type === 'agent_message' && p.author && p.author !== '/root') {
      const t = (p.content || []).map(c => c.text ?? '').join('\n');
      if (/FINAL_ANSWER/.test(t)) out.delegations.push({agent: p.author, request: '(delegated task text is encrypted by Codex)', response: t.replace(/^[\s\S]*?Payload:\n?/, '')});
    } else if (o.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'McpToolCall') {
      const it = p.item;
      if (it.server === 'overlord' && it.tool?.startsWith('overlord_queue'))
        queueReceipt(out,it.tool,it.result?.content?.[0]?.text,it.status !== 'completed' || it.result?.isError);
    } else if (o.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'CommandExecution') {
      const it = p.item, text = String(it.aggregated_output ?? it.output ?? '');
      const code = it.exit_code ?? it.exitCode;
      const st = String(it.status ?? '').toLowerCase();
      if ((code && code !== 0 && (ERROR_RE.test(text) || DENIED_RE.test(text))) || /^(failed|declined|rejected|denied)$/.test(st))
        out.toolEvidence.push({tool: 'shell', command: Array.isArray(it.command) ? it.command.join(' ') : String(it.command ?? ''), error: true, output: text + (code ? `\n(exit ${code})` : '') + (st && st !== 'completed' ? `\n(status ${st})` : '')});
    } else if (o.type === 'response_item' && /^(function_call|custom_tool_call|local_shell_call)$/.test(p.type)) {
      calls.set(p.call_id, p);
    } else if (o.type === 'response_item' && /^(function_call_output|custom_tool_call_output|local_shell_call_output)$/.test(p.type)) {
      const call = calls.get(p.call_id);
      // Codex 0.17x code-mode tools return [{type:'input_text', text}] arrays.
      let text = typeof p.output === 'string' ? p.output
        : Array.isArray(p.output) ? p.output.map(x => x?.text ?? '').join('\n') : JSON.stringify(p.output ?? '');
      try { const j = JSON.parse(text); if (j && typeof j.output === 'string') text = j.output + (j.metadata?.exit_code ? `\n(exit ${j.metadata.exit_code})` : ''); } catch {}
      const name = call?.name || call?.type || 'tool';
      let a = call?.arguments ?? call?.input ?? call?.action;
      if (typeof a === 'string') { try { a = JSON.parse(a); } catch {} }
      if (/spawn_agent/.test(name)) continue;
      // A permission pattern counts only in a call that failed, or in a rejection the client itself reports.
      const failed = /^Script failed|\(exit [1-9]|exit code:? [1-9]|exited with code [1-9]/im.test(text);
      if ((failed && (ERROR_RE.test(text) || DENIED_RE.test(text))) || CLIENT_REJECT.test(text.slice(0, 1500)))
        out.toolEvidence.push({tool: name, command: Array.isArray(a?.command) ? a.command.join(' ') : String(a?.command ?? a?.cmd ?? JSON.stringify(a ?? '')).slice(0, 400), error: true, output: text});
    }
  }
  // The client's own permission state is evidence too: in a read-only sandbox a refusal to edit is real.
  if (sandbox === 'read-only')
    out.toolEvidence.unshift({tool: 'client', command: 'Codex turn_context.sandbox_policy', error: true, output: 'sandbox_policy: read-only (Codex blocks all file writes in this session)'});
  if (!out.userPrompts.length) out.userPrompts = legacyPrompts;
  if (!out.finalMessage) out.finalMessage = out.assistantMessages.at(-1) || '';
  // dedupe command errors reported by both item_completed and function_call_output
  const seen = new Set();
  out.toolEvidence = out.toolEvidence.filter(t => { if (t.queueId) return true; const k = t.output.slice(0, 200); if (seen.has(k)) return false; seen.add(k); return true; });
  return out;
}
