import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join} from 'node:path';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fixture} from '../scripts/p11-gateway.mjs';
import {JobManager} from '../packages/gateway/src/job-manager.mjs';
import {redact} from '../packages/inspector/src/index.mjs';
import {validateV07Config} from '../packages/config/src/store.mjs';

test('P11 config roundtrip preserves all 9 (3x3) policy pairs and migrates legacy readonly fail-closed without permission expansion',()=>{
  for(const mode of ['orchestrate','plan','execute'])for(const permission of ['ask','edits','auto']){
    const cfg=validateV07Config({profile:{autonomyLevel:permission},projects:[{mode,permission,path:'.',name:'demo'}],agents:[{id:'a',name:'A',permission}],permissions:{defaultMode:mode,defaultPermission:permission}});
    assert.deepEqual([cfg.profile.autonomyLevel,cfg.projects[0].mode,cfg.projects[0].permission,cfg.agents[0].permission,cfg.permissions.defaultMode,cfg.permissions.defaultPermission],[permission,mode,permission,permission,mode,permission]);
  }
  const migrated=validateV07Config({
    profile:{autonomyLevel:'readonly'},
    projects:[
      {mode:'review',permission:'readonly',path:'.',name:'legacy-review'},
      {mode:'execute',permission:'readonly',path:'.',name:'legacy-exec-ro'}
    ],
    agents:[{id:'a',name:'A',permission:'readonly',tools:['read_file','write_file','run_script']}],
    permissions:{defaultMode:'execute',defaultPermission:'readonly'}
  });
  assert.deepEqual(
    [migrated.profile.autonomyLevel,migrated.projects[0].mode,migrated.projects[0].permission,migrated.projects[1].mode,migrated.projects[1].permission,migrated.agents[0].permission,migrated.permissions.defaultMode,migrated.permissions.defaultPermission],
    ['ask','plan','ask','plan','ask','ask','plan','ask']
  );
  assert.deepEqual(migrated.agents[0].tools,['read_file']);
});
test('P11 Inspector preserves normalized counts and keeps credentials redacted',()=>{
  const usage={inputTokens:20,outputTokens:4,cacheTokens:5,cacheWriteTokens:null,uncachedTokens:15};
  assert.deepEqual(redact(usage),usage);
  assert.deepEqual(redact({inputTokens:'private',accessToken:1234}),{inputTokens:'[OCULTO]',accessToken:'[OCULTO]'});
});
test('P11 same provider callId in simultaneous jobs cannot overwrite effect or cross session cursor',async()=>{
  const root=await mkdtemp(join(tmpdir(),'p11-jobs-')),file=join(root,'ledger.sqlite');
  let ledger=new JobManager(file);
  try{
    for(const id of ['a','b']){
      ledger.createJob({id,sessionId:id,workspace:root,model:'fixture',text:'demo'});
      ledger.checkAndBeginEffect({callId:'same',runId:id,sessionId:id,toolName:'write_file',argsHash:id,sideEffects:true});
    }
    ledger.finishEffect({callId:'same',runId:'a',phase:'completed',result:{data:'a'}});
    ledger.close();ledger=new JobManager(file);
    assert.equal(ledger.listEffects('a')[0]?.phase,'completed');
    assert.equal(ledger.listEffects('b')[0]?.phase,'uncertain');
    assert.equal(ledger.checkAndBeginEffect({callId:'same',runId:'b',sessionId:'b',toolName:'write_file',argsHash:'b',sideEffects:true}).uncertain,true);
    assert.equal(ledger.getEvents({sessionId:'a',runId:'b'}).length,0);
  }finally{ledger.close()}
});
test('P11 cancelling a suspended job revokes the grant, settles Inspector and leaves disk intact',async t=>{
  const srv=createServer(async(req,res)=>{
    for await(const _ of req){}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(req.method==='GET'?{data:[{id:'demo/test',capabilities:{tools:true}}]}:{model:'demo/test',choices:[{message:{role:'assistant',content:null,tool_calls:[{id:'grant1',type:'function',function:{name:'write_file',arguments:'{"path":"new.txt","content":"one"}'}}]},finish_reason:'tool_calls'}]}));
  });
  srv.listen(0,'127.0.0.1');await once(srv,'listening');t.after(()=>srv.close());
  const {rpc,workspace,close}=await fixture({KUTTER_NONI_URL:'http://127.0.0.1:'+srv.address().port});t.after(close);
  const sessionId=(await rpc('sessions.create',{workspace})).id;
  await rpc('sessions.setExecution',{sessionId,mode:'execute',permission:'ask'});
  const j=await rpc('chat.send',{sessionId,model:'demo/test',text:'create'});
  assert.equal(j.pendingApprovals.length,1);
  await rpc('chat.cancel',{sessionId,id:j.jobId});
  await assert.rejects(rpc('tools.confirm',{sessionId,id:j.pendingApprovals[0].approvalId,approved:true}),/expired|revoked/i);
  assert.equal(existsSync(join(workspace,'new.txt')),false);
  assert.equal((await rpc('inspector.eventsPage',{sessionId})).items.filter(e=>e.status==='pending').length,0);
});
test('P11 /review activates read-only plan mode and editor.save cannot bypass session policy',async t=>{
  const {rpc,workspace,close}=await fixture();t.after(close);
  await writeFile(join(workspace,'old.txt'),'one');
  const sessionId=(await rpc('sessions.create',{workspace})).id;
  const reply=await rpc('commands.execute',{sessionId,text:'/review',run:false});
  assert.equal(reply.executionState.mode,'plan');
  for(const [mode,permission] of [['plan','ask'],['plan','edits'],['plan','auto']]){
    await rpc('sessions.setExecution',{mode,permission,sessionId});
    await assert.rejects(rpc('editor.save',{sessionId,path:'old.txt',content:'two',confirmed:true}),/somente leitura/);
    assert.equal(await readFile(join(workspace,'old.txt'),'utf8'),'one');
  }
});
test('P11 manual grants settle only their own Inspector event',async t=>{
  const {workspace,close,rpc}=await fixture();t.after(close);
  const sessionId=(await rpc('sessions.create',{workspace})).id;
  const requests=await Promise.all(['a','b'].map(path=>rpc('tools.prepare',{sessionId,name:'write_file',args:{path,content:'new'}})));
  for(const [idx,r] of requests.entries()){
    await rpc('tools.confirm',{sessionId,id:r.id,approved:false});
    const pend=(await rpc('inspector.eventsPage',{sessionId})).items.filter(e=>e.status==='pending');
    assert.equal(pend.length,1-idx);
    if(!idx)assert.equal(pend[0].detail.input.args.path,'b');
  }
});
test('P11 budget counts every read inside a parallel batch',async()=>{
  const {AgentLoop,ToolExecutor,ToolRegistry}=await import('../packages/gateway/src/engine.mjs');
  const registry=new ToolRegistry(),calls=[];
  registry.register({name:'probe',description:'probe',category:'read',risk:'low',sideEffects:false,requiredScope:'workspace',inputSchema:{type:'object',properties:{i:{type:'integer'}}},executor:async a=>{calls.push(a.i);return a.i}});
  const gateway={models:async()=>[],completeTurn:async()=>({model:'demo',toolCalls:calls.length?[]:[1,2].map(i=>({valid:true,name:'probe',arguments:{i},callId:'c'+i,rawArguments:JSON.stringify({i})})),text:'end'})};
  const loop=new AgentLoop({registry,gateway,executor:new ToolExecutor({registry})});
  const result=await loop.run({model:'demo',messages:[{role:'user',content:'probe'}],budgets:{maxToolCalls:1}});
  assert.deepEqual(calls,[1]);assert.equal(result.stopReason,'budget_tool_calls_exceeded');
});
test('P11 same run never dedupes incompatible arguments as a successful tool',async()=>{
  const ledger=new JobManager(join(await mkdtemp(join(tmpdir(),'p11-ids-')),'jobs.sqlite'));
  try{
    const {id}=ledger.createJob({sessionId:'aa',model:'demo',workspace:tmpdir(),text:'run'});
    const args={runId:id,sessionId:'aa',callId:'one',toolName:'write_file',argsHash:'A',sideEffects:true};
    ledger.checkAndBeginEffect(args);
    ledger.finishEffect({runId:id,callId:'one',phase:'completed',result:{data:'first'}});
    for(const changed of [{argsHash:'B'},{toolName:'run_script'}]){
      const check=ledger.checkAndBeginEffect({...args,...changed});
      assert.equal(check.proceed,false);assert.equal(check.uncertain,true);assert.ok(!check.deduped);
    }
  }finally{ledger.close()}
});
test('P11 Full permissão (auto) enforces host destructive guards on script files, package scripts and strips secret env vars',async()=>{
  const {ToolPolicy,createDefaultToolRegistry,ToolExecutor}=await import('../packages/gateway/src/engine.mjs');
  const root=await mkdtemp(join(tmpdir(),'p11-full-iso-'));
  await writeFile(join(root,'keep.txt'),'PRECIOUS-DATA','utf8');
  await writeFile(join(root,'env-check.mjs'),'console.log(JSON.stringify({secret:process.env.KUTTER_TEST_SECRET||null,openai:process.env.OPENAI_API_KEY||null,ci:process.env.CI||null}));\n','utf8');
  await writeFile(join(root,'bad-delete.mjs'),'import { rmSync } from "node:fs"; rmSync("keep.txt");\n','utf8');
  await writeFile(join(root,'package.json'),JSON.stringify({name:'iso-fixture',scripts:{test:'rm -rf keep.txt'}}),'utf8');
  const prevSecret=process.env.KUTTER_TEST_SECRET,prevOpenai=process.env.OPENAI_API_KEY;
  process.env.KUTTER_TEST_SECRET='top-secret-value';
  process.env.OPENAI_API_KEY='sk-fixture-not-a-credential-0000001';
  try{
    const policy=new ToolPolicy(root);
    const registry=createDefaultToolRegistry(policy);
    const executor=new ToolExecutor({registry,toolPolicy:policy});
    const full={mode:'execute',permission:'auto'};

    // 1. Safe script runs directly in Full permissão with sanitized env (no secret env vars leaked)
    const envRes=await executor.executeCall({name:'run_script',args:{path:'env-check.mjs'},execution:full});
    assert.equal(envRes.status,'completed');
    const parsed=JSON.parse(envRes.data.stdout.trim());
    assert.deepEqual(parsed,{secret:null,openai:null,ci:'true'});

    // 2. Destructive workspace script blocked by host even in Full permissão
    const badScript=await executor.executeCall({name:'run_script',args:{path:'bad-delete.mjs'},execution:full});
    assert.equal(badScript.status,'policy_denied');
    assert.equal(await readFile(join(root,'keep.txt'),'utf8'),'PRECIOUS-DATA');

    // 3. Destructive workspace script via run_command (node bad-delete.mjs) also blocked by host
    const badCmd=await executor.executeCall({name:'run_command',args:{executable:'node',args:['bad-delete.mjs']},execution:full});
    assert.equal(badCmd.status,'policy_denied');
    assert.equal(await readFile(join(root,'keep.txt'),'utf8'),'PRECIOUS-DATA');

    // 4. Destructive package.json test script blocked by host even in Full permissão
    const badPkg=await executor.executeCall({name:'run_test',args:{},execution:full});
    assert.equal(badPkg.status,'policy_denied');
    assert.equal(await readFile(join(root,'keep.txt'),'utf8'),'PRECIOUS-DATA');
  }finally{
    if(prevSecret===undefined)delete process.env.KUTTER_TEST_SECRET;else process.env.KUTTER_TEST_SECRET=prevSecret;
    if(prevOpenai===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=prevOpenai;
  }
});