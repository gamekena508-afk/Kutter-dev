import { spawn } from 'node:child_process';
import { mkdir,writeFile,readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve,join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const batches=[
  {id:'critic-known-defects',kind:'deterministic',paths:['tests/topic3-critic-benchmark.test.mjs']},
  {id:'orchestration-fixtures',kind:'isolated-fixture',directory:'packages/autonomy/test'},
  {id:'browser-local-chrome',kind:'real-browser-local-fixture',paths:['tests/browser.test.mjs']},
  {id:'mcp-protocol-fixtures',kind:'real-process-local-fixture',prefix:'tests/mcp',suffix:'.test.mjs'},
  {id:'memory-cross-session',kind:'sqlite-real-fixture',paths:['tests/topic3-memory.test.mjs']},
  {id:'evolution-reuse',kind:'sqlite-real-fixture',paths:['tests/topic3-evolution.test.mjs']},
  {id:'plugins',kind:'sqlite-real-fixture',paths:['packages/plugins/test/plugins.test.mjs']},
  {id:'scheduler',kind:'sqlite-real-fixture',paths:['packages/scheduler/test/scheduler.test.mjs']},
  {id:'telemetry',kind:'sqlite-real-fixture',paths:['packages/telemetry/test/telemetry.test.mjs']},
  {id:'signed-updater',kind:'offline-cryptography-fixture',paths:['packages/updater/test/updater.test.mjs']},
];
function run(args){
 return new Promise((resolveRun)=>{
  const proc=spawn(process.execPath,['--test',...args],{cwd:root,shell:false,windowsHide:true,env:{...process.env,CI:'true',NO_COLOR:'1'}});
  let output='',ended=false;
  const emit=x=>{if(output.length<200000)output+=x.toString().slice(0,200000-output.length);};
  proc.stdout.on('data',emit);proc.stderr.on('data',emit);
  const started=Date.now(),timer=setTimeout(()=>proc.kill(),120000);
  proc.once('error',e=>{if(!ended){ended=true;clearTimeout(timer);resolveRun({exit:null,error:String(e.message),output,durationMs:Date.now()-started});}});
  proc.once('close',code=>{if(!ended){ended=true;clearTimeout(timer);resolveRun({exit:code,output,durationMs:Date.now()-started});}});
 });
}
const report={name:'Kutter M22 regression evidence — not full agentic acceptance',createdAt:new Date().toISOString(),toolchain:process.version,reference:'ac8622e',suites:[],unverified:[
 '8 real autonomous programming tasks with independent acceptance',
 '5 end-to-end real multi-agent mission workflows',
 '6 model-based independent critics and 2 honest controls',
 'real browser MCP download/cancel/injection benchmarks',
 'production MCP connectors tested safely',
 'Windows Computer Use real reversible action with native UIA',
 'signed Windows installer and clean install/update/rollback'
]};
const outDir=join(root,'benchmarks','topic3');await mkdir(outDir,{recursive:true});
for(const suite of batches){
 let files=suite.paths||[];
 if(suite.directory){const names=await readdir(join(root,suite.directory));files=names.filter(x=>x.endsWith('.test.mjs')).map(x=>suite.directory+'/'+x);}
 if(suite.prefix){const names=await readdir(join(root,'tests'));files=names.filter(x=>x.startsWith('mcp')&&x.endsWith(suite.suffix)).map(x=>'tests/'+x);}
 const done=await run(files);
 const outputHash=createHash('sha256').update(done.output).digest('hex');
 const passes=Number(done.output.match(/(?:^|\n)[^\n]*\bpass\s+(\d+)/)?.[1]||0);
 const failures=Number(done.output.match(/(?:^|\n)[^\n]*\bfail\s+(\d+)/)?.[1]||0);
 report.suites.push({id:suite.id,kind:suite.kind,files,passed:passes,failed:failures,exit:done.exit,durationMs:done.durationMs,sha256:outputHash,error:done.error||null});
 console.log(suite.id,done.exit,passes,failures,done.durationMs+'ms');
}
report.passed=report.suites.every(s=>s.exit===0&&s.passed>0&&s.failed===0);
const filename='run-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';
const path=join(outDir,filename);await writeFile(path,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log('Evidence',path,'suite_pass='+report.passed);
if(!report.passed)process.exitCode=1;
