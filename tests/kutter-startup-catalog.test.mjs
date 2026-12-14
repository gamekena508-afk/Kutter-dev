import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {NoniClient,OpenCodeCli} from '../packages/gateway/src/engine.mjs';

const audited = new NoniClient(undefined,{catalogPath:new URL('./fixtures/catalog.json',import.meta.url)});
test('Kutter: 17 synthetic fixture routes, 7 providers, no auto-thinking for unverified levels',async()=>{
  const previous=globalThis.fetch;
  globalThis.fetch=async()=>({
    ok:true,status:200,json:async()=>({data:[
      {id:'cx/demo-reasoning',owned_by:'cx',supported_parameters:['reasoning_effort']},
      {id:'cf/@cf/qwen/qwen2.5-coder-32b-instruct',owned_by:'cf'},
      {id:'brand-new/candidate',owned_by:'brand-new'}
    ]})
  });
  try{
    const models=await audited.models();
    assert.equal(models.filter(x=>x.source==='audit').length,17);
    assert.equal(new Set(models.filter(x=>x.source==='audit').map(x=>x.providerId)).size,7);
    assert.equal(models.filter(x=>x.online).length,3);
    assert.equal(models.find(x=>x.id==='cx/demo-reasoning').thinkingSupported,false);
    assert.equal(models.find(x=>x.id==='cx/demo-reasoning').auditStatus,'smoke');
    assert.equal(models.find(x=>x.id==='brand-new/candidate').auditStatus,'experimental');
    assert.equal(models.find(x=>x.id==='openrouter/nvidia/nemotron-3.5-lightning:free').online,false);
  } finally {globalThis.fetch=previous;}
});
test('Kutter: offline Noni retains audited snapshot but never calls an offline model available',async()=>{
  const previous=globalThis.fetch;
  globalThis.fetch=async()=>{throw Error('offline');};
  try{
    const rows=await audited.models();
    assert.equal(rows.length,17);
    assert.equal(rows.some(x=>x.online),false);
  } finally {globalThis.fetch=previous;}
});
test('Kutter: OpenCode health never rejects with Windows spawn EINVAL',async()=>{
  const result=await new OpenCodeCli().health();
  assert.equal(typeof result.available,'boolean');
  if(result.available)assert.match(result.version,/opencode/i);
});
test('Kutter: gateway status RPC no longer blocks session startup',async()=>{
  const root=mkdtempSync(join(tmpdir(),'kutter-fixed-startup-'));
  mkdirSync(join(root,'state'));
  const server=resolve(import.meta.dirname,'../packages/gateway/src/server.mjs');
  const child=spawn(process.execPath,[server],{
    cwd:root,env:{...process.env,KUTTER_DATA_DIR:join(root,'state'),KUTTER_WORKSPACE:root},
    windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']
  });
  let pending='',id=1;
  const reader=createInterface({input:child.stdout,crlfDelay:Infinity});
  try{
    const answer=await new Promise((resolveAnswer,rejectAnswer)=>{
      const timer=setTimeout(()=>rejectAnswer(Error('Gateway start timeout')),9000);
      reader.on('line',line=>{try{
        const result=JSON.parse(line);
        if(result.id!==id)return;
        clearTimeout(timer);
        if(result.ok)resolveAnswer(result.result);else rejectAnswer(Error(result.error));
      }catch(e){rejectAnswer(e);}});
      child.once('error',rejectAnswer);
      child.stdin.write(JSON.stringify({id,method:'status',params:{}})+'\n');
    });
    assert.equal(answer.name,'Kutter');
    assert.equal(typeof answer.opencode.available,'boolean');
  }finally{
    child.stdin.end();
    await new Promise(resolveEnd=>{
      if(child.exitCode!==null)return resolveEnd();
      const timer=setTimeout(()=>{child.kill();resolveEnd();},4000);
      child.once('exit',()=>{clearTimeout(timer);resolveEnd();});
    });
  }
});
