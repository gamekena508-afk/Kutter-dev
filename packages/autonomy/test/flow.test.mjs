import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,readFileSync,existsSync,writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { MissionLedger } from '../src/control.mjs';
import { IndependentCritic } from '../src/critic.mjs';
import { ManagedDelegate,MissionSupervisor } from '../src/delegates.mjs';
import { WorkIntegrator } from '../src/integration.mjs';

const fixture=()=>mkdtempSync(join(tmpdir(),'kutter-topic2-'));
const worker=resolve(import.meta.dirname,'../fixtures/worker.mjs');
const spec=(id,root,dependsOn=[],expected=id)=>({id,task:id,adapter:id==='one'?'agent-A': 'agent-B',resource:join(root,id),dependsOn,criteria:[{id:'content',type:'content_contains',path:'result.txt',expected:'worker:'+expected,required:true}]});
const delegate=(id,root)=>new ManagedDelegate({id,executable:process.execPath,args:[worker],allowedRoot:root,timeoutMs:2500});
const digest=(buf)=>createHash('sha256').update(buf).digest('hex');

test('M12/M13/M14: two isolated agents run concurrently; dependent job waits for independent acceptance',async()=>{
  const root=fixture();for(const d of ['one','two','three'])mkdirSync(join(root,d));
  const ledger=new MissionLedger(join(root,'state.sqlite'),{maxConcurrent:2});
  const missionId=ledger.create({id:'demo',workspace:root,jobs:[spec('one',root),spec('two',root),spec('three',root,['one','two'])]});
  const delegates=new Map([['agent-A',delegate('agent-A',root)],['agent-B',delegate('agent-B',root)]]);
  const supervisor=new MissionSupervisor({ledger,delegates,critic:new IndependentCritic(),approved:true,concurrency:2});
  const result=await supervisor.run(missionId);
  assert.equal(result.dispatched,3);
  assert.ok(result.jobs.every(x=>x.state==='accepted'),JSON.stringify(result));
  const events=ledger.events(missionId);
  assert.equal(events.filter(e=>e.kind==='started').length,3);
  const starts=events.filter(e=>e.kind==='started');
  assert.deepEqual(starts.slice(0,2).map(e=>e.jobId),['one','two']);
  assert.ok(events.findIndex(e=>e.kind==='started' && e.jobId==='three')>events.findIndex(e=>e.kind==='accepted' && e.jobId==='two'));
  assert.equal(readFileSync(join(root,'one','result.txt'),'utf8'),'worker:one');
  assert.equal(readFileSync(join(root,'two','result.txt'),'utf8'),'worker:two');
  ledger.close();
});

test('M14: reject fake deliverable with no real matching evidence and fail closed on self review',async()=>{
  const root=fixture(),sub=join(root,'wrong');mkdirSync(sub);
  const ledger=new MissionLedger(join(root,'state.sqlite'));
  const job=spec('wrong',root,[],'expected');ledger.create({id:'fake',workspace:root,jobs:[job]});
  const r=await new MissionSupervisor({ledger,delegates:new Map([['agent-B',delegate('agent-B',root)]]),critic:new IndependentCritic(),approved:true}).run('fake');
  assert.equal(r.jobs[0].state,'rejected');
  assert.ok(ledger.getJob('wrong').result.blockers.length);
  const judge=new IndependentCritic({reviewerId:'agent-B'});
  await assert.rejects(judge.review({job,workdir:sub,executorId:'agent-B'}),/cannot review itself/);
  ledger.close();
});

test('M12: interrupted job cannot be repeated automatically after restart',()=>{
 const root=fixture(),dir=join(root,'one');mkdirSync(dir);
 let ledger=new MissionLedger(join(root,'state.sqlite'));
 ledger.create({id:'crash',workspace:root,jobs:[spec('one',root)]});
 assert.equal(ledger.claim('crash').state,'running');ledger.close();
 ledger=new MissionLedger(join(root,'state.sqlite'));
 assert.equal(ledger.claim('crash'),null);
 assert.equal(ledger.getJob('one').state,'interrupted');
 assert.throws(()=>ledger.reconcile('one'),/Explicit stop verification/);
 ledger.reconcile('one',{verifiedStopped:true});
 assert.equal(ledger.claim('crash').state,'running');
 ledger.close();
});

