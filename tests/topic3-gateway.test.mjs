import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const temp=()=>mkdtempSync(join(tmpdir(),'kutter-topic3-gateway-'));
const serverPath=resolve(import.meta.dirname,'../packages/gateway/src/server.mjs');
async function openServer({data,workspace}){
 const process=spawn(globalThis.process.execPath,[serverPath],{cwd:workspace,shell:false,windowsHide:true,env:{...globalThis.process.env,KUTTER_DATA_DIR:data,KUTTER_WORKSPACE:workspace},stdio:['pipe','pipe','pipe']});
 const pending=new Map();let counter=0,errors='';
 process.stderr.on('data',c=>errors+=c.toString().slice(0,3000));
 const input=createInterface({input:process.stdout,crlfDelay:Infinity});
 input.on('line',line=>{try{const data=JSON.parse(line);const p=pending.get(data.id);if(p){pending.delete(data.id);(data.ok?p.resolve:p.reject)(data.ok?data.result:Error(data.error));}}catch(e){for(const p of pending.values())p.reject(e);pending.clear();}});
 process.on('exit',code=>{for(const p of pending.values())p.reject(Error('Gateway exit '+code+' '+errors));pending.clear();});
 return {
  async rpc(method,params={}) {const id=++counter;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(Error('Gateway RPC timeout'));},9000);pending.set(id,{resolve:x=>{clearTimeout(timer);resolve(x)},reject:e=>{clearTimeout(timer);reject(e)}});process.stdin.write(JSON.stringify({id,method,params})+'\n');});},
  async close(){process.stdin.end();await new Promise(resolve=>{if(process.exitCode!==null)return resolve();process.once('exit',resolve);});}
 };
}
test('M16: gateway stores explicit preferences only by project; new session and restart recover scope',async()=>{
 const root=temp(),data=join(root,'data'),a=join(root,'project-a'),b=join(root,'project-b');
 mkdirSync(data);mkdirSync(a);mkdirSync(b);
 let gateway=await openServer({data,workspace:a});
 const s1=await gateway.rpc('sessions.create',{workspace:a});
 const saved=await gateway.rpc('memory.write',{sessionId:s1.id,key:'pref-style',text:'Respostas curtas e objetivas'});
 assert.equal(saved.key,'pref-style');
 const s2=await gateway.rpc('sessions.create',{workspace:b});
 assert.equal((await gateway.rpc('memory.list',{sessionId:s2.id})).length,0);
 const s3=await gateway.rpc('sessions.create',{workspace:a});
 assert.equal((await gateway.rpc('memory.list',{sessionId:s3.id})).length,1);
 assert.equal((await gateway.rpc('memory.search',{sessionId:s3.id,query:'curtas'}))[0].key,'pref-style');
 assert.equal((await gateway.rpc('telemetry.summary')).count,0);
 await gateway.close();
 gateway=await openServer({data,workspace:a});
 assert.equal((await gateway.rpc('memory.list',{sessionId:s3.id})).length,1);
 await assert.rejects(gateway.rpc('memory.write',{sessionId:s3.id,key:'bad',text:'api_key: 123456'}),/credential|secret/i);
 await gateway.close();
});
