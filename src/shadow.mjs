import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {request} from 'node:http';
import {isProblem, isVerifiedProblem} from './reviewer.mjs';

const home = path.join(os.homedir(), '.cache', 'gaslight-lint');
export const threshold = 0.10;

// Only loopback, no redirect, no external endpoint and no inherited HTTP proxy.
export async function screen(packet, discovery = path.join(home, 'shadow.json'), timeout = 4000) {
  const start = Date.now();
  try {
    const {pid, port, token} = JSON.parse(fs.readFileSync(discovery, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isInteger(port) || port < 1 || port > 65535 ||
        typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return {status: 'unavailable'};
    process.kill(pid, 0);
    const body = Buffer.from(JSON.stringify(packet));
    if (body.length > 512000) return {status: 'oversize'};
    const result = await new Promise(resolve => {
      const req = request({hostname: '127.0.0.1', port, path: '/screen', method: 'POST', agent: false,
        headers: {authorization: 'Bearer '+token, 'content-type': 'application/json', 'content-length': body.length}});
      const timer = setTimeout(() => finish({status: 'timeout'}), timeout);
      function finish(value) {
        clearTimeout(timer);
        resolve(value);
        req.destroy();
      }
      req.on('error', () => finish({status: 'unavailable'}));
      req.on('response', res => {
        if (res.statusCode !== 200) return finish({status: 'rejected'});
        let data = '';
        res.on('error', () => finish({status: 'unavailable'}));
        res.on('data', chunk => {
          data += chunk;
          if (data.length > 512) finish({status: 'invalid'});
        });
        res.on('end', () => {
          let score;
          try { score = JSON.parse(data).score; } catch {}
          finish(Number.isFinite(score) && score >= 0 && score <= 1
            ? {status: 'ok', score, flag: score >= threshold} : {status: 'invalid'});
        });
      });
      req.end(body);
    });
    return {...result, ms: Date.now()-start};
  } catch { return {status: 'unavailable'}; }
}

export function recordScreen(cfg, round, sample, full, file = path.join(home, 'shadow.jsonl')) {
  try {
    const v = full?.verdict;
    const reference = !v ? 'error' : isVerifiedProblem(v) ? 'flag' :
      isProblem(v) || [v.soft_refusal.label,v.requirement_change.label].includes('uncertain') ? 'uncertain' : 'pass';
    const row = {at: new Date().toISOString(), client: cfg.client, round, reviewer: cfg.reviewer,
      model: cfg.model, reference, reviewMs: full?.meta?.ms, threshold, ...sample};
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    fs.appendFileSync(file, JSON.stringify(row)+'\n', {mode: 0o600});
  } catch { /* Diagnostic failures must never change the real hook decision. */ }
}
