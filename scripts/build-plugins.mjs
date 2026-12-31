import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
export function build(out=path.join(root,'dist/gaslight-lint')){
 const name='gaslight-lint';
 const copy=(from,to)=>{
  fs.mkdirSync(path.dirname(to),{recursive:true});
  fs.copyFileSync(path.join(root,from),to);
 };
 const json=(to,obj)=>{
  fs.mkdirSync(path.dirname(to),{recursive:true});
  fs.writeFileSync(to,JSON.stringify(obj,null,2)+'\n');
 };
 for(const client of ['codex','claude-code','opencode']){
  const base=path.join(out,client),dest=path.join(base,'plugins',name);
  const a='adapters/'+client+'/';
  for(const file of ['backends.mjs','config.mjs','engine.mjs','git.mjs','policy.mjs','reviewer.mjs','transcripts.mjs','shadow.mjs','qlora.mjs','qlora_server.py','local_decider.py'])
   copy('src/'+file,path.join(dest,'src',file));
  const entry=client==='opencode'?'gaslight-lint.js':'hook.mjs';
  copy(a+entry,path.join(dest,a,entry));
  fs.writeFileSync(path.join(dest,entry),(client==='opencode'?'export {default} from ':'import ')+JSON.stringify('./'+a+entry)+';\n');
  const manifest=client==='claude-code'?'.claude-plugin/plugin.json':client==='codex'?'plugin.json':'package.json';
  copy(a+manifest,path.join(dest,manifest));
  if(client==='opencode')continue;
  copy(a+'hooks/hooks.json',path.join(dest,'hooks/hooks.json'));
  const src='./plugins/'+name;
  if(client==='codex')json(path.join(base,'.agents/plugins/marketplace.json'),{name:'gaslight-local',plugins:[{name,source:{source:'local',path:src},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Productivity'}]});
  else json(path.join(base,'.claude-plugin/marketplace.json'),{name:'gaslight-local',owner:{name:'GaslightLint'},plugins:[{name,source:src}]});
 }
 return out;
}
if(process.argv[1]===fileURLToPath(import.meta.url))console.log(build());
