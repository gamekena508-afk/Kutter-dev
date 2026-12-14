import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {IndependentCritic} from '../packages/autonomy/src/critic.mjs';

const digest=v=>createHash('sha256').update(v).digest('hex');
const setup=()=>{const root=mkdtempSync(join(tmpdir(),'kutter-critic-'));writeFileSync(join(root,'actual.txt'),'Verified patch');return root;};
const item=(criterion)=>({id:'benchmark',criteria:[{id:'required-1',required:true,...criterion}]});
const review=async(root,criterion,critic=new IndependentCritic())=>critic.review({job:item(criterion),workdir:root,executorId:'executor'});
const rejected=async(criterion,critic)=>assert.equal((await review(setup(),criterion,critic)).accepted,false);
test('M22 critic known defect 1: absent output fails',async()=>rejected({type:'file_exists',path:'missing.txt'}));
test('M22 critic known defect 2: wrong content fails',async()=>rejected({type:'content_contains',path:'actual.txt',expected:'Wrong'}));
test('M22 critic known defect 3: wrong hash fails',async()=>rejected({type:'sha256_equals',path:'actual.txt',expected:digest('Wrong')}));
test('M22 critic known defect 4: path traversal fails',async()=>rejected({type:'file_exists',path:'../outside.txt'}));
test('M22 critic known defect 5: independent test failure blocks',async()=>rejected({type:'test'},new IndependentCritic({testVerifier:async()=>({code:1,output:'failure'})})));
test('M22 critic known defect 6: missing required evidence fails',async()=>{
 const r=await new IndependentCritic().review({job:{id:'benchmark',criteria:[]},workdir:setup(),executorId:'executor'});
 assert.equal(r.accepted,false);assert.match(r.blockers.join(' '),/No mandatory/);
});
test('M22 critic control 1: actual matching file accepted',async()=>{
 const r=await review(setup(),{type:'content_contains',path:'actual.txt',expected:'Verified patch'});
 assert.equal(r.accepted,true);assert.equal(r.findings[0].evidence[0].kind,'file');
});
test('M22 critic control 2: independent passing test accepted',async()=>{
 const r=await review(setup(),{type:'test'},new IndependentCritic({testVerifier:async()=>({code:0,output:'verified'})}));
 assert.equal(r.accepted,true);assert.equal(r.findings[0].evidence[0].kind,'test');
});
