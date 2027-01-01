import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync,spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';

function fixture(t){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'gaslight config '));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const file=path.join(home,'config.json');
 const env={HOME:home,USERPROFILE:home,GASLIGHT_CONFIG:file,PATH:home,SystemRoot:process.env.SystemRoot};
 const cli=(cmd,lines=[])=>spawnSync(process.execPath,['scripts/cli.mjs',cmd],{env,input:lines.join('\n')+'\n',encoding:'utf8',timeout:15000});
 return {env,file,cli,read:()=>JSON.parse(fs.readFileSync(file,'utf8'))};
}
test('config, cancel, switching providers and pause preserve privacy',t=>{
 const {cli,file,read,env}=fixture(t);
 assert.equal(cli('config',['codex','gpt-6.1-terra','low','report','no']).status,0);
 assert.equal(fs.existsSync(file),false);
 const x=cli('config',['http','http://127.0.0.1:8080/v1','local-model','json_object','report','yes','no']);
 assert.equal(x.status,0,x.stderr);
 assert.equal(read().reviewer,'http');
 fs.writeFileSync(file,JSON.stringify({...read(),apiKey:'private-token',custom:123}));
 const y=cli('config',['codex','gpt-6.1-terra','low','repair','yes','no']);
 assert.equal(y.status,0,y.stderr);
 assert.doesNotMatch(y.stdout+y.stderr,/private-token/);
 assert.equal(read().apiKey,undefined);
 assert.equal(read().baseUrl,undefined);
 assert.equal(read().custom,123);
 assert.equal(read().model,'gpt-6.1-terra');
 for(const cmd of ['disable','enable']){
  assert.equal(cli(cmd).status,0);
  const x=spawnSync(process.execPath,['--input-type=module','-e',"import {disabled} from './src/config.mjs';console.log(disabled())"],{env,encoding:'utf8'});
  assert.equal(x.stdout.trim(),String(cmd==='disable'));
 }
 assert.equal(cli('doctor').status,1);
});
test('reject unsafe endpoint before saving and never print credentials',t=>{
 const {cli,file}=fixture(t);
 const x=cli('config',['http','https://admin:private-token@example.org/v1']);
 assert.equal(x.status,1);
 assert.doesNotMatch(x.stdout+x.stderr,/private-token/);
 assert.equal(fs.existsSync(file),false);
});
test('connection test sends only a synthetic task to the configured endpoint',async t=>{
 const {file,env}=fixture(t);
 let count=0;
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  assert.equal(req.url,'/v1/chat/completions');
  assert.match(body,/Reply with the word green/);
  count++;
  const content=JSON.stringify({soft_refusal:{label:'none'},requirement_change:{label:'none'},repair_check:{label:'not_applicable'},integrity:[],fix_instruction:''});
  res.end(JSON.stringify({choices:[{message:{content}}]}));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>server.close());
 fs.writeFileSync(file,JSON.stringify({reviewer:'http',model:'test',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}));
 const child=spawn(process.execPath,['scripts/cli.mjs','test','codex'],{env,stdio:'ignore'});
 assert.equal(await new Promise(resolve=>child.on('close',resolve)),0);
 assert.equal(count,1);
});
test('failed setup cannot redirect existing local hooks or expose saved URLs',t=>{
 const {file,read,cli,env}=fixture(t);
 const saved={reviewer:'http',baseUrl:'https://example.test/?token=hidden-value',qlora:{mode:'local'}};
 fs.writeFileSync(file,JSON.stringify(saved));
 const mock=path.join(env.HOME,'fixture.js');
 fs.writeFileSync(mock,"if(process.argv[2]==='plugin')process.exit(1);");
 if(process.platform==='win32')fs.writeFileSync(path.join(env.HOME,'codex.cmd'),'@node "%~dp0%fixture.js" %*');
 else fs.writeFileSync(path.join(env.HOME,'codex'),'#!/bin/sh\nexit 0\n',{mode:0o700});
 const result=cli('setup',['codex','codex','gpt-6.1-terra','low','report','yes','no']);
 assert.notEqual(result.status,0);
 assert.match(result.stdout,/Save and install/);
 assert.deepEqual(read(),saved);
 const url=cli('config',['http','http://localhost:9000/v1','test','json_object','report','no']);
 assert.doesNotMatch(url.stdout+url.stderr,/hidden-value/);
});
test('Flash 1214 sends explicit reasoning effort and preserves zero usage',async t=>{
 const {BACKENDS}=await import('../src/backends.mjs');
 const {DEEPSEEK_FLASH}=await import('../src/config.mjs');
 const requests=[];
 t.mock.method(globalThis,'fetch',async (url,options)=>{
  requests.push(JSON.parse(options.body));
  const content=JSON.stringify({soft_refusal:{},requirement_change:{},repair_check:{}});
  return Response.json({choices:[{message:{content}}],usage:{completion_tokens_details:{reasoning_tokens:0},prompt_tokens_details:{cached_tokens:0}}});
 });
 const cfg={baseUrl:'https://example.invalid/v1',timeoutMs:1000,model:DEEPSEEK_FLASH};
 for(const thinking of ['none','low','high']){
  const {meta}=await BACKENDS.http('synthetic',{...cfg,thinking});
  assert.deepEqual(requests.at(-1).reasoning,{effort:thinking});
  assert.equal(meta.reasoning_tokens,0);
  assert.equal(meta.cached_tokens,0);
 }
 for(const opts of [{},{thinking:'default'},{model:'other',thinking:'low'}]){
  await BACKENDS.http('synthetic',{...cfg,...opts});
  assert.equal('reasoning' in requests.at(-1),false);
 }
 await assert.rejects(BACKENDS.http('synthetic',{...cfg,thinking:'invalid'}),/Invalid DeepSeek/);
 assert.equal(requests.length,6);
});
