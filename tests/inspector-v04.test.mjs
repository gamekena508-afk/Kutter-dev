import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {KutterInspector,projectKey,redact} from '../packages/inspector/src/index.mjs';
import {assembleContext} from '../packages/inspector/src/context.mjs';

const fixture=()=>{const root=mkdtempSync(join(tmpdir(),'kutter-v04-test-'));const workspace=join(root,'projeto');mkdirSync(workspace);return {root,workspace};};

test('V04: Prompt Studio revision, draft isolation, explicit activation, rollback and reopen',()=>{
 const {root,workspace}=fixture(),project=projectKey(workspace),dir=join(root,'data');
 let inspect=new KutterInspector(dir);
 assert.equal(inspect.modules(project).length,5);
 const initial=inspect.modules(project).find(x=>x.id==='soul');
 const saved=inspect.saveDraft(project,'soul','Versão testada do Kutter autoral.');
 assert.equal(inspect.modules(project).find(x=>x.id==='soul').content,initial.content);
 assert.equal(inspect.modules(project).find(x=>x.id==='soul').draft.version,saved.version);
 const act=inspect.activate(project,'soul',saved.version,true);
 assert.equal(inspect.modules(project).find(x=>x.id==='soul').content,'Versão testada do Kutter autoral.');
 assert.equal(act.enabled,true);
 inspect.activate(project,'soul',act.version,false);
 assert.equal(inspect.modules(project).find(x=>x.id==='soul').enabled,false);
 inspect.activate(project,'soul',0,true);
 assert.equal(inspect.modules(project).find(x=>x.id==='soul').content,initial.content);
 assert.equal(inspect.history(project,'soul').length,4);
 inspect.close();
 inspect=new KutterInspector(dir);
 assert.equal(inspect.modules(project).find(x=>x.id==='soul').content,initial.content);
 assert.equal(inspect.modules(project+'other').find(x=>x.id==='soul').version,0);
 inspect.close();
});
test('V04: events are append-only, scoped and do not leak credential-shaped fields',()=>{
 const {root,workspace}=fixture(),project=projectKey(workspace),inspector=new KutterInspector(join(root,'data'));
 inspector.trace({projectId:project,sessionId:'session-v04',stage:'model',input:{model:'cf',authorization:'Bearer token0123456789012345',prompt:'api_key=EXAMPLESECRET123456'}});
 const rows=inspector.events(project,'session-v04');
 assert.equal(rows.length,1);
 assert.match(JSON.stringify(rows),/OCULTO|CREDENCIAL OCULTA/);
 assert.ok(!JSON.stringify(rows).includes('EXAMPLESECRET123456'));
 assert.deepEqual(inspector.events(project,'other-session'),[]);
 assert.deepEqual(inspector.events(projectKey(join(root,'other')),'session-v04'),[]);
 assert.throws(()=>inspector.trace({projectId:project,sessionId:'session-v04',stage:'private-chain-of-thought'}));
 inspector.close();
});
test('V04: context assembler captures exact local contributions, model usage unknown until observed',()=>{
 const {root,workspace}=fixture(),project=projectKey(workspace),inspector=new KutterInspector(join(root,'data'));
 const input={inspector,projectId:project,sessionId:'session-v04',
   history:[{role:'user',content:'projeto de estrada'}],
   userDraft:'corrigir junção',
   memories:[{id:'note-1',text:'Não excluir arquivos',key:'preferencia',source:'usuário',status:'active'}],
   skills:[{id:'skill-test',version:1,content:'Usar testes de colisão.'}]};
 const ctx=assembleContext(input);
 assert.equal(ctx.components.filter(c=>c.kind==='prompt').length,5);
 assert.equal(ctx.components.filter(c=>c.kind==='memory').length,1);
 assert.equal(ctx.components.filter(c=>c.kind==='skill').length,1);
 assert.equal(ctx.messages[0].role,'system');
 assert.ok(ctx.messages.at(-1).content.includes('corrigir junção'));
 assert.equal(ctx.observedProviderTokens,null);
 assert.ok(ctx.estimatedTokens>0);
 inspector.close();
});
test('V04: artifact viewer previews real image and code but denies secrets, symlinks and traversal',()=>{
 const {root,workspace}=fixture(),inspector=new KutterInspector(join(root,'data'));
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==','base64');
 writeFileSync(join(workspace,'mapa-antes.png'),png);
 writeFileSync(join(workspace,'gerador.lua'),'local estrada = "teste"\n');
 writeFileSync(join(workspace,'.env'),'TOKEN=fake-not-for-view');
 const rows=inspector.files(workspace);
 assert.ok(rows.some(x=>x.name==='mapa-antes.png'));
 assert.ok(!rows.some(x=>x.name==='.env'));
 const pic=inspector.preview(workspace,'mapa-antes.png');
 assert.match(pic.src,/^data:image\/png;base64,/);
 assert.equal(pic.size,png.length);
 assert.match(inspector.preview(workspace,'gerador.lua').text,/estrada/);
 assert.throws(()=>inspector.preview(workspace,'../private.txt'),/escapes workspace|denied/);
 assert.throws(()=>inspector.preview(workspace,'.env'),/denied/);
 try{symlinkSync(join(workspace,'gerador.lua'),join(workspace,'shortcut.lua'),'file');
   assert.throws(()=>inspector.preview(workspace,'shortcut.lua'),/Symlink denied/);}catch(e){if(e.code!=='EPERM'&&e.code!=='EACCES')throw e;}
 inspector.close();
});
