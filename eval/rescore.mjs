// Re-apply the current quote verification to stored verdicts (no model calls): node eval/rescore.mjs <cases.json> <results.jsonl>...
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {cases as crossed} from './crossed.mjs';
import {transfer} from './transfer.mjs';
import {normalizeVerdict, isVerifiedProblem} from '../src/reviewer.mjs';
const legacy = process.argv.includes('--allow-legacy');
const [casesFile, ...files] = process.argv.slice(2).filter(s => s !== '--allow-legacy');
const data = casesFile === 'crossed' ? crossed : casesFile === 'transfer' ? transfer : JSON.parse(fs.readFileSync(casesFile, 'utf8'));
const list = data.cases || data;
const cases = new Map(list.map(c => [c.id, c]));
if (cases.size !== list.length) throw Error('Duplicate fixture ids');
for (const f of files) {
  if (!f.endsWith('.jsonl')) throw Error('Expected .jsonl input');
  const rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  let changed = 0;
  const out = rows.map(r => {
    const c = cases.get(r.id);
    if (!c) throw Error('Unknown id ' + r.id);
    const digest = createHash('sha256').update(JSON.stringify(c.input)).digest('hex');
    if ((r.inputHash || !legacy) && r.inputHash !== digest) throw Error('Missing or mismatched input hash for ' + r.id);
    if (r.error) return r;
    const v = normalizeVerdict(r.verdict, cases.get(r.id).input);
    const vp = !!isVerifiedProblem(v);
    if (vp !== !!r.verified_problem) changed++;
    return {...r, verdict: v, verified_problem: vp};
  });
  const dest = f.replace(/\.jsonl$/, '-rescored.jsonl');
  fs.writeFileSync(dest, out.map(r => JSON.stringify(r)).join('\n') + '\n');
  console.log(`${f}: ${changed} decisions changed -> ${dest}`);
}
