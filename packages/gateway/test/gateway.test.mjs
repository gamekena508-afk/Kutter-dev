import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolPolicy, SessionStore, NoniClient } from '../src/engine.mjs';

const fixture = () => mkdtempSync(join(tmpdir(), 'kutter-topic1-'));
test('session persistence, reopening and isolation', () => {
  const root=fixture(), file=join(root,'sessions.sqlite');
  let db=new SessionStore(file);
  const first=db.create(root);
  db.add(first.id,'user','Ola teste');
  assert.equal(db.messages(first.id).length,1);
  db.close();
  db=new SessionStore(file);
  assert.equal(db.list().length,1);
  assert.equal(db.messages(first.id)[0].content,'Ola teste');
  db.close();
});
test('permission approval token single use and deny on protected paths', async()=>{
  const root=fixture(), policy=new ToolPolicy(root);
  writeFileSync(join(root,'existing.txt'),'hello');
  assert.equal((await policy.prepare('read_file',{path:'existing.txt'})).output,'hello');
  await assert.rejects(policy.prepare('read_file',{path:'../outside'}),/workspace/);
  await assert.rejects(policy.prepare('read_file',{path:'.env'}),/Sensitive/);
  const task=await policy.prepare('write_file',{path:'new.txt',content:'teste seguro'});
  assert.equal(task.status,'approval_required');
  assert.equal((await policy.confirm(task.id,false)).status,'denied');
  await assert.rejects(policy.confirm(task.id,true),/expired/);
  const approved=await policy.prepare('write_file',{path:'new.txt',content:'novo'});
  assert.equal((await policy.confirm(approved.id,true)).status,'completed');
  assert.equal(readFileSync(join(root,'new.txt'),'utf8'),'novo');
  await assert.rejects(policy.confirm(approved.id,true),/expired/);
  await assert.rejects((async()=>await policy.prepare('write_file',{path:'new.txt',content:'overwritten'}).then(x=>policy.confirm(x.id,true)))(),/EEXIST/);
});
test('search is bounded and ignores secret directories', async()=>{
  const root=fixture(), policy=new ToolPolicy(root);
  writeFileSync(join(root,'legal.txt'),'linha um\ntexto local\n');
  mkdirSync(join(root,'secrets'));
  writeFileSync(join(root,'secrets','secret.txt'),'texto local');
  const result=await policy.prepare('search_text',{query:'texto local'});
  assert.equal(result.output.length,1);
  assert.equal(result.output[0].path,'legal.txt');
});
test('NoniClient validates explicit model and effort without network', async()=>{
 const client=new NoniClient();
 await assert.rejects(client.chat({model:'m;rm',messages:[{role:'user',content:'x'}]}),/Invalid model/);
 await assert.rejects(client.chat({model:'luna',messages:[{role:'user',content:'x'}],effort:'inventado'}),/thinking effort/);
 assert.throws(()=>new NoniClient('http://0.0.0.0:20127'),/local Noni/);
});
