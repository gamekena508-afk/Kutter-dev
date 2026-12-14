import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {SkillStudio} from '../packages/gateway/src/studio.mjs';import {redact} from '../packages/inspector/src/index.mjs';
test('V05 authorial Skill drafts, trigger conflict, explicit activation, rollback and project isolation',()=>{
 const root=mkdtempSync(join(tmpdir(),'kutter-authorial-'));let studio=new SkillStudio(root);const p='p-test',other='p-other';
 const v1=studio.save(p,'alpha',{content:'Use alpha.',triggers:['orbital']});assert.match(readFileSync(v1.path,'utf8'),/Use alpha/);assert.equal(studio.match(p,'orbital').matches.length,0);
 studio.activate(p,'alpha',1,true);assert.equal(studio.match(p,'ORBITAL').matches[0].version,1);
 const v2=studio.save(p,'alpha',{content:'Use beta.',triggers:['orbital']});assert.equal(v2.version,2);assert.equal(studio.match(p,'orbital').matches[0].version,1);studio.activate(p,'alpha',2,true);
 studio.save(p,'beta',{content:'Other.',triggers:['orbital']});studio.activate(p,'beta',1,true);assert.equal(studio.match(p,'orbital').conflicts[0].id,'beta');
 studio.activate(p,'alpha',1,true);assert.equal(studio.match(p,'orbital').matches[0].version,1);assert.deepEqual(studio.list(other),[]);
 studio.close();studio=new SkillStudio(root);assert.equal(studio.match(p,'orbital').matches[0].version,1);
 assert.throws(()=>studio.save(p,'bad',{content:'test',triggers:['x'],references:['../outside']}),/relative/);
 writeFileSync(v1.path,'changed');assert.throws(()=>studio.match(p,'orbital'),/integrity/);studio.close();
});
test('V05 trace keeps observed numeric token counts while redacting credentials',()=>{
 assert.deepEqual(redact({observedInputTokens:42,estimatedTokens:20,authorization:'Bearer example1234567890',apiKey:'secret'}),{observedInputTokens:42,estimatedTokens:20,authorization:'[OCULTO]',apiKey:'[OCULTO]'});
});
