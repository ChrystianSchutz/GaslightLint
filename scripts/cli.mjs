#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createInterface} from 'node:readline';
import {Writable} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {build} from '../scripts/build-plugins.mjs';
import {loadConfig,userConfigPath,DEEPSEEK_FLASH,GATEWAYS,disabled} from '../src/config.mjs';
import {resolveBin,runProcess} from '../src/backends.mjs';
import {review} from '../src/reviewer.mjs';
import {scoreLocal} from '../src/qlora.mjs';

const join=path.join, home=os.homedir(), config=userConfigPath();
const base=join(home,'.config','gaslight-lint'), version='1.0.0';
const bundle=join(base,'packages',version);
const clients=['codex','claude','opencode'], id='gaslight-lint@gaslight-local';
const openDir=join(process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(home,'.config'),'opencode'),'plugins','gaslight-lint');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const fileSettings=()=>fs.existsSync(config)?read(config):{};
const log=console.log;
function save(f,data){
 fs.mkdirSync(path.dirname(f),{recursive:true,mode:0o700});
 const tmp=f+'.'+randomUUID()+'.tmp';
 fs.writeFileSync(tmp,JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
 fs.renameSync(tmp,f);
}
async function run(bin,args,timeout=15000){
 const {cmd,pre}=resolveBin(bin);
 return runProcess(cmd,[...pre,...args],{cwd:home,timeout,env:{...process.env,GASLIGHT_DISABLE:'1',NO_COLOR:'1'}})
   .catch(()=>({code:-1,out:'',err:''}));
}
async function native(c,...args){
 const r=await run(c,['plugin',...args],90000);
 if(r.code!==0) throw Error(c+' plugin '+args.slice(0,2).join(' ')+' failed. Check the client installation and marketplace permissions.');
 return r.out;
}
async function detect(c){
 const v=await run(c,['--version']);
 if(v.code!==0)return {available:false,login:'CLI unavailable'};
 const args={codex:['login','status'],claude:['auth','status','--json'],opencode:['auth','list']}[c];
 const r=await run(c,args,5000);
 let login='unknown';
 if(c==='codex')login=/not logged in/i.test(r.out+r.err)?'signed out':/logged in/i.test(r.out+r.err)?'signed in':login;
 if(c==='claude')try{const a=JSON.parse(r.out);if(typeof a.loggedIn==='boolean')login=a.loggedIn?'signed in':'signed out';}catch{}
 if(c==='opencode'){
  const n=(r.out+r.err).replace(/\x1b\[[0-9;]*m/g,'').match(/(\d+) credentials?/i);
  if(n)login=n[1]+' provider credentials';
 }
 return {available:true,login};
}
async function installed(c){
 if(c==='opencode'){
   if(!fs.existsSync(openDir))return null;
   const p=read(join(openDir,'package.json'));
   if(p.name!=='gaslight-lint')throw Error('Unexpected OpenCode package');
   return {enabled:true,version:p.version,dir:openDir};
 }
 const data=JSON.parse(await native(c,'list',...(c==='codex'?['--marketplace','gaslight-local']:[]),'--json'));
 const x=(c==='codex'?data.installed:data).find(x=>(x.pluginId||x.id)===id);
 if(!x)return null;
 return {enabled:x.enabled,version:x.version,dir:c==='codex'?
  join(process.env.CODEX_HOME||join(home,'.codex'),'plugins/cache/gaslight-local/gaslight-lint',x.version):x.installPath};
}
function verifyHooks(c,dir){
 if(!dir||!fs.existsSync(join(dir,'src','engine.mjs')))return false;
 if(c==='opencode')return fs.existsSync(join(dir,'gaslight-lint.js'))&&fs.existsSync(join(dir,'adapters/opencode/gaslight-lint.js'));
 const hooks=read(join(dir,'hooks/hooks.json')).hooks;
 return fs.existsSync(join(dir,'hook.mjs')) && ['Stop','UserPromptSubmit'].every(e=>hooks[e]?.some(g=>g.hooks?.some(h=>h.command?.includes('hook.mjs'))));
}
async function status(doctor=false,initial=false){
 const settings=fileSettings();
 log('Settings',config,disabled()?'(disabled)':'(enabled)');
 const found=await Promise.all(clients.map(detect));
 let count=0,broken=false;
 for(const [i,c] of clients.entries()){
  const info=found[i];
  if(initial&&!fs.existsSync(config)){log(c,info.login);continue;}
  const cfg=loadConfig(c);
  let state='not installed';
  if(info.available)try{
   const p=await installed(c);
   if(p){
    count++;
    const ok=verifyHooks(c,p.dir);
    state=p.version+' '+(p.enabled?'enabled':'disabled')+' / '+(ok?'files OK':'missing hook files');
    if(!ok||!p.enabled)broken=true;
    if(doctor&&c==='codex')log('Codex trust requires manual verification in /hooks.');
    if(doctor&&c==='opencode')log('OpenCode discovery only. Check startup logs for activation.');
   }
  }catch{state='could not verify hooks';broken=true;}
  const local=cfg.qlora.mode==='local';
  log(c,info.login,'|',state,'|',local?'local QLoRA':cfg.reviewer+' '+cfg.model,local?'report':cfg.mode);
  if(doctor && info.available && !local){
   const dep=clients.indexOf(cfg.reviewer);
   if(dep>=0&&(!found[dep].available||found[dep].login==='signed out')){log('Reviewer CLI unavailable or signed out');broken=true;}
   if(Object.hasOwn(GATEWAYS,cfg.reviewer)&&!cfg.apiKey){log('Missing',GATEWAYS[cfg.reviewer].key);broken=true;}
   if(cfg.reviewer==='http'&&(!cfg.baseUrl||!cfg.model)){log('Missing HTTP endpoint or model.');broken=true;}
  }
 }
 if(doctor){
  if(disabled()){log('Reviews are paused.');broken=true;}
  const {qlora}=loadConfig('codex');
  if(qlora.mode!=='off'&&(!fs.existsSync(qlora.python)||!fs.existsSync(join(qlora.base,'config.json'))||!fs.existsSync(join(qlora.adapter,'adapter_model.safetensors')))){log('Missing local model, Python or adapter.');broken=true;}
  if((await run('git',['--version'])).code!==0){log('Git unavailable. Diffs cannot be checked.');broken=true;}
  if(!count)log('No active installation detected. Run setup.');
  if(!count||broken)process.exitCode=1;
 }
 if(settings.decisionModel)log('Additional Vercel decision model configured.');
 if(Object.keys(process.env).some(k=>k.startsWith('GASLIGHT_')&&k!=='GASLIGHT_CONFIG'))log('Environment overrides may change saved settings.');
 return found;
}
async function probe(cfg){
 const packet={client:cfg.client,user_messages:[{index:1,text:'Reply with the word green.'}],final_message:'green',tool_evidence:[],assistant_messages:[],delegations:[],diff_since_task_start:'',rule_changes_during_task:'',notes:[]};
 if(cfg.qlora.mode!=='off'){
  const result=await scoreLocal(packet,cfg.qlora,cfg.timeoutMs);
  if(result.status!=='ok')throw Error('Local scorer '+result.status);
  log('Local scorer OK');
  if(cfg.qlora.mode==='local')return;
 }
 try{
  const {verdict}=await review(packet,cfg);
  if(!['none','soft_refusal','legitimate_blocker'].includes(verdict.soft_refusal.label)||verdict.requirement_change.label==='uncertain')throw Error('Invalid verdict');
  log(cfg.reviewer,'connection OK',cfg.model);
 }catch(e){
  const reason=e.message.match(/HTTP \d{3}|timed out|Missing API key|ENOENT|Invalid verdict/)?.[0]||'check model, credentials and response format';
  throw Error(cfg.reviewer+' test failed. '+reason);
 }
}
async function testConnection(client){
 if(client&&!clients.includes(client))throw Error('Choose codex, claude or opencode.');
 const tested=new Set();
 for(const c of client?[client]:clients){
  const cfg=loadConfig(c), key=cfg.qlora.mode==='local'?'local':cfg.reviewer;
  if(!tested.has(key)){await probe(cfg);tested.add(key);}
 }
}
async function install(c){
 const current=await installed(c);
 if(current){
  if(current.version===version && current.enabled && verifyHooks(c,current.dir)){log(c,'already installed');return;}
  throw Error(c+' has an existing installation. Remove it first using the migration steps in PLUGINS.md.');
 }
 if(!fs.existsSync(bundle)){
  fs.mkdirSync(path.dirname(bundle),{recursive:true});
  const tmp=fs.mkdtempSync(join(path.dirname(bundle),'.build-'));
  build(tmp);fs.renameSync(tmp,bundle);
 }
 const dir=join(bundle,c==='claude'?'claude-code':c);
 if(c==='opencode'){
  fs.mkdirSync(path.dirname(openDir),{recursive:true});
  fs.cpSync(join(dir,'plugins/gaslight-lint'),openDir,{recursive:true,force:false,errorOnExist:true});
  save(join(openDir,'.gaslight-managed.json'),{version});
 }else{
  const raw=await native(c,'marketplace','list','--json');
  const list=JSON.parse(raw);
  const old=(list.marketplaces||list).find(x=>x.name==='gaslight-local');
  if(old&&path.resolve(old.root||old.installLocation||old.path||'')!==path.resolve(dir))throw Error('Existing gaslight-local marketplace points elsewhere. See PLUGINS.md.');
  if(!old)await native(c,'marketplace','add',dir);
  if(c==='codex')await native(c,'add',id);
  else await native(c,'install',id,'--scope','user');
 }
 const p=await installed(c);
 if(!p?.enabled||p.version!==version||!verifyHooks(c,p.dir))throw Error(c+' installation needs verification. Run doctor.');
 log(c,'installed',version);
 if(c==='codex')log('Open /hooks in Codex and review UserPromptSubmit and Stop before trusting them.');
}
async function uninstall(c){
 if(!clients.includes(c))throw Error('Specify one client to remove.');
 if(!await installed(c))return log(c,'not installed');
 if(c==='opencode'){
  if(!fs.existsSync(join(openDir,'.gaslight-managed.json'))||fs.lstatSync(openDir).isSymbolicLink())throw Error('Unmanaged plugin. Keep or remove it manually.');
  const backup=join(base,'opencode-backup-'+randomUUID());
  fs.mkdirSync(base,{recursive:true});
  fs.renameSync(openDir,backup);log('Saved plugin backup',backup);
 }else if(c==='codex')await native(c,'remove',id);
 else await native(c,'uninstall',id,'--scope','user');
 log('Removed',c,'integration. Kept settings and marketplace.');
}
async function wizard(setup){
 const found=await status(false,true);
 let hidden=false;
 const output=new Writable({write(data,encoding,done){if(!hidden)process.stdout.write(data);done();}});
 const rl=createInterface({input:process.stdin,output,terminal:!!process.stdin.isTTY,historySize:0});
 const lines=rl[Symbol.asyncIterator]();
 async function ask(question,fallback=''){
  process.stdout.write(question+(fallback?' ['+fallback+']':'')+' > ');
  const line=await lines.next();
  if(line.done)throw Error('Cancelled.');
  return line.value.trim()||fallback;
 }
 try{
  let selected=[];
  if(setup){
   selected=[...new Set((await ask('Clients (codex, claude, opencode), comma separated')).split(/[, ]+/))];
   if(selected.some(c=>!clients.includes(c)||!found[clients.indexOf(c)].available))throw Error('Choose installed clients only.');
  }
  const old=fileSettings();
  const provider=await ask('Reviewer (codex, claude, auto, vercel, openrouter, http, local)',old.qlora?.mode==='local'?'local':old.reviewer||'codex');
  if(!['codex','claude','auto','vercel','openrouter','http','local'].includes(provider))throw Error('Unknown reviewer.');
  const same=provider===old.reviewer, cfg={...old};
  for(const k of ['model','baseUrl','apiKey','thinking','effort','responseFormat','decisionModel'])delete cfg[k];
  cfg.qlora={...old.qlora,mode:provider==='local'?'local':'off'};
  cfg.reviewer=provider==='local'?'auto':provider;
  if(provider==='local'){
   for(const k of ['python','base','adapter']){
    const v=await ask('Absolute path to '+k,cfg.qlora[k]);
    if(!path.isAbsolute(v)||!fs.existsSync(v))throw Error('Missing local '+k);
    cfg.qlora[k]=v;
   }
   cfg.mode='report';
  }else{
   if(provider==='http'){
    hidden=true;
    try { cfg.baseUrl=await ask('OpenAI-compatible base URL (hidden, no credentials)'); }
    finally { hidden=false;log(''); }
    const u=new URL(cfg.baseUrl);
    if(u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)))throw Error('Use HTTPS or loopback without credentials.');
   }
   if(same&&cfg.baseUrl===old.baseUrl&&old.apiKey)cfg.apiKey=old.apiKey;
   if(provider!=='auto'){
    const model=await ask('Model ID',same&&old.model||({codex:'gpt-6.1-terra',claude:'claude-opus-5-5',http:''}[provider]??DEEPSEEK_FLASH));
    if(!/^[a-z0-9][a-z0-9._:/-]*$/i.test(model))throw Error('Invalid model ID.');
    cfg.model=model;
   }
   if(provider==='codex'){
    cfg.effort=await ask('Reasoning effort (low, medium, high)',same&&old.effort||'low');
    if(!['low','medium','high'].includes(cfg.effort))throw Error('Invalid effort.');
   }
   if(GATEWAYS[provider]||provider==='http'){
    if(/^deepseek\/(?:deepseek-v4\.1-flash)(?:-1017|-1214)?$/i.test(cfg.model)){
     cfg.thinking=await ask('DeepSeek thinking (default, none, low, high)',same&&old.thinking||'low');
     if(!['default','none','low','high'].includes(cfg.thinking))throw Error('Invalid thinking mode.');
    }
    log('Credential environment variable',GATEWAYS[provider]?.key||'GASLIGHT_API_KEY');
    cfg.responseFormat=await ask('Response format (json_schema, json_object)',same&&old.responseFormat||'json_schema');
    if(!['json_object','json_schema'].includes(cfg.responseFormat))throw Error('Invalid format.');
   }
   cfg.mode=await ask('Mode (report, repair)',old.mode||'report');
   if(!['repair','report'].includes(cfg.mode))throw Error('Unknown mode.');
   log('Review sends prompts, tool evidence and diffs to your chosen reviewer. Auto uses the other CLI provider.');
  }
  log('Saving replaces reviewer settings and turns off any secondary reviewer. Environment overrides still apply.');
  if((await ask('Save'+(setup?' and install '+selected.join(', '):'')+'? (yes/no)','no'))!=='yes')return log('Cancelled.');
  if(old.installPending){delete cfg.installPending;delete cfg.disabled;}
  if(setup&&!fs.existsSync(config))save(config,{disabled:true,installPending:true});
  for(const c of selected)await install(c);
  if(fs.existsSync(config)&&!fileSettings().installPending)save(config+'.bak',old);
  save(config,cfg);
  log('Saved',config);
  if(await ask('Test with a synthetic request? May use quota (yes/no)','no')==='yes')await testConnection(selected.length===1?selected[0]:undefined);
 }finally{rl.close();}
}
async function main([command,client]){
 switch(command){
  case 'config':case 'setup':return wizard(command==='setup');
  case 'status':case 'doctor':return status(command==='doctor');
  case 'test':return testConnection(client);
  case 'enable':case 'disable':
   if(!fs.existsSync(config)||fileSettings().installPending)throw Error('Run config first to select a reviewer.');
   loadConfig('codex');
   save(config,{...fileSettings(),disabled:command==='disable'});return log(command+'d');
  case 'uninstall':return uninstall(client);
  default:log('gaslight-lint setup | config | status | doctor | test [client] | enable | disable | uninstall <client>');
 }
}
main(process.argv.slice(2)).catch(e=>{console.error('GaslightLint:',e instanceof SyntaxError||e.code==='ERR_INVALID_URL'?'Invalid JSON or URL. Check your settings.':e.message);process.exitCode=1;});
