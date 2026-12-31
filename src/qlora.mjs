// On-demand, offline local scoring shared by all three clients. Only the owner can select model paths.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {request} from 'node:http';
import {fileURLToPath} from 'node:url';
import {loadConfig} from './config.mjs';

const script = fileURLToPath(new URL('./qlora_server.py', import.meta.url));
const file = cfg => path.join(cfg.home, 'qlora.json');
const valid = n => Number.isInteger(n) && n > 0;
const fingerprint = cfg => createHash('sha256').update(JSON.stringify([
  cfg.base, cfg.adapter, cfg.python, cfg.pythonPath, cfg.idle, cfg.maxTokens,
  fs.statSync(path.join(cfg.adapter, 'adapter_model.safetensors')).mtimeMs,
  fs.readFileSync(script, 'utf8'),
])).digest('hex');

function discovery(cfg) {
  try {
    if (!path.isAbsolute(cfg.home)) return null;
    const d = JSON.parse(fs.readFileSync(file(cfg), 'utf8'));
    if (!valid(d.pid) || !valid(d.port) || d.port > 65535 || !/^[a-f0-9]{64}$/.test(d.token)) return null;
    process.kill(d.pid, 0);
    return d;
  } catch { return null; }
}

function call(d, route, body = '', timeout = 30000) {
  return new Promise(resolve => {
    const req = request({hostname: '127.0.0.1', port: d.port, method: 'POST', path: route,
      agent: false, headers: {authorization: 'Bearer ' + d.token, 'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)}});
    const timer = setTimeout(() => finish({status: 'timeout'}), timeout);
    function finish(value) {
      clearTimeout(timer);
      resolve(value);
      req.destroy();
    }
    const fail = () => finish({status:'unavailable'});
    req.on('error', fail);
    req.on('response', res => {
      let text = '';
      res.on('error', fail);
      res.on('data', b => { text += b; if (text.length > 4096) fail(); });
      res.on('end', () => {
        try {
          const info = JSON.parse(text);
          if (res.statusCode === 200) return finish(info);
          finish({status: res.statusCode === 413 ? 'oversize' :
            info.status === 'out_of_memory' ? 'out_of_memory' : 'unavailable'});
        } catch { fail(); }
      });
    });
    req.end(body);
  });
}

export async function control(cfg, command) {
  const d = discovery(cfg);
  if (!d) return {status:'off'};
  if (!['status','stop'].includes(command)) throw Error('Expected status or stop');
  const reply = await call(d, '/' + command, '', 10000);
  if (command === 'stop' || reply.status !== 'ready') return {status:reply.status};
  const {status,pid,adapter,idle_seconds,allocated_mib,reserved_mib} = reply;
  return {status,pid,adapter,idle_seconds,allocated_mib,reserved_mib};
}

function launch(cfg, identity, timeout) {
  fs.mkdirSync(cfg.home, {recursive:true, mode:0o700});
  return new Promise((resolve, reject) => {
    const watcher = fs.watch(cfg.home, check);
    const timer = setTimeout(() => done(null), timeout);
    function done(result) {clearTimeout(timer); watcher.close(); resolve(result);}
    function check() {const d = discovery(cfg); if (d) done(d);}
    watcher.on('error', () => done(null));
    if (discovery(cfg)) return check();
    const env = {};
    for (const [k,v] of Object.entries(process.env)) {
      if (/^(path|systemroot|windir|comspec|temp|tmp|home|userprofile|localappdata|appdata|lang|cuda_visible_devices|cuda_path)$/i.test(k)) env[k]=v;
    }
    if (cfg.pythonPath) env.PYTHONPATH = cfg.pythonPath;
    env.HF_HOME = path.join(cfg.home, 'hf');
    env.PYTHONIOENCODING = 'utf8';
    try {
      const child = spawn(cfg.python, ['-s','-B',script,'--base',cfg.base,'--adapter',cfg.adapter,
        '--home',cfg.home,'--identity',identity,'--idle',String(cfg.idle),'--max-tokens',String(cfg.maxTokens)],
        {cwd:path.dirname(script),env,windowsHide:true,detached:true,stdio:'ignore'});
      child.once('error', () => done(null));
      child.once('exit', code => {
        // Another client can already be loading this model while holding the OS lock.
        if (code !== 73) done(discovery(cfg));
      });
      child.unref();
    } catch (e) { clearTimeout(timer); watcher.close(); reject(e); }
  });
}

export async function start(cfg, timeout = 150000) {
  if (![cfg.python,cfg.base,cfg.adapter,cfg.home].every(p => typeof p === 'string' && path.isAbsolute(p)) ||
      (cfg.pythonPath && !cfg.pythonPath.split(path.delimiter).every(p=>path.isAbsolute(p))) ||
      !valid(cfg.idle) || cfg.idle > 86400 || !valid(cfg.maxTokens) || cfg.maxTokens > 131072 ||
      !Number.isFinite(cfg.threshold) || cfg.threshold < 0 || cfg.threshold > 1)
    throw Error('Configure absolute QLoRA paths, token limit, idle time and threshold');
  const identity = fingerprint(cfg);
  const d = discovery(cfg) || await launch(cfg,identity,timeout);
  if (!d) throw Error('Local QLoRA startup failed or timed out');
  if (d.identity !== identity) throw Error('A different QLoRA configuration is active. Stop it first.');
  return d;
}

export async function scoreLocal(packet,cfg,timeoutMs = 180000) {
  const begin = Date.now();
  try {
    const body = JSON.stringify(packet);
    if (Buffer.byteLength(body)>512000) return {status:'oversize'};
    const d = await start(cfg,Math.min(150000,timeoutMs));
    const remaining = timeoutMs - (Date.now()-begin);
    if (remaining <= 0) return {status:'timeout'};
    const result = await call(d,'/screen',body,Math.min(60000,remaining));
    if (result.status !== 'ok') return {status:result.status};
    const {score,tokens,inference_ms,peak_reserved_mib} = result;
    if (!Number.isFinite(score) || score<0 || score>1 || !valid(tokens)) return {status:'invalid'};
    return {status:'ok',score,flag:score>=cfg.threshold,threshold:cfg.threshold,tokens,
      inference_ms,peak_reserved_mib,ms:Date.now()-begin};
  } catch { return {status:'unavailable'}; }
}

async function main() {
  const cmd = process.argv[2] || 'status';
  const cfg = loadConfig('local').qlora;
  if (cmd === 'start') await start(cfg);
  const info = await control(cfg,cmd === 'start' ? 'status' : cmd);
  console.log(JSON.stringify(info));
  if (!['off','ready','stopping'].includes(info.status) || (cmd === 'start' && info.status !== 'ready')) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e=>{console.error('GaslightLint:',e.message);process.exitCode=1;});
}