test('M13: cancellation reaches only child process owned by our delegate',async()=>{
 const root=fixture();mkdirSync(join(root,'slow'));
 const ledger=new MissionLedger(join(root,'state.sqlite'));
 ledger.create({id:'cancel',workspace:root,jobs:[spec('slow',root)]});
 const registry=new Map([['agent-B',delegate('agent-B',root)]]);
 const controller=new AbortController();
 const task=new MissionSupervisor({ledger,delegates:registry,critic:new IndependentCritic(),approved:true}).run('cancel',{signal:controller.signal});
 setTimeout(()=>controller.abort(),130);
 const result=await task;
 assert.equal(result.aborted,true);
 assert.equal(ledger.getJob('slow').state,'cancelled');
 ledger.close();
});

test('M15: checked, approved, conflict-free integration of two reviewed files and reversible archival',async()=>{
 const root=fixture(),target=join(root,'integrated');mkdirSync(target);
 const a=join(root,'a'),b=join(root,'b');mkdirSync(a);mkdirSync(b);
 const fileA='alpha.txt',fileB='beta.txt';writeFileSync(join(a,fileA),'A');writeFileSync(join(b,fileB),'B');
 const outputs=[
 {jobId:'a',executorId:'agentA',review:{accepted:true,jobId:'a',reviewerId:'critic'},sourceRoot:a,files:[{path:fileA,sha256:digest('A')}]},
 {jobId:'b',executorId:'agentB',review:{accepted:true,jobId:'b',reviewerId:'critic'},sourceRoot:b,files:[{path:fileB,sha256:digest('B')}]}
 ];
 const integration=new WorkIntegrator(target);
 const preview=await integration.plan(outputs);
 assert.equal(preview.files.length,2);
 await assert.rejects(integration.apply(preview),/approval/);
 const commit=await integration.apply(preview,{operatorApproved:true});
 assert.equal(commit.verified,true);
 assert.equal(readFileSync(join(target,fileA),'utf8'),'A');
 assert.equal(readFileSync(join(target,fileB),'utf8'),'B');
 const rollback=await integration.rollback(commit.token);
 assert.equal(rollback.files,2);
 assert.equal(existsSync(join(target,fileA)),false);
 assert.equal(existsSync(join(target,fileB)),false);
 assert.ok(rollback.archived.every(existsSync));
});


test('M15: a failed independent post-integration check archives newly written files without touching unrelated targets',async()=>{
 const root=fixture(),target=join(root,'integrated');mkdirSync(target);
 const a=join(root,'agent'),fileA='new.txt';mkdirSync(a);writeFileSync(join(a,fileA),'synthetic');
 writeFileSync(join(target,'preserved.txt'),'keep forever');
 const outputs=[{jobId:'test',executorId:'worker',review:{accepted:true,jobId:'test',reviewerId:'critic'},sourceRoot:a,files:[{path:fileA,sha256:digest('synthetic')}]}];
 const manager=new WorkIntegrator(target);
 const preview=await manager.plan(outputs);
 await assert.rejects(manager.apply(preview,{operatorApproved:true,verifyAfterIntegration:async()=>false}),/regression test failed/);
 assert.equal(existsSync(join(target,'new.txt')),false);
 assert.equal(readFileSync(join(target,'preserved.txt'),'utf8'),'keep forever');
 const q=join(target,'.kutter-quarantine');
 assert.equal(existsSync(q),true);
});

test('M15: duplicate paths, hashes and unreviewed output fail before any write',async()=>{
 const root=fixture(),target=join(root,'target'),a=join(root,'a'),b=join(root,'b');
 for(const p of [target,a,b])mkdirSync(p);
 writeFileSync(join(a,'same.txt'),'alpha');writeFileSync(join(b,'same.txt'),'beta');
 const artifact=(jobId,src,content)=>({jobId,executorId:jobId,review:{accepted:true,jobId,reviewerId:'critic'},sourceRoot:src,files:[{path:'same.txt',sha256:digest(content)}]});
 const inter=new WorkIntegrator(target);
 await assert.rejects(inter.plan([artifact('a',a,'alpha'),artifact('b',b,'beta')]),/Conflicting outputs/);
 await assert.rejects(inter.plan([{...artifact('a',a,'alpha'),review:{accepted:false,jobId:'a',reviewerId:'critic'}}]),/Unreviewed/);
 await assert.rejects(inter.plan([artifact('a',a,'false')]),/digest mismatch/);
 assert.equal(existsSync(join(target,'same.txt')),false);
});
