import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync } from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {MissionLedger} from '../src/control.mjs';
import {IndependentCritic} from '../src/critic.mjs';
import {MissionSupervisor} from '../src/delegates.mjs';
import {WorkIntegrator} from '../src/integration.mjs';

const folder=()=>mkdtempSync(join(tmpdir(),'kutter-security-'));
const job=(id,root,resource='.',dependsOn=[])=>({id,task:'harmless',adapter:'fixture',resource:resource==='.'?root:join(root,resource),dependsOn,criteria:[{id:'test',type:'file_exists',path:'a.txt'}]});
const review=(jobId)=>({accepted:true,jobId,reviewerId:'independent'});
const hash=str=>createHash('sha256').update(str).digest('hex');
test('M12 dependencies reject cycles, missing jobs and escaping paths without partial DB writes',()=>{
 const root=folder();mkdirSync(join(root,'a'));
 const ledger=new MissionLedger(join(root,'jobs.sqlite'));
 assert.throws(()=>ledger.create({id:'escape',workspace:root,jobs:[job('a',root,'../external')]}),/escapes/);
 assert.throws(()=>ledger.create({id:'cycle',workspace:root,jobs:[job('a',root,'.',['b']),job('b',root,'.',['a'])]}),/cycle/);
 assert.throws(()=>ledger.create({id:'missing',workspace:root,jobs:[job('a',root,'.',['unknown'])]}),/unknown dependency/i);
 assert.equal(ledger.jobs('cycle').length,0);
 ledger.close();
});
test('M12 overlapping write resources cannot claim concurrently',()=>{
 const root=folder();
 const ledger=new MissionLedger(join(root,'jobs.sqlite'),{maxConcurrent:2});
 ledger.create({id:'locks',workspace:root,jobs:[job('a',root),job('b',root)]});
 const first=ledger.claim('locks');
 assert.equal(first.id,'a');
 assert.equal(ledger.claim('locks'),null);
 ledger.transition('a','reviewing',{executor:'fixture'});
 ledger.transition('a','accepted',{result:review('a')});
 assert.equal(ledger.claim('locks')?.id,'b');
 ledger.close();
});
test('M12/M13 approval gate prevents any spawn when not explicitly approved',async()=>{
 const root=folder(),ledger=new MissionLedger(join(root,'jobs.sqlite'));
 ledger.create({id:'gate',workspace:root,jobs:[job('a',root)]});
 const runner=new MissionSupervisor({ledger,delegates:new Map(),critic:new IndependentCritic(),approved:false});
 await assert.rejects(runner.run('gate'),/Operator approval/);
 assert.equal(ledger.jobs('gate')[0].state,'ready');
 ledger.close();
});
test('M14 mandatory evidence and independent tests reject missing or failed actual proof',async()=>{
 const root=folder();writeFileSync(join(root,'a.txt'),'hello');
 const critic=new IndependentCritic({testVerifier:async()=>({code:1,output:'test failed'})});
 const bad=await critic.review({job:{id:'j',criteria:[{id:'must-pass',type:'test',required:true}]},workdir:root,executorId:'agent'});
 assert.equal(bad.accepted,false);
 const missing=await critic.review({job:{id:'j',criteria:[{id:'hash',type:'sha256_equals',path:'a.txt',expected:hash('different'),required:true}]},workdir:root,executorId:'agent'});
 assert.equal(missing.accepted,false);
 const good=new IndependentCritic({testVerifier:async()=>({code:0,output:'tests passed'})});
 const verdict=await good.review({job:{id:'j',criteria:[{id:'must-pass',type:'test',required:true}]},workdir:root,executorId:'agent'});
 assert.equal(verdict.accepted,true);
 assert.equal(verdict.findings[0].evidence[0].kind,'test');
});
test('M15 block paths with alternate data streams, parent traversal and preexisting user files',async()=>{
 const root=folder(),target=join(root,'target'),src=join(root,'source');mkdirSync(target);mkdirSync(src);
 writeFileSync(join(src,'a.txt'),'original');
 const common={jobId:'a',executorId:'fixture',review:review('a'),sourceRoot:src};
 const mgr=new WorkIntegrator(target);
 for(const p of ['../a.txt','folder:secret','CON.txt','.git/config']){
  await assert.rejects(mgr.plan([{...common,files:[{path:p,sha256:hash('original')}]}]),/Invalid artifact manifest/);
 }
 writeFileSync(join(target,'a.txt'),'user data');
 await assert.rejects(mgr.plan([{...common,files:[{path:'a.txt',sha256:hash('original')}]}]),/Destination exists/);
});
