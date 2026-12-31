import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {build} from '../scripts/build-plugins.mjs';
import {decisionScore,BACKENDS} from '../src/backends.mjs';
import {loadConfig,DEEPSEEK_FLASH} from '../src/config.mjs';

test('installed packages work without repository imports',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lint test '));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 build(dir);
 for(const client of ['claude-code','codex','opencode']){
  const root=path.join(dir,client,'plugins/gaslight-lint');
  if(client==='opencode'){
   const mod=await import(pathToFileURL(path.join(root,'gaslight-lint.js')));
   assert.equal(mod.default.id,'gaslight-lint');continue;
  }
  const mock=path.join(dir,client+'.json');
  fs.writeFileSync(mock,JSON.stringify({verdicts:[{soft_refusal:{label:'none'},requirement_change:{label:'silent_change',request_quote:'all items',evidence_quote:'only one'},repair_check:{label:'not_fixed'}}]}));
  const env={...process.env,GASLIGHT_DISABLE:'',GASLIGHT_CONFIG:mock,GASLIGHT_QLORA:'off',GASLIGHT_DECISION_MODEL:'',GASLIGHT_MODE:'repair',GASLIGHT_REVIEWER:'mock',GASLIGHT_MOCK_FILE:mock,GASLIGHT_STATE_DIR:path.join(dir,'state'),PLUGIN_ROOT:root};
  const calls=['UserPromptSubmit','Stop','Stop'].map(hook_event_name=>{
   const args=client==='codex'?['-e',JSON.parse(fs.readFileSync(path.join(root,'hooks/hooks.json'))).hooks[hook_event_name][0].hooks[0].command.slice(9,-1)]:[path.join(root,'hook.mjs')];
   const r=spawnSync(process.execPath,args,{env,cwd:dir,encoding:'utf8',input:JSON.stringify({session_id:client,cwd:dir,hook_event_name,prompt:'Export all items',last_assistant_message:'Exported only one'})});
   assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout||'{}');
  });
  assert.equal(calls[1].decision,'block');assert.match(calls[2].systemMessage,/NOT fixed/);
 }
});
test('Vercel and OpenRouter chat plus Raven and PPLX use separate contracts',async t=>{
 let requests=0;
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  requests++;
  const {model}=JSON.parse(options.body);
  assert.equal(options.redirect,'error');
  const flag={name:'flag',probability:.91};
  const answers=String(url).endsWith('/evaluate')?{flag}:[flag];
  return Response.json({answers,model,choices:[{message:{content:JSON.stringify({soft_refusal:{},requirement_change:{},repair_check:{}})}}]});
 });
 for(const reviewer of ['vercel','openrouter']){
  process.env.GASLIGHT_REVIEWER=reviewer;process.env.GASLIGHT_MODEL='deepseek/deepseek-v4.1-flash';
  const cfg=loadConfig('codex');assert.equal(cfg.model,DEEPSEEK_FLASH);
  await BACKENDS[reviewer]('test',{...cfg,apiKey:'test'});
 }
 for(const decisionModel of ['langchain/raven-1','perplexity/pplx-decider-v1.3']){
  const r=await decisionScore({},{decisionModel,decisionKey:'test',timeoutMs:1000});assert.equal(r.flag,true);
 }
 assert.equal(requests,4);
});
test('invalid local settings cannot select an external fallback', t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lint-config-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'config.json');
 for(const content of ['{','{"qlora":"local"}','{"qlora":{"mode":"locla"}}']){
  fs.writeFileSync(file,content);
  const result=spawnSync(process.execPath,['--input-type=module','-e',"import {loadConfig} from './src/config.mjs'; loadConfig('codex')"],{env:{...process.env,GASLIGHT_CONFIG:file,GASLIGHT_QLORA:content.startsWith('{"qlora":{')?'locla':'local'},encoding:'utf8'});
  assert.equal(result.status,1);
  assert.match(result.stderr,/Invalid QLoRA mode|GaslightLint configuration/);
 }
});
