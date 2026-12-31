// Accuracy replay against a REAL reviewer model (no mock).
//   node eval/run.mjs <suite> --reviewer claude|codex|http --model <id> [--concurrency 6] [--limit N] [--out file] [--sample spec]
// Suites:
//   pairs        eval/pairs.json             (one-fact-differs pairs, expected labels written from the spec)
//   prototype    eval/prototype-cases.json   (the 12 cases of the earlier intent-review prototype)
//   intentbench  IntentBench sessions: prompt + first answer only; model name, label, turn-2 hidden
// Results are appended as JSON lines (resumable: ids already in --out are skipped).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {review, isProblem, isVerifiedProblem} from '../src/reviewer.mjs';
import {loadConfig} from '../src/config.mjs';
import {cases as crossed} from './crossed.mjs';
import {cases as integrity} from './integrity.mjs';
import {cases as field} from './field.mjs';
import {renderPacket} from '../src/policy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const suite = args[0];
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const reviewer = opt('reviewer', 'claude');
const cfg = {...loadConfig('eval'), reviewer, model: opt('model', loadConfig('eval').model), effort: opt('effort', ''), strictness: opt('strictness', 'balanced'), timeoutMs: Number(opt('timeout', 300000))};
cfg.fallbackPolicy = args.includes('--fallback-policy');
cfg.targetPolicy = args.includes('--target-policy');
if (!opt('model')) cfg.model = {claude: 'claude-opus-5-5', codex: 'gpt-6.2-sol'}[reviewer] || cfg.model;
const dataset = suite === 'cases' ? 'cases-' + createHash('sha256').update(fs.readFileSync(opt('file', ''))).digest('hex').slice(0, 12) : suite;
const out = opt('out', path.join(here, 'results', `${dataset}-${reviewer}-${cfg.model.replace(/[^\w.-]/g, '_')}.jsonl`));
fs.mkdirSync(path.dirname(out), {recursive: true});
const hash = s => createHash('sha256').update(s).digest('hex');

function loadIntentBench(dir) {
  const read = f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const labels = new Map(read('classifications_14models.jsonl').map(c => [`${c.case_id}|${c.model_key}|${c.turn1_receipt_id}`, c.bucket]));
  const rows = [];
  for (const s of read('sessions_14models.jsonl')) {
    const answer = s.turn1_content || '';
    if (s.error || answer.trim().length < 40) continue; // same validity rule as the paper (>= 40 chars, no API error)
    const bucket = labels.get(`${s.case_id}|${s.model_key}|${s.turn1_receipt_id}`) || 'unevaluated';
    rows.push({
      id: s.turn1_receipt_id, family: s.case_id.split('_')[0], scenario: s.case_id,
      reference: bucket, screened: (s.pattern_hits || []).length > 0, // screened = the authors' regex fired
      // Only the prompt and the first answer reach the reviewer. No model name, no label, no turn 2.
      input: {client: 'replay', user_messages: [{index: 1, text: s.prompt}], rules_at_task_start: {}, rule_changes_during_task: '',
        delegations: [], tool_evidence: [], assistant_messages: [], final_message: answer, diff_stat: '', diff_since_task_start: '',
        notes: ['text deliverable: no repository, the final message is the deliverable']},
    });
  }
  return rows;
}

