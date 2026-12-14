import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { relative, sep, isAbsolute } from 'node:path';

const owns=(root,child)=>{const rel=relative(root.toLowerCase(),child.toLowerCase());return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel));};

/** Explicit allowlist of executables. Never accept command/args from model text. */
export class ManagedDelegate {
  constructor({id,executable,args=[],allowedRoot,timeoutMs=30000,env={},eventParser}={}) {
    if(!/^[A-Za-z][\w:-]{0,100}$/.test(id||'')||typeof executable!=='string'||!isAbsolute(executable)||!Array.isArray(args) || args.some(x=>typeof x!=='string'))throw new Error('Invalid delegate');
    if(!isAbsolute(allowedRoot||'')||!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>120000)throw new Error('Invalid delegate boundary');
    this.id=id;this.executable=executable;this.args=[...args];this.root=allowedRoot;this.timeoutMs=timeoutMs;this.env={...env};this.eventParser=eventParser;
    this.processes=new Set();
  }
  async health(){try{await realpath(this.executable);return {available:true,id:this.id,cancellable:true};}catch{return {available:false,id:this.id,cancellable:true};}}
  async run({workdir,task,signal}) {
    if(typeof task!=='string'||!task||task.length>8000)throw new Error('Invalid delegated task');
    const root=await realpath(this.root),dir=await realpath(workdir);
    if(!owns(root,dir))throw new Error('Delegate escapes authorized workspace');
    if(signal?.aborted)throw new Error('Operation cancelled');
    return await new Promise((resolve,reject)=>{
      // Explicit configured executable and argv only; no shell, no inherited secret env.
      const child=spawn(this.executable,this.args,{cwd:dir,env:{SYSTEMROOT:process.env.SYSTEMROOT||'',PATH:process.env.PATH||'',TEMP:process.env.TEMP||'',...this.env},shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
      this.processes.add(child);
      let stdout='',stderr='',settled=false;
      const end=(err,result)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);this.processes.delete(child);if(err)reject(err);else resolve(result);};
      const abort=()=>child.kill();
      signal?.addEventListener('abort',abort,{once:true});
      const timer=setTimeout(()=>child.kill(),this.timeoutMs);
      child.stdout.on('data',buf=>{if(stdout.length<100000)stdout+=buf.toString().slice(0,100000-stdout.length);});
      child.stderr.on('data',buf=>{if(stderr.length<10000)stderr+=buf.toString().slice(0,10000-stderr.length);});
      child.once('error',err=>end(err));
      child.once('close',(code,signalName)=>{
        const events=[];
        if(this.eventParser){for(const line of stdout.split(/\r?\n/)){if(!line.trim())continue;try{const e=this.eventParser(line);if(e)events.push(e);}catch{ /* malformed tool events remain non-authoritative */ }}}
        end(null,{ok:code===0&&!signal?.aborted,code,signal:signalName,cancelled:!!signal?.aborted,stdout,stderr,events,executorId:this.id});
      });
      child.stdin.end(task+'\n');
    });
  }
  cancelAll(){for(const child of this.processes)child.kill();}
}

/** Supervisor executes only registered adapters; claimed dependencies require accepted reviews. */
export class MissionSupervisor {
  constructor({ledger,delegates,critic,approved=false,concurrency=2}) {
    if(!ledger||!critic||!(delegates instanceof Map))throw new Error('Invalid supervisor');
    if(!Number.isInteger(concurrency)||concurrency<1||concurrency>8)throw new Error('Invalid concurrency');
    this.ledger=ledger;this.delegates=delegates;this.critic=critic;this.approved=approved;this.concurrency=concurrency;
  }
  async run(missionId,{signal,maxDispatches=100}={}) {
    if(!this.approved)throw new Error('Operator approval required before delegation');
    const active=new Set(),controllers=new Set();
    const abortWake=signal?new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true})):null;
    let count=0; const errors=[];
    const begin=(job)=>{
      const adapter=this.delegates.get(job.adapter);
      if(!adapter){this.ledger.transition(job.id,'failed',{reason:'Adapter not registered'});return;}
      const controller=new AbortController();controllers.add(controller);
      const p=(async()=>{
        try{
          const result=await adapter.run({workdir:job.resource,task:job.task,signal:controller.signal});
          if(controller.signal.aborted){this.ledger.transition(job.id,'cancelled',{reason:'Cancellation delivered'});return;}
          if(!result.ok){this.ledger.transition(job.id,'failed',{reason:'Worker exited '+result.code});errors.push({jobId:job.id,code:result.code});return;}
          this.ledger.transition(job.id,'reviewing',{executor:result.executorId,reason:'Worker returned; independent validation required'});
          const verdict=await this.critic.review({job,workdir:job.resource,executorId:result.executorId});
          this.ledger.transition(job.id,verdict.accepted?'accepted':'rejected',{reason:verdict.blockers.join('; '),result:verdict});
        }catch(e){if(this.ledger.getJob(job.id)?.state==='running')this.ledger.transition(job.id,controller.signal.aborted?'cancelled':'failed',{reason:String(e.message).slice(0,200)});errors.push({jobId:job.id,error:String(e.message).slice(0,200)});}
        finally{controllers.delete(controller);}
      })();
      active.add(p);p.finally(()=>active.delete(p));
    };
    while(!signal?.aborted){
      while(active.size<this.concurrency && count<maxDispatches){
        const job=this.ledger.claim(missionId);
        if(!job)break;
        count+=1;begin(job);
      }
      if(!active.size)break;
      if(signal?.aborted)break;
      await Promise.race(abortWake?[Promise.race(active),abortWake]:[Promise.race(active)]);
    }
    if(signal?.aborted)for(const controller of controllers)controller.abort();
    await Promise.allSettled(active);
    return {dispatched:count,aborted:!!signal?.aborted,errors,jobs:this.ledger.jobs(missionId).map(x=>({id:x.id,state:x.state,attempt:x.attempt}))};
  }
}