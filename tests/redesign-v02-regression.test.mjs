import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SessionStore,NoniClient} from '../packages/gateway/src/engine.mjs';

test('V02 SQLite upgrade preserves legacy sessions and adds persistent favorites non-destructively',()=>{
  const path=join(mkdtempSync(join(tmpdir(),'kutter-v02-schema-')),'sessions.sqlite');
  const legacy=new DatabaseSync(path);
  legacy.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,workspace TEXT NOT NULL,created_at TEXT NOT NULL);"+
    "CREATE TABLE messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),role TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL);");
  legacy.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run('legacy-01','Legada','C:\\projeto','2026-12-10T00:00:00Z');
  legacy.close();
  let db=new SessionStore(path);
  assert.equal(db.list().length,1);
  assert.equal(Boolean(db.list()[0].favorite),false);
  assert.equal(db.favorite('legacy-01',true).favorite,true);
  db.close();
  db=new SessionStore(path);
  assert.equal(Boolean(db.list()[0].favorite),true);
  db.favorite('legacy-01',false);
  assert.equal(Boolean(db.list()[0].favorite),false);
  db.close();
});
test('V02 first user message titles session; order is insertion not same-millisecond timestamp',()=>{
  const path=join(mkdtempSync(join(tmpdir(),'kutter-v02-titles-')),'db.sqlite');
  const db=new SessionStore(path);
  const s=db.create('C:\\projeto');
  assert.equal(s.title,'Nova sessão');
  db.add(s.id,'user','Corrigir o player do jogo\nconservar assets');
  db.add(s.id,'assistant','Pronto');
  assert.equal(db.list()[0].title,'Corrigir o player do jogo');
  assert.deepEqual(db.messages(s.id).map(x=>x.role),['user','assistant']);
  db.close();
});
test('V02 Noni advertises OpenAI effort conditionally and never invents it for another format',async()=>{
  const previous=globalThis.fetch;const calls=[];
  globalThis.fetch=async(url,options)=>{
    calls.push({url,options});
    if(url.endsWith('/v1/models'))return {ok:true,json:async()=>({data:[
      {id:'cx/demo-reasoning',owned_by:'cx',capabilities:{reasoning:true,thinkingFormat:'openai'}},
      {id:'cf/@cf/qwen/qwen2.5-coder-32b-instruct',owned_by:'cf',capabilities:{reasoning:true,thinkingFormat:'qwen'}}
    ]})};
    return {ok:true,json:async()=>({choices:[{message:{content:'OK'}}],model:'cx/demo-reasoning'})};
  };
  try {
    const noni=new NoniClient();
    const all=await noni.models();
    const luna=all.find(x=>x.id==='cx/demo-reasoning');
    assert.deepEqual(luna.effortLevels,['low','medium','high']);
    assert.equal(luna.effortStatus,'advertised');
    assert.deepEqual(all.find(x=>x.providerId==='cf').effortLevels,[]);
    await assert.rejects(noni.chat({model:'cf/@cf/qwen/qwen2.5-coder-32b-instruct',messages:[{role:'user',content:'oi'}],effort:'high'}),/not advertised/);
    const reply=await noni.chat({model:luna.id,messages:[{role:'user',content:'oi'}],effort:'medium'});
    assert.equal(reply.text,'OK');
    const sent=calls.find(x=>x.options?.method==='POST');
    assert.equal(JSON.parse(sent.options.body).reasoning_effort,'medium');
  }finally{globalThis.fetch=previous;}
});
