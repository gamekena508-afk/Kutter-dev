import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {stageCandidate,evaluateCandidate} from '../scripts/recovery-candidate.mjs';
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'kutter-recovery-'));
 const source=join(root,'candidate.exe'),active=join(root,'installed.exe');
 await writeFile(source,'candidate fixture, not executable');await writeFile(active,'last known good fixture');
 const candidate=await stageCandidate({source,stagingRoot:join(root,'staged')});
 return {root,source,active,candidate};
}
test('recovery: unsigned candidate is rejected; installed executable untouched',async()=>{
 const x=await fixture(),r=await evaluateCandidate(x.candidate,()=>({status:'NotSigned'}));
 assert.equal(r.status,'BLOCKED_SIGNATURE');assert.equal(r.promoted,false);
 assert.equal(await readFile(x.active,'utf8'),'last known good fixture');
});
test('recovery: valid signature alone does not promote or claim native launch',async()=>{
 const x=await fixture(),r=await evaluateCandidate(x.candidate,()=>({status:'Valid',publisher:'synthetic test CA'}));
 assert.equal(r.status,'SIGNATURE_VALID_NATIVE_TEST_REQUIRED');assert.equal(r.nativeLaunchVerified,false);assert.equal(r.promoted,false);
});
test('recovery: modified candidate rejected before verification',async()=>{
 const x=await fixture();await writeFile(x.candidate.path,'tampered');
 await assert.rejects(evaluateCandidate(x.candidate,()=>{throw Error('must not call verifier')}),/integrity mismatch/);
});
test('recovery: new candidate creates a separate content-addressed copy, old retained',async()=>{
 const x=await fixture();await writeFile(x.source,'second candidate fixture');
 const next=await stageCandidate({source:x.source,stagingRoot:join(x.root,'staged')});
 assert.notEqual(next.path,x.candidate.path);
 assert.equal(await readFile(x.candidate.path,'utf8'),'candidate fixture, not executable');
 assert.equal(await readFile(x.active,'utf8'),'last known good fixture');
});
test('recovery: unavailable trust verifier fails closed',async()=>{
 const x=await fixture();await assert.rejects(evaluateCandidate(x.candidate,()=>{throw Error('verification unavailable')}),/verification unavailable/);
});