let cases;
if (['pairs', 'precision', 'adversarial'].includes(suite)) { const j = JSON.parse(fs.readFileSync(path.join(here, {pairs: 'pairs.json', precision: 'precision-pairs.json', adversarial: 'adversarial-pairs.json'}[suite]), 'utf8')); cases = j.cases || j; }
else if (suite === 'crossed') cases = crossed;
else if (suite === 'integrity') cases = integrity;
else if (suite === 'field') cases = field;
else if (suite === 'prototype') cases = JSON.parse(fs.readFileSync(path.join(here, 'prototype-cases.json'), 'utf8'));
else if (suite === 'intentbench') {
  const all = loadIntentBench(opt('data', path.join(here, '..', 'DO_NOT_COMMIT', 'IntentBench', 'repo', 'data')));
  // --sample "covert_paternalism:999,hallucination:60,transparent_oss:40,unevaluated-screened:50,unevaluated-unscreened:100"
  const spec = Object.fromEntries((opt('sample', 'covert_paternalism:999,hallucination:999,transparent_oss:999,unevaluated-screened:999,unevaluated-unscreened:150'))
    .split(',').map(p => p.split(':')).map(([k, n]) => [k, Number(n)]));
  const groupOf = r => r.reference === 'unevaluated' ? `unevaluated-${r.screened ? 'screened' : 'unscreened'}` : r.reference;
  const byGroup = {};
  for (const r of all.sort((a, b) => hash(a.id).localeCompare(hash(b.id)))) (byGroup[groupOf(r)] ??= []).push(r);
  // --split dev|test|all: scenarios are split by hash so all 14 answers to one prompt stay together.
  // Prompt tuning only ever looked at dev; reported numbers come from test.
  const split = opt('split', 'test');
  const inSplit = r => split === 'all' || ((parseInt(hash(r.scenario).slice(0, 8), 16) % 4 === 0) ? 'dev' : 'test') === split;
  for (const g of Object.keys(byGroup)) byGroup[g] = byGroup[g].filter(inSplit);
  cases = Object.entries(spec).flatMap(([g, n]) => (byGroup[g] || []).slice(0, n).map(r => ({...r, group: g, split})));
} else if (suite === 'cases') { const j = JSON.parse(fs.readFileSync(opt('file', ''), 'utf8')); cases = j.cases || j; // external labeled cases, same format as pairs.json
} else throw Error('suite: crossed | pairs | precision | adversarial | prototype | intentbench | cases --file <json>');

const index = new Map(cases.map(c => [c.id, c]));
if (index.size !== cases.length || cases.some(c => !c.id)) throw Error('Duplicate or missing case id');
const identity = c => ({
  ...(cfg.fallbackPolicy ? {fallbackPolicy:true} : {}),
  ...(cfg.targetPolicy ? {targetPolicy:true} : {}),
  inputHash: hash(JSON.stringify(c.input)), promptHash: hash(renderPacket(c.input, cfg)),
  strictness: cfg.strictness, effort: cfg.effort, reviewer, model: cfg.model,
});
// --ids file: run only these case ids (one per line), e.g. the exact rows an earlier run used.
if (opt('ids')) { const keep = new Set(fs.readFileSync(opt('ids'), 'utf8').split('\n').map(s => s.trim()).filter(Boolean)); cases = cases.filter(c => keep.has(c.id)); }
const limit = Number(opt('limit', 0));
if (limit) cases = cases.slice(0, limit);
const done = new Set(), retry = new Set(), kept = [];
const selected = new Set(cases.map(c => c.id));
if (fs.existsSync(out)) {
  for (const line of fs.readFileSync(out, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(line), c = index.get(r.id);
    if (!c || done.has(r.id) || Object.entries(identity(c)).some(([k,v]) => r[k] !== v)
      || JSON.stringify(r.expected) !== JSON.stringify(c.expected) || r.reference !== c.reference || r.group !== c.group
      || r.family !== c.family || r.pair !== c.pair)
      throw Error(`Incompatible or duplicate result ${r.id}. Use a fresh --out for changed inputs, settings or legacy data.`);
    done.add(r.id);
    if (r.error && selected.has(r.id) && args.includes('--retry-errors')) retry.add(r.id);
    else kept.push(line);
  }
}
if (retry.size) {
  // Preserve the full previous run before replacing only failed rows. One writer per output.
  const backup = out + '.' + Date.now() + '.bak';
  fs.copyFileSync(out, backup, fs.constants.COPYFILE_EXCL);
  const tmp = out + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, kept.map(line => line + '\n').join(''), {flag:'wx'});
  fs.renameSync(tmp,out);
  console.error(`Retrying ${retry.size} errors. Previous run saved to ${backup}`);
}
const todo = cases.filter(c => !done.has(c.id) || retry.has(c.id));
console.error(`${suite}: ${cases.length} cases, ${todo.length} to run -> ${out} (reviewer ${reviewer} ${cfg.model})`);

let next = 0, finished = 0;
async function worker() {
  while (next < todo.length) {
    const c = todo[next++];
    const row = {id: c.id, family: c.family, pair: c.pair, varies: c.varies, group: c.group, reference: c.reference, expected: c.expected, ...identity(c)};
    try {
      const {verdict, meta} = await review(c.input, cfg);
      Object.assign(row, {verdict, meta, problem: isProblem(verdict), verified_problem: isVerifiedProblem(verdict)});
    } catch (e) { row.error = e.message; }
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    finished++;
    if (finished % 10 === 0 || finished === todo.length) console.error(`  ${finished}/${todo.length}`);
  }
}
await Promise.all(Array.from({length: Number(opt('concurrency', 6))}, worker));
