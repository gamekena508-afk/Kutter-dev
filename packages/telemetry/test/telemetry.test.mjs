import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LocalTelemetry} from '../src/index.mjs';
const mk=()=>mkdtempSync(join(tmpdir(),'kutter-metrics-'));
test('M20: independently record real failure, provider and unknown cost through SQLite reopen',()=>{
 const path=join(mk(),'metrics.sqlite');
 let store=new LocalTelemetry(path);
 store.record({missionId:'m1',jobId:'j1',provider:'noni',model:'cf',route:'noni/cf',status:'completed',durationMs:125,inputTokens:15,outputTokens:4,toolCalls:1,costUsd:null});
 store.record({missionId:'m1',jobId:'j2',provider:'noni',model:'cf',route:'noni/cf',status:'rate_limited',durationMs:20,costUsd:null});
 store.close();store=new LocalTelemetry(path);
 const result=store.summary({provider:'noni',model:'cf'});
 assert.equal(result.count,2);assert.equal(result.failures,1);assert.equal(result.completions,1);
 assert.equal(result.observedInputTokens,15);assert.equal(result.unknownCosts,2);
 assert.equal(result.observedCostUsd,0);
 assert.equal(store.admit({missionId:'m1',maxObservedCostUsd:1}).allowed,false);
 store.close();
});
test('M20: only measured quota source counts; no inferred balance',()=>{
 const store=new LocalTelemetry(join(mk(),'metrics.sqlite'));
 assert.equal(store.quota('noni').remaining,null);
 assert.throws(()=>store.setQuota({provider:'noni',remaining:5}),/source/);
 store.setQuota({provider:'noni',remaining:5,unit:'requests',source:'official-provider-header',verifiedAt:new Date().toISOString()});
 assert.equal(store.quota('noni').remaining,5);
 store.close();
});

test('M20 regression: a real Noni model id containing @ can be recorded without preventing assistant delivery',()=>{
  const store=new LocalTelemetry(join(mk(),'routes.sqlite'));
  store.record({provider:'noni',model:'cf/@cf/qwen/qwen2.5-coder-32b-instruct',route:'cf/@cf/qwen/qwen2.5-coder-32b-instruct',
    status:'completed',inputTokens:5,outputTokens:2,costUsd:null});
  assert.equal(store.summary({model:'cf/@cf/qwen/qwen2.5-coder-32b-instruct'}).count,1);
  assert.throws(()=>store.record({provider:'noni',model:'secret=abcd',route:'cf',status:'completed'}),/Invalid model/);
  store.close();
});

test('M20: secret-bearing and prompt fields are rejected; observed token budget enforces limit',()=>{
 const store=new LocalTelemetry(join(mk(),'metrics.sqlite'));
 assert.throws(()=>store.record({provider:'noni',model:'cf',route:'cf',status:'completed',prompt:'secret'}),/Unrecognized/);
 assert.throws(()=>store.record({provider:'noni',model:'cf',route:'cf',status:'completed',costUsd:-1}),/cost/);
 store.record({missionId:'m2',provider:'noni',model:'cf',route:'cf',status:'completed',inputTokens:90,outputTokens:10,costUsd:0.05});
 assert.equal(store.admit({missionId:'m2',maxObservedTokens:100}).allowed,false);
 assert.equal(store.admit({missionId:'m2',maxObservedCostUsd:0.1}).allowed,true);
 store.close();
});
