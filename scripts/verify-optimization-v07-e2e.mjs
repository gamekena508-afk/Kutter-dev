import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {startWeb} from './web-v06-test-host.mjs';
const root=resolve(import.meta.dirname,'..');
const temp=mkdtempSync(join(tmpdir(),'kutter-opt-web-'));
const project=join(temp,'project');mkdirSync(project);
let calls=0,modelCalls=0,lastBody=null;
const mock=createServer(async(req,res)=>{
 if(req.url==='/v1/models'){modelCalls++;res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'opt-test/model',capabilities:{reasoning:true,thinkingFormat:'openai',streamUsage:true}}]}));return;}
 if(req.url!=='/v1/chat/completions'){res.writeHead(404);res.end();return;}
 let raw='';for await(const chunk of req)raw+=chunk;lastBody=JSON.parse(raw);calls++;
 const usage={prompt_tokens:9000,completion_tokens:2,prompt_tokens_details:{cached_tokens:7500}};
 if(lastBody.stream){
  res.setHeader('content-type','text/event-stream');
  res.write('data: '+JSON.stringify({model:'opt-test/model',choices:[{delta:{content:'OK'}}],usage:{prompt_tokens:9000,prompt_tokens_details:{cached_tokens:7500}}})+'\n\n');
  res.end('data: '+JSON.stringify({choices:[],usage:{completion_tokens:2}})+'\n\ndata: [DONE]\n\n');
 }else {res.setHeader('content-type','application/json');res.end(JSON.stringify({model:'opt-test/model',choices:[{message:{content:'response '+('filler '.repeat(700))}}],usage}));}
});
await new Promise(ok=>mock.listen(0,'127.0.0.1',ok));
const old=process.env.KUTTER_NONI_URL;process.env.KUTTER_NONI_URL='http://127.0.0.1:'+mock.address().port;
let web;
try{
 web=await startWeb(root,project,temp,{production:false});
 if(old===undefined)delete process.env.KUTTER_NONI_URL;else process.env.KUTTER_NONI_URL=old;
 const {rpc}=web;
 const s=await rpc('sessions.create',{workspace:project});
 await rpc('models.list');
 for(let i=0;i<10;i++)await rpc('chat.send',{sessionId:s.id,model:'opt-test/model',text:'Synthetic task '+i+' '+('context '.repeat(700))});
 const job=await rpc('chat.start',{sessionId:s.id,model:'opt-test/model',text:'Return OK for final verification.'});
 let done;
 for(let i=0;i<100;i++){done=await rpc('chat.poll',{sessionId:s.id,id:job.id});if(done.state!=='running')break;await new Promise(ok=>setTimeout(ok,50));}
 assert.equal(done.state,'completed');assert.equal(done.text,'OK');
 assert.equal(calls,11);assert.equal(lastBody.messages.at(-1).content,'Return OK for final verification.');
 assert.equal(lastBody.stream_options?.include_usage,true);
 const events=await rpc('inspector.events',{sessionId:s.id,limit:150});
 const context=events.find(e=>e.stage==='context')?.detail?.result;
 const output=events.find(e=>e.stage==='output')?.detail?.result;
 assert.ok(context?.optimization?.omittedHistory>0);
 assert.ok(context.optimization.estimatedTokens<context.optimization.baselineEstimatedTokens);
 assert.equal(output.observedInputTokens,9000);assert.equal(output.observedCacheTokens,7500);
 assert.equal(output.observedOutputTokens,2);assert.equal(output.observedUncachedTokens,1500);
 const db=new DatabaseSync(join(temp,'state','topic3-telemetry.sqlite'),{readOnly:true});
 const row=db.prepare('SELECT input_tokens,output_tokens,cache_tokens,ttft_ms FROM calls ORDER BY seq DESC LIMIT 1').get();db.close();
 assert.equal(row.cache_tokens,7500);assert.equal(row.output_tokens,2);assert.ok(Number.isInteger(row.ttft_ms));
 const result={scope:'isolated real Kutter HTTP gateway with synthetic local provider',requests:calls,modelCalls,optimization:context.optimization,usage:row,providerNativeCache:'simulated API metadata; no paid or real upstream inference'};
 mkdirSync(join(root,'.cache','public-e2e'),{recursive:true});
 writeFileSync(join(root,'.cache','public-e2e','OTIMIZACAO-E2E.json'),JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify(result,null,2));
}finally{if(old===undefined)delete process.env.KUTTER_NONI_URL;else process.env.KUTTER_NONI_URL=old;if(web)await web.stop();await new Promise(ok=>mock.close(ok));}
