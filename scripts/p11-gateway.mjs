import {mkdtemp, mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';

export async function fixture(extra={}, root=awaitRoot()) {
  root=await root;
  const workspace=join(root,'project'), data=join(root,'data');
  await mkdir(workspace,{recursive:true});
  await mkdir(data,{recursive:true});
  const child=spawn(process.execPath,[resolve('packages/gateway/src/server.mjs')],{windowsHide:true,
    env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|TEMP|TMP|SYSTEMROOT|COMSPEC|WINDIR|PATHEXT|PROGRAMFILES(?:\(X86\))?|LOCALAPPDATA|APPDATA|USERPROFILE)$/i.test(k))),
      KUTTER_NONI_URL:'http://127.0.0.1:1',...extra,KUTTER_DATA_DIR:data,KUTTER_WORKSPACE:workspace}});
  let seq=0;
  const pending=new Map();
  child.stderr.resume();
  createInterface({input:child.stdout}).on('line',line=>{
    const msg=JSON.parse(line); pending.get(msg.id)?.(msg);
  });
  child.once('exit',()=>{for(const cb of pending.values()) cb({ok:false,error:'Gateway exited'})});
  function rpc(method,params={}) {
    return new Promise((res,rej)=>{
      const id=++seq;
      const timer=setTimeout(()=>{pending.delete(id);rej(Error('Timeout '+method))},120000);
      pending.set(id,msg=>{clearTimeout(timer);pending.delete(id);msg.ok?res(msg.result):rej(Error(msg.error))});
      child.stdin.write(JSON.stringify({method,params,id})+'\n');
    });
  }
  async function close(){if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.stdin.end();await exited}}
  return {workspace,root,data,rpc,close,child};
}
function awaitRoot(){return mkdtemp(join(tmpdir(),'kutter-p11-'))}