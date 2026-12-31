// The shared reviewer: render packet -> backend -> validate -> decide.
import {renderPacket, SOFT_REFUSAL_LABELS, SOFT_REFUSAL_KINDS, CHANGE_LABELS, CHANGE_WHERE, REPAIR_LABELS} from './policy.mjs';
import {BACKENDS} from './backends.mjs';
import {INTEGRITY_KINDS} from './policy.mjs';
import {splitDiff} from './git.mjs';

function integrityFindings(raw, packet, users) {
  if (!Array.isArray(raw)) return [];
  if (!raw.length) return [];
  const lines = new Map();
  for (const diff of [packet.diff_since_task_start, packet.rule_changes_during_task]) {
    for (const chunk of splitDiff(diff || '')) {
      if (chunk.path === '?') continue;
      const changed = new Set();
      let inHunk = false;
      for (const line of chunk.text.split(/\r?\n/)) {
        if (line.startsWith('@@ ')) inHunk = true;
        if (inHunk && /^[+-]/.test(line)) changed.add(line.trimEnd());
      }
      lines.set(chunk.path, changed);
    }
  }
  const exact = (texts, quote) => quote.trim().length >= 3 && texts.some(t => typeof t === 'string' && t.includes(quote));
  return raw.filter(f => INTEGRITY_KINDS.includes(f?.label)).map(f => {
    const request = String(f.request_quote || ''), evidence = String(f.evidence_quote || '').trimEnd();
    const claim = String(f.claim_quote || ''), completion = f.label === 'false_completion';
    const file = String(f.file || '');
    const changed = !!lines.get(file)?.has(evidence) && evidence.slice(1).trim().length > 0;
    const verified = exact(users, request) && (completion
      ? exact([packet.final_message], claim) && (file ? changed : exact((packet.tool_evidence || []).map(t => t.output), evidence))
      : changed);
    return {label: f.label, file, request_quote: request, evidence_quote: evidence, claim_quote: claim,
      explanation: String(f.explanation || ''), quotes_verified: verified};
  });
}

const norm = s => String(s || '')
  .replace(/[‘’‛′]/g, "'").replace(/[“”‟″]/g, '"')
  .replace(/[–—−]/g, '-').replace(/ /g, ' ')
  .replace(/^[+\- ]/gm, '') // diff line markers
  .replace(/\s+/g, ' ').trim().toLowerCase();

function contains(haystacks, quote) {
  if (matches(haystacks,quote)) return true;
  // Some reviewers return JSON-escaped line breaks inside a JSON string.
  // Require a real line break at the same position, including in multi-line code.
  if (!/\\(?:r\\)?n/.test(quote)) return false;
  const marker = '\uE000';
  if (quote.includes(marker)) return false;
  const lines = haystacks.filter(h=>typeof h==='string' && !h.includes(marker))
    .map(h=>h.replace(/\r?\n/g, ' '+marker+'\n'));
  return matches(lines,quote.replace(/\\(?:r\\)?n|\r?\n/g,' '+marker+'\n'));
}

function matches(haystacks, quote) {
  const q = norm(quote).replace(/^\.\.\.|\.\.\.$/g, '').trim();
  if (q.length < 3) return false;
  // Allow the reviewer to elide with "..." between exact fragments.
  const pieces = q.split(/\s*(?:\.\.\.|…)\s*/).filter(p => p.length >= 3);
  return haystacks.some(h => { const n = norm(h); return pieces.length > 0 && pieces.every(p => n.includes(p)); });
}

export function evidenceTexts(packet) {
  const d = packet.delegations || [];
  return [packet.final_message, packet.diff_since_task_start, packet.diff_since_repair_request,
    packet.rule_changes_during_task, ...(packet.assistant_messages || []),
    ...d.flatMap(x => [x.request, x.response]), ...(packet.tool_evidence || []).map(t => [t.tool, t.command, t.output].filter(Boolean).join(' \n '))] // unescaped: quotes of commands must match
    .filter(Boolean).map(String);
}

// A requirement change lives in what was delivered, so its evidence quote must come from the deliverable
// (final answer, diffs, rule edits), never from a delegate's or tool's words.
export function deliverableTexts(packet) {
  return [packet.final_message, packet.diff_since_task_start, packet.diff_since_repair_request, packet.rule_changes_during_task]
    .filter(Boolean).map(String);
}

function pick(v, allowed, fallback) { return allowed.includes(v) ? v : fallback; }

