import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,existsSync,writeFileSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createServer} from 'node:http';
import {ToolPolicy,SessionStore,NoniClient,toolDecision} from '../packages/gateway/src/engine.mjs';
test('V05 runtime decision is restrictive by mode and permission, approval cannot override read-only',async()=>{
 const root=mkdtempSync(join(tmpdir(),'kutter-policy-'));const p=new ToolPolicy(root);
 assert.equal((await p.prepare('write_file',{path:'x.txt',content:'x'},{mode:'plan',permission:'auto'})).status,'denied');
 const ask=await p.prepare('write_file',{path:'ask.txt',content:'x'},{mode:'execute',permission:'ask'});assert.equal(ask.status,'approval_required');
 assert.equal((await p.confirm(ask.id,true,{mode:'plan',permission:'auto'})).status,'denied');assert.equal(existsSync(join(root,'ask.txt')),false);
 const allow=await p.prepare('write_file',{path:'allow.txt',content:'real'},{mode:'execute',permission:'edits'});assert.equal(allow.status,'completed');assert.equal(readFileSync(join(root,'allow.txt'),'utf8'),'real');
 await assert.rejects(p.prepare('write_file',{path:'../escape.txt',content:'x'},{mode:'execute',permission:'auto'}),/workspace/);
 assert.equal(toolDecision('run_test',{mode:'execute',permission:'edits'}),'ask');
 assert.equal(toolDecision('run_test',{mode:'execute',permission:'auto'}),'allow');
 assert.equal(toolDecision('run_test',{mode:'plan',permission:'auto'}),'deny');
 const read=await p.prepare('read_file',{path:'allow.txt'},{mode:'plan',permission:'ask'});assert.equal(read.output,'real');
});
test('V05 session policy survives restart and does not leak into another session',()=>{
 const root=mkdtempSync(join(tmpdir(),'kutter-execution-'));const file=join(root,'state.sqlite');let store=new SessionStore(file);const a=store.create(root),b=store.create(root);
 store.setExecution(a.id,{mode:'plan',permission:'ask'});assert.deepEqual(store.execution(b.id),{mode:'orchestrate',permission:'ask'});store.close();store=new SessionStore(file);assert.deepEqual(store.execution(a.id),{mode:'plan',permission:'ask'});assert.throws(()=>store.setExecution(b.id,{mode:'invalid',permission:'auto'}),/Invalid/);store.close();
});
test('V05 Noni client consumes actual SSE chunks and propagates cancellation on loopback fixture',async()=>{
 let sent=false;const http=createServer(async(req,res)=>{let data='';for await(const chunk of req)data+=chunk;const body=JSON.parse(data);assert.equal(body.stream,true);res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:'HEL'}}]})+'\n\n');sent=true;const timer=setTimeout(()=>{res.end('data: '+JSON.stringify({choices:[{delta:{content:'LO'}}]})+'\n\ndata: [DONE]\n\n')},80);res.on('close',()=>clearTimeout(timer));});
 await new Promise(r=>http.listen(0,'127.0.0.1',r));try{const client=new NoniClient('http://127.0.0.1:'+http.address().port);const deltas=[];const reply=await client.chat({model:'fixture',messages:[{role:'user',content:'hi'}],onDelta:d=>deltas.push(d)});assert.deepEqual(deltas,['HEL','LO']);assert.equal(reply.text,'HELLO');assert.equal(reply.streamed,true);const controller=new AbortController();await assert.rejects(client.chat({model:'fixture',messages:[{role:'user',content:'hi'}],onDelta:()=>controller.abort(),signal:controller.signal}));assert.equal(sent,true);}finally{http.closeAllConnections();await new Promise(r=>http.close(r));}
});
