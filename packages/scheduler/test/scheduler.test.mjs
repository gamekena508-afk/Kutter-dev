import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DurableScheduler} from '../src/index.mjs';
const fixture=()=>mkdtempSync(join(tmpdir(),'kutter-schedule-'));
const iso=ms=>new Date(ms).toISOString();
test('M19: due local scheduled task actually executes once, survives restart without duplicate',async()=>{
 const root=fixture(),dbPath=join(root,'runs.sqlite'),observed=[];
 const handlers=new Map([['fixture',async(args,context)=>{observed.push([args,context.dueAt]);}]]);
 let scheduler=new DurableScheduler(dbPath,{handlers});
 const due=Date.now()-3000;
 scheduler.add({id:'check-one',handler:'fixture',runAt:iso(due),timezone:'America/Fortaleza',args:{value:5}});
 assert.deepEqual(await scheduler.executeDue({now:Date.now()}),[{id:'check-one',runId:scheduler.runs('check-one')[0].id,status:'completed',error:null}]);
 assert.equal(observed.length,1);
 assert.equal(observed[0][0].value,5);
 assert.equal(scheduler.get('check-one').state,'completed');
 scheduler.close();
 scheduler=new DurableScheduler(dbPath,{handlers});
 assert.deepEqual(await scheduler.executeDue(),[]);
 assert.equal(observed.length,1);
 scheduler.close();
});
test('M19: UTC-aware repeat executes within bounded runs and no catchup replay',async()=>{
 const root=fixture(),hits=[],scheduler=new DurableScheduler(join(root,'runs.sqlite'),{handlers:new Map([['count',async()=>hits.push(1)]])});
 const due=Date.now()-120000;
 scheduler.add({id:'repeat-me',handler:'count',runAt:iso(due),intervalMs:1000,maxRuns:2});
 assert.equal((await scheduler.executeDue({now:Date.now()})).length,1);
 assert.equal(scheduler.get('repeat-me').state,'scheduled');
 assert.equal((await scheduler.executeDue({now:Date.now()})).length,0);
 await scheduler.executeDue({now:Date.now()+1300});
 assert.equal(hits.length,2);
 assert.equal(scheduler.get('repeat-me').state,'completed');
 scheduler.close();
});
test('M19: running job interrupted across crash and never auto-resubmitted',()=>{
 const root=fixture(),path=join(root,'runs.sqlite'),handlers=new Map([['noop',async()=>true]]);
 let scheduler=new DurableScheduler(path,{handlers});
 scheduler.add({id:'crash-case',handler:'noop',runAt:iso(Date.now()-2000)});
 assert.equal(scheduler.claim().id,'crash-case');
 scheduler.close();
 scheduler=new DurableScheduler(path,{handlers});
 assert.equal(scheduler.get('crash-case').state,'interrupted');
 assert.throws(()=>scheduler.reconcile('crash-case',{reschedule:true}),/Explicit proof/);
 assert.equal(scheduler.claim(),null);
 scheduler.reconcile('crash-case',{verifiedStopped:true,reschedule:true});
 assert.equal(scheduler.claim(Date.now()+1000).id,'crash-case');
 scheduler.close();
});
test('M19: cancel only own task, no arbitrary process, secure arguments rejected',async()=>{
 const root=fixture(),hits=[];
 const s=new DurableScheduler(join(root,'db.sqlite'),{handlers:new Map([['local',async()=>hits.push(true)]])});
 assert.throws(()=>s.add({id:'bad',handler:'local',runAt:'2026-12-11T12:00:00'}),/Offset-aware/);
 assert.throws(()=>s.add({id:'bad',handler:'local',runAt:iso(Date.now()),args:{api_key:'hidden'}}),/sensitive/);
 assert.throws(()=>s.add({id:'bad',handler:'unregistered',runAt:iso(Date.now())}),/registered/);
 s.add({id:'cancel-me',handler:'local',runAt:iso(Date.now()-1000)});
 assert.equal(s.cancel('cancel-me').state,'cancelled');
 assert.equal((await s.executeDue()).length,0);
 assert.equal(hits.length,0);
 s.close();
});

test('M19: live host service executes a due task without explicit manual ticking',async()=>{
 const {SchedulerService}=await import('../src/service.mjs');
 const root=fixture(),results=[];
 const scheduler=new DurableScheduler(join(root,'service.sqlite'),{handlers:new Map([['event',async()=>results.push('executed')]])});
 scheduler.add({id:'host-fixture',handler:'event',runAt:iso(Date.now()-500)});
 const service=new SchedulerService(scheduler,{pollMs:120});
 try{
  assert.equal(service.start().running,true);
  await new Promise(resolve=>setTimeout(resolve,350));
  assert.deepEqual(results,['executed']);
  assert.equal(scheduler.get('host-fixture').state,'completed');
 }finally{service.stop();scheduler.close();}
});

test('M19: failed run is blocked until explicit reconciliation, never auto retried',async()=>{
 const root=fixture(),path=join(root,'db.sqlite');let calls=0;
 const s=new DurableScheduler(path,{handlers:new Map([['broken',async()=>{calls++;throw Error('fixture failure');}]])});
 s.add({id:'failure',handler:'broken',runAt:iso(Date.now()-1000)});
 assert.equal((await s.executeDue())[0].status,'failed');
 assert.deepEqual(await s.executeDue(),[]);
 assert.equal(calls,1);
 s.reconcile('failure',{verifiedStopped:true,reschedule:true});
 assert.equal((await s.executeDue({now:Date.now()+1000}))[0].status,'failed');
 assert.equal(calls,2);
 s.close();
});
