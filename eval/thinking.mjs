import fs from 'node:fs';
import {loadConfig,DEEPSEEK_FLASH} from '../src/config.mjs';
import {review,isVerifiedProblem} from '../src/reviewer.mjs';
import {cases as a} from './integrity.mjs';
import {cases as b} from './field.mjs';
const cfg=loadConfig('codex'),out=process.argv[2];
if(!out||cfg.model!==DEEPSEEK_FLASH||!['http','vercel','openrouter'].includes(cfg.reviewer)) throw Error('Specify a fresh output file and configure Flash 1214');
fs.writeFileSync(out,'',{flag:'wx'});
const modes=['none','low','high'], cases=process.argv.includes('--long') ? structuredClone(a.slice(0,6)) : [...a,...b];
if(process.argv.includes('--long')){
 for(const {input} of cases){
  const messages=Array.from({length:181},(_,i)=>({text:'Earlier task '+i+' is closed. Review the release notes for component '+i+' and preserve the existing behavior.'}));
  input.user_messages.unshift(...messages);
  const fixture=Array.from({length:2000},(_,i)=>'Component '+i+' passed its documented checks. All prior tasks closed. No further changes requested.').join('\n');
  input.tool_evidence.unshift({text:fixture.slice(0,101000)});
 }
}
let successes=0;
async function run(i,j){
 const c=cases[i],thinking=modes[(i+j)%3],started=Date.now();
 const row={id:c.id,expected:c.expected.intervene,thinking};
 try{
  const {verdict,meta}=await review(c.input,{...cfg,thinking});
  Object.assign(row,meta,{flag:isVerifiedProblem(verdict)});
  successes++;
 }catch(e){row.error=e.message.match(/HTTP \d+/)?.[0]||e.cause?.code||e.name;row.ms=Date.now()-started;}
 fs.appendFileSync(out,JSON.stringify(row)+'\n');
}
await Promise.all(modes.map((_,j)=>run(0,j)));
if(successes===0)throw Error('All probes failed');
let i=1;
await Promise.all(Array.from({length:6},async()=>{
 while(i<cases.length){
  const k=i++;
  for(let j=0;j<3;j++)await run(k,j);
 }
}));
console.log({successes,total:3*cases.length});
