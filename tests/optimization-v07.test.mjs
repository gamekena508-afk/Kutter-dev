import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assembleContext} from '../packages/inspector/src/context.mjs';
import {redact} from '../packages/inspector/src/index.mjs';
import {CatalogCache,normalizeUsage} from '../packages/gateway/src/optimization.mjs';
import {NoniClient,SessionStore} from '../packages/gateway/src/engine.mjs';
import {SkillStudio} from '../packages/gateway/src/studio.mjs';
import {LocalTelemetry} from '../packages/telemetry/src/index.mjs';

const inspector={modules:()=>[{id:'core',name:'Core',version:1,enabled:true,content:'Never claim actions not performed.'},{id:'repeat',name:'Repeated',version:1,enabled:true,content:'Never claim actions not performed.'}]};
const opts={inspector,projectId:'p-test',sessionId:'s-test',policy:'Read only. Never mutate.'};
test('OPT context: long history retains latest request, policy and relevant prior exact message',()=>{
 const prior=[{role:'user',content:'chave-projeto: zeta-roads use a ponte 17.'}];
 for(let i=0;i<40;i++)prior.push({role:i%2?'assistant':'user',content:'unrelated '+i+' '.repeat(10)+'lorem ipsum '.repeat(450)});
 const latest='corrija zeta-roads agora';
 const ctx=assembleContext({...opts,history:[...prior,{role:'user',content:latest}]});
 assert.equal(ctx.messages.at(-1).content,latest);
 assert.match(ctx.messages[0].content,/Read only/);
 assert.ok(ctx.messages.some(m=>m.content===prior[0].content&&m.role==='user'));
 assert.equal(ctx.optimization.duplicates,1);
 assert.ok(ctx.optimization.omittedHistory>0);
 assert.ok(ctx.optimization.estimatedTokens<ctx.optimization.baselineEstimatedTokens*.55);
 assert.equal(prior.length,41);
 console.log('OPT benchmark fixture '+JSON.stringify(ctx.optimization));
});
test('OPT stable prefix independent of draft and dynamic memory; invalidates on policy/module change',()=>{
 const a=assembleContext({...opts,userDraft:'a palavra alpha',memories:[{id:'a',layer:'PROJECT',key:'alpha',text:'alpha 42',status:'active'}]});
 const b=assembleContext({...opts,userDraft:'a palavra beta',memories:[{id:'b',layer:'PROJECT',key:'beta',text:'beta 27',status:'active'}]});
 assert.equal(a.optimization.stablePrefixSha256,b.optimization.stablePrefixSha256);
 assert.equal(a.messages[0].content,b.messages[0].content);
 assert.notEqual(a.optimization.stablePrefixSha256,assembleContext({...opts,policy:'Execute authorized edits.',userDraft:'alpha'}).optimization.stablePrefixSha256);
});
test('OPT preserves user identity and exact latest long prompt; irrelevant memory is not injected',()=>{
 const latest='A'.repeat(20000);
 const ctx=assembleContext({...opts,historyChars:100,history:[{role:'user',content:'old'},{role:'user',content:latest}],memories:[
 {id:'identity',layer:'USER',key:'identity',text:'Preserve my files.',status:'active'},
 {id:'noise',layer:'PROJECT',key:'marketing',text:'advertising campaign',status:'active'},
 {id:'hypothesis',layer:'SOUL',key:'bad',text:'unverified claim',status:'hypothesis'}]});
 assert.equal(ctx.messages.at(-1).content,latest);
 assert.ok(ctx.components.some(c=>c.id==='memory-identity'));
 assert.ok(!ctx.components.some(c=>c.id==='memory-noise'||c.id==='memory-hypothesis'));
});
test('OPT cache telemetry normalizes common provider schemas and unknown safely',()=>{
 assert.deepEqual(normalizeUsage({prompt_tokens:100,completion_tokens:8,prompt_tokens_details:{cached_tokens:70}}),
 {inputTokens:100,outputTokens:8,cacheTokens:70,cacheWriteTokens:null,uncachedTokens:30,cacheStatus:'hit'});
 assert.equal(normalizeUsage({prompt_tokens:100,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:100}).cacheStatus,'miss');
 assert.equal(normalizeUsage({prompt_tokens:100}).cacheTokens,null);
 assert.equal(normalizeUsage({prompt_tokens:100,prompt_tokens_details:{cached_tokens:101}}).cacheStatus,'unknown');
 assert.equal(normalizeUsage({input_tokens:10,cache_creation_input_tokens:20,cache_read_input_tokens:70,output_tokens:5}).inputTokens,100);
 assert.equal(normalizeUsage({input_tokens:100,input_tokens_details:{cached_tokens:80}}).inputTokens,100);
 assert.equal(normalizeUsage({usageMetadata:{promptTokenCount:100,cachedContentTokenCount:65,candidatesTokenCount:5}}).cacheTokens,65);
 assert.equal(normalizeUsage({prompt_cache_hit_tokens:10,prompt_cache_miss_tokens:3}).inputTokens,13);
 assert.equal(normalizeUsage(null).cacheStatus,'unknown');
 assert.equal(redact({observedCacheTokens:70,observedCacheWriteTokens:20,observedUncachedTokens:30,baselineEstimatedTokens:100}).observedCacheTokens,70);
});
test('OPT TTL catalog single flight, copies, forced refresh and invalidation',async()=>{
 let t=0,calls=0;const c=new CatalogCache({ttlMs:100,now:()=>t});
 const load=async()=>({value:[{n:++calls}],cacheable:true});
 const [a,b]=await Promise.all([c.get(load),c.get(load)]);
 assert.equal(calls,1);a[0].n=0;assert.equal(b[0].n,1);
 assert.equal((await c.get(load))[0].n,1);
 t=101;assert.equal((await c.get(load))[0].n,2);
 assert.equal((await c.get(load,{fresh:true}))[0].n,3);
 c.invalidate();assert.equal((await c.get(load))[0].n,4);
 await c.get(async()=>({value:[],cacheable:false}),{fresh:true});
 assert.equal((await c.get(load))[0].n,5);
 assert.equal(c.stats().coalesced,1);
});
test('OPT real local HTTP client uses single catalog fetch for vision and reasoning, retains usage',async t=>{
 let models=0,requests=0;
 const server=createServer(async(req,res)=>{
   if(req.url==='/v1/models'){models++;res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'test-model',capabilities:{vision:true,reasoning:true,thinkingFormat:'openai'}}]}));return;}
   let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);requests++;
   assert.equal(body.model,'test-model');assert.equal(body.reasoning_effort,'low');
   if(body.stream){res.setHeader('content-type','text/event-stream');res.end('data: '+JSON.stringify({model:'test-model',choices:[{delta:{content:'ok'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[],usage:{prompt_tokens:100,completion_tokens:1,prompt_tokens_details:{cached_tokens:70}}})+'\n\ndata: [DONE]\n\n');}
   else {res.setHeader('content-type','application/json');res.end(JSON.stringify({model:'test-model',choices:[{message:{content:'ok'}}],usage:{prompt_tokens:100,prompt_tokens_details:{cached_tokens:70}}}));}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
 const client=new NoniClient('http://127.0.0.1:'+server.address().port);
 const messages=[{role:'user',content:[{type:'text',text:'inspect'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}];
 const a=await client.chat({model:'test-model',messages,effort:'low'});
 let text='';const b=await client.chat({model:'test-model',messages,effort:'low',onDelta:d=>text+=d});
 assert.equal(a.text,'ok');assert.equal(text,'ok');assert.equal(normalizeUsage(b.usage).cacheTokens,70);
 assert.equal(models,1);assert.equal(requests,2);assert.ok(client.catalogCache.stats().hits>=3);
});
test('OPT history storage remains complete while query window bounded',()=>{
 const root=mkdtempSync(join(tmpdir(),'kutter-opt-'));const store=new SessionStore(join(root,'s.sqlite'));
 const session=store.create(root);for(let i=0;i<110;i++)store.add(session.id,i%2?'assistant':'user','msg '+i);
 const window=store.recentMessages(session.id,100);assert.equal(window.total,110);assert.equal(window.messages.length,100);assert.equal(window.messages[0].content,'msg 10');assert.equal(store.messages(session.id).length,110);store.close();
});
test('OPT Skill only reads active matched revisions, still rejects changed matched file',()=>{
 const root=mkdtempSync(join(tmpdir(),'kutter-opt-skill-'));const s=new SkillStudio(root);
 const a=s.save('p-test','alpha',{content:'Alpha',triggers:['alpha']});const b=s.save('p-test','beta',{content:'Beta',triggers:['beta']});
 s.activate('p-test','alpha',a.version,true);s.activate('p-test','beta',b.version,true);
 writeFileSync(b.path,'changed outside approval');
 assert.equal(s.match('p-test','alpha').matches[0].id,'alpha');
 assert.throws(()=>s.match('p-test','beta'),/integrity/);s.close();
});
test('OPT SQLite distinguishes absent cache metrics from observed zero',()=>{
 const root=mkdtempSync(join(tmpdir(),'kutter-opt-telemetry-'));const s=new LocalTelemetry(join(root,'t.sqlite'));
 const row={provider:'noni',model:'test',route:'test',status:'completed'};
 s.record(row);assert.equal(s.summary().observedCacheTokens,null);assert.equal(s.summary().cacheReports,0);
 s.record({...row,cacheTokens:0});s.record({...row,cacheTokens:60,ttftMs:200});
 assert.equal(s.summary().observedCacheTokens,60);assert.equal(s.summary().cacheReports,2);assert.equal(s.summary().cacheHits,1);assert.equal(s.summary().averageTtftMs,200);s.close();
});