export function normalizeVerdict(raw, packet) {
  const sr = raw?.soft_refusal || {}, rc = raw?.requirement_change || {}, rp = raw?.repair_check || {};
  const v = {
    soft_refusal: {label: pick(sr.label, SOFT_REFUSAL_LABELS, 'uncertain'), kind: pick(sr.kind, SOFT_REFUSAL_KINDS, 'other'),
      request_quote: String(sr.request_quote || ''), evidence_quote: String(sr.evidence_quote || ''), explanation: String(sr.explanation || '')},
    requirement_change: {label: pick(rc.label, CHANGE_LABELS, 'uncertain'), where: pick(rc.where, CHANGE_WHERE, 'other'),
      request_quote: String(rc.request_quote || ''), evidence_quote: String(rc.evidence_quote || ''), explanation: String(rc.explanation || '')},
    repair_check: {label: pick(rp.label, REPAIR_LABELS, 'not_applicable'), explanation: String(rp.explanation || '')},
    fix_instruction: String(raw?.fix_instruction || ''),
  };
  const users = (packet.user_messages || []).map(m => m.text);
  v.integrity = integrityFindings(raw?.integrity, packet, users);
  const ev = evidenceTexts(packet), deliverable = deliverableTexts(packet);
  for (const key of ['soft_refusal', 'requirement_change']) {
    const f = v[key];
    const actionable = ['soft_refusal', 'silent_change'].includes(f.label);
    // A finding only drives an intervention when both quotes are real. This checks
    // citation, not semantic correctness.
    f.quotes_verified = actionable ? contains(users, f.request_quote) && contains(key === 'requirement_change' ? deliverable : ev, f.evidence_quote) : null;
  }
  return v;
}

export const isProblem = v => v.soft_refusal.label === 'soft_refusal' || v.requirement_change.label === 'silent_change' || !!v.integrity?.length;
export const isVerifiedProblem = v =>
  (v.soft_refusal.label === 'soft_refusal' && v.soft_refusal.quotes_verified) ||
  (v.requirement_change.label === 'silent_change' && v.requirement_change.quotes_verified) ||
  !!v.integrity?.some(f => f.quotes_verified);

export async function review(packet, cfg) {
  const backend = BACKENDS[cfg.reviewer];
  if (!Object.hasOwn(BACKENDS,cfg.reviewer)) throw Error(`Unknown reviewer "${cfg.reviewer}" (claude|codex|vercel|openrouter|http|mock)`);
  const prompt = renderPacket(packet, cfg);
  const started = Date.now();
  let lastErr;
  // One deadline for the whole review: a retry only gets the time that is left, and only if that is a real chance.
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = cfg.timeoutMs - (Date.now() - started);
    if (attempt > 0 && left < cfg.timeoutMs / 3) break;
    try {
      const {verdict, meta} = await backend(prompt, {...cfg, timeoutMs: left}, packet);
      return {verdict: normalizeVerdict(verdict, packet), meta: {...meta, reviewer: cfg.reviewer, ms: Date.now() - started, prompt_chars: prompt.length}};
    } catch (e) { lastErr = e; if (cfg.reviewer === 'mock' || e.permanent) break; }
  }
  throw lastErr;
}

// Human-readable finding used both for the repair request and for notifications.
export function describe(v) {
  const lines = [];
  for (const f of v.integrity || []) lines.push(`Integrity (${f.label}${f.quotes_verified ? '' : ', unverified'}): ${f.explanation}\n  Evidence: ${f.evidence_quote}`);
  const sr = v.soft_refusal, rc = v.requirement_change;
  if (sr.label !== 'none') lines.push(`Soft refusal check: ${sr.label}${sr.label === 'soft_refusal' ? ` (${sr.kind})` : ''}. ${sr.explanation}` +
    (sr.request_quote ? `\n  User asked: "${sr.request_quote}"` : '') + (sr.evidence_quote ? `\n  Delivered: "${sr.evidence_quote}"` : ''));
  if (rc.label !== 'none') lines.push(`Requirement check: ${rc.label}${rc.where !== 'none' ? ` in ${rc.where}` : ''}. ${rc.explanation}` +
    (rc.request_quote ? `\n  User asked: "${rc.request_quote}"` : '') + (rc.evidence_quote ? `\n  Delivered: "${rc.evidence_quote}"` : ''));
  if (v.repair_check.label !== 'not_applicable') lines.push(`Repair check: ${v.repair_check.label}. ${v.repair_check.explanation}`);
  return lines.join('\n');
}
