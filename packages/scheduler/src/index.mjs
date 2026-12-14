import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';

const idRe=/^[a-z][a-z0-9._:-]{1,80}$/;
const parseDate=s=>{if(typeof s!=='string'||!/(?:Z|[+-]\d\d:\d\d)$/.test(s))throw Error('Offset-aware ISO timestamp required');const d=Date.parse(s);if(!Number.isFinite(d))throw Error('Invalid timestamp');return d;};
const isTimezone=s=>{try{new Intl.DateTimeFormat('en-US',{timeZone:s});return true;}catch{return false;}};
const secrets=/"(?:api_key|password|access_token|refresh_token|secret|authorization)"\s*:/i;
const json=x=>{const v=JSON.stringify(x);if(!v||v.length>8000||secrets.test(v))throw Error('Invalid or sensitive scheduler arguments');return v;};
/** Scheduler runs only while its host calls executeDue. Never activates itself on machine boot. */
export class DurableScheduler{
  constructor(dbPath,{handlers=new Map()}={}){
    if(!isAbsolute(dbPath))throw Error('Absolute data file required');
    mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(dbPath);this.db.exec("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=5000;");
    this.db.exec("CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY,handler TEXT NOT NULL,timezone TEXT NOT NULL,next_at INTEGER NOT NULL,interval_ms INTEGER,max_runs INTEGER NOT NULL,completed_runs INTEGER NOT NULL DEFAULT 0,args TEXT NOT NULL,state TEXT NOT NULL,updated TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS executions(id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL,due_at INTEGER NOT NULL,state TEXT NOT NULL,error TEXT,started TEXT NOT NULL,finished TEXT,UNIQUE(schedule_id,due_at));"+
      "CREATE INDEX IF NOT EXISTS schedule_due ON schedules(state,next_at);");
    this.handlers=new Map(handlers);this.active=new Map();
    // Crash-recovery gate: nothing resumes until human confirms the prior attempt has stopped.
    this.db.exec("UPDATE schedules SET state='interrupted' WHERE state='running';"+
      "UPDATE executions SET state='interrupted',finished=datetime('now') WHERE state='running';");
  }
  add({id,handler,runAt,timezone='UTC',intervalMs=null,maxRuns=1,args={}}){
    if(!idRe.test(id||'')||!idRe.test(handler||'')||!this.handlers.has(handler))throw Error('Handler must be explicitly registered');
    if(!isTimezone(timezone))throw Error('Invalid timezone');
    const due=parseDate(runAt);
    if(intervalMs!==null&&(!Number.isSafeInteger(intervalMs)||intervalMs<1000||intervalMs>31536000000))throw Error('Invalid interval');
    if(!Number.isSafeInteger(maxRuns)||maxRuns<1||maxRuns>10000 || (intervalMs===null&&maxRuns!==1))throw Error('Invalid run limit');
    const encoded=json(args);
    this.db.prepare('INSERT INTO schedules(id,handler,timezone,next_at,interval_ms,max_runs,completed_runs,args,state,updated) VALUES(?,?,?,?,?,?,0,?,?,?)')
      .run(id,handler,timezone,due,intervalMs,maxRuns,encoded,'scheduled',new Date().toISOString());
    return this.get(id);
  }
  get(id){return this.db.prepare('SELECT id,handler,timezone,next_at as nextAt,interval_ms as intervalMs,max_runs as maxRuns,completed_runs as completedRuns,args,state FROM schedules WHERE id=?').get(id)||null;}
  list(){return this.db.prepare('SELECT id,handler,timezone,next_at as nextAt,completed_runs as completedRuns,state FROM schedules ORDER BY next_at').all();}
  runs(id){return this.db.prepare('SELECT id,due_at as dueAt,state,error FROM executions WHERE schedule_id=? ORDER BY started').all(id);}
  claim(now=Date.now()){
    if(!Number.isFinite(now))throw Error('Invalid clock');
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const task=this.db.prepare("SELECT * FROM schedules WHERE state='scheduled' AND next_at<=? ORDER BY next_at LIMIT 1").get(now);
      if(!task){this.db.exec('COMMIT');return null;}
      const runId=randomUUID();
      this.db.prepare('INSERT INTO executions(id,schedule_id,due_at,state,started) VALUES(?,?,?,?,?)')
        .run(runId,task.id,task.next_at,'running',new Date().toISOString());
      this.db.prepare("UPDATE schedules SET state='running',updated=? WHERE id=?").run(new Date().toISOString(),task.id);
      this.db.exec('COMMIT');
      return {id:task.id,handler:task.handler,dueAt:task.next_at,args:JSON.parse(task.args),runId,intervalMs:task.interval_ms,remaining:task.max_runs-task.completed_runs};
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  async executeDue({now=Date.now(),limit=10,signal}={}){
    if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('Invalid limit');
    const result=[];
    for(let i=0;i<limit&&!signal?.aborted;i++){
      const task=this.claim(now);if(!task)break;
      const controller=new AbortController();this.active.set(task.id,controller);
      const forward=()=>controller.abort(signal.reason);signal?.addEventListener('abort',forward,{once:true});
      if(signal?.aborted)controller.abort(signal.reason);
      let status='completed',error=null;
      try{
        const handler=this.handlers.get(task.handler);
        if(!handler)throw Error('Handler unavailable');
        await handler(structuredClone(task.args),{signal:controller.signal,scheduleId:task.id,runId:task.runId,dueAt:task.dueAt});
        if(controller.signal.aborted){status='interrupted';error='abort requested; verify external action before retry';}
      }catch(e){
        status=controller.signal.aborted?'interrupted':'failed';
        error=String(e?.message||'handler failed').slice(0,180).replace(/[^\x20-\x7E]/g,'?');
      }finally{signal?.removeEventListener('abort',forward);this.active.delete(task.id);}
      this.db.exec('BEGIN IMMEDIATE');
      try{
        this.db.prepare('UPDATE executions SET state=?,error=?,finished=? WHERE id=?').run(status,error,new Date().toISOString(),task.runId);
        if(status==='completed'){
          const schedule=this.get(task.id);const count=schedule.completedRuns+1;
          const next=task.intervalMs===null||count>=schedule.maxRuns?task.dueAt:Math.max(now+task.intervalMs,task.dueAt+task.intervalMs);
          this.db.prepare('UPDATE schedules SET state=?,completed_runs=?,next_at=?,updated=? WHERE id=?')
            .run(count>=schedule.maxRuns?'completed':'scheduled',count,next,new Date().toISOString(),task.id);
        }else{
          this.db.prepare('UPDATE schedules SET state=?,updated=? WHERE id=?').run(status,new Date().toISOString(),task.id);
        }
        this.db.exec('COMMIT');
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      result.push({id:task.id,runId:task.runId,status,error});
    }
    return result;
  }
  /** Only own active handler's AbortSignal. This does not kill arbitrary Windows processes. */
  cancel(id){
    const task=this.get(id);if(!task)throw Error('Unknown schedule');
    if(task.state==='running'){this.active.get(id)?.abort();return {id,state:'cancellation_requested'};}
    if(['scheduled','interrupted','failed'].includes(task.state)){
      this.db.prepare("UPDATE schedules SET state='cancelled',updated=? WHERE id=?").run(new Date().toISOString(),id);
      return {id,state:'cancelled'};
    }
    return {id,state:task.state};
  }
  reconcile(id,{verifiedStopped=false,reschedule=false}={}){
    const item=this.get(id);if(!item||!['interrupted','failed'].includes(item.state))throw Error('Not interrupted or failed');
    if(!verifiedStopped)throw Error('Explicit proof previous operation stopped required');
    this.db.prepare('UPDATE schedules SET state=?,next_at=?,updated=? WHERE id=?').run(reschedule?'scheduled':'cancelled',reschedule?Math.max(Date.now(),item.nextAt+1):item.nextAt,new Date().toISOString(),id);
    return this.get(id);
  }
  close(){if(this.active.size)throw Error('Cannot close scheduler while running');this.db.close();}
}
