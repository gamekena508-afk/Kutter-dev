import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { orderJobs } from '../../orchestrator/dist/index.js';

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const states = new Set(['ready','running','reviewing','accepted','rejected','failed','cancelled','interrupted']);
const checkId = (id) => { if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Invalid id'); return id; };
const compact = (value) => { const str=JSON.stringify(value); if(!str || str.length>40000 || /"(?:api[_-]?key|authorization|password|secret|token)"\s*:/i.test(str)) throw new Error('Sensitive/large payload rejected');return str; };
const within = (root,p) => { const rel=relative(root.toLowerCase(),p.toLowerCase());return rel===''||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel)); };
const overlapping = (a,b) => a===b||a.startsWith(b+sep)||b.startsWith(a+sep);
const isReadonlyAdapter = (adapter) => adapter === 'subagent-investigator' || adapter === 'subagent-reviewer' || adapter === 'noni-readonly';

/** Durable mission/job state; never auto-resubmits external operations after crash. */
export class MissionLedger {
  constructor(file,{maxConcurrent=2}={}) {
    if(!isAbsolute(file)) throw new Error('SQLite file must be absolute');
    if(!Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>8) throw new Error('Invalid concurrency');
    mkdirSync(dirname(file),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(file); this.maxConcurrent=maxConcurrent;
    this.db.exec("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=4000");
    this.db.exec("CREATE TABLE IF NOT EXISTS missions(id TEXT PRIMARY KEY,workspace TEXT NOT NULL,created_at TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,mission_id TEXT NOT NULL REFERENCES missions(id),task TEXT NOT NULL,adapter TEXT NOT NULL,resource TEXT NOT NULL,state TEXT NOT NULL,depends TEXT NOT NULL,criteria TEXT NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,result TEXT,executor TEXT,updated_at TEXT NOT NULL);"+
      "CREATE INDEX IF NOT EXISTS jobs_mission ON jobs(mission_id,state);"+
      "CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY AUTOINCREMENT,mission_id TEXT NOT NULL,job_id TEXT,kind TEXT NOT NULL,data TEXT NOT NULL,at TEXT NOT NULL);");
    // On restart, mark in-flight as interrupted. Never re-run without explicit reconciliation.
    const running=this.db.prepare("SELECT id,mission_id FROM jobs WHERE state IN ('running','reviewing')").all();
    for(const j of running){this.db.prepare("UPDATE jobs SET state='interrupted' WHERE id=?").run(j.id);this.emit(j.mission_id,j.id,'interrupted',{reason:'restart requires reconciliation'});}
  }
  emit(missionId,jobId,kind,data={}) {this.db.prepare("INSERT INTO journal(mission_id,job_id,kind,data,at) VALUES(?,?,?,?,?)").run(missionId,jobId,kind,compact(data),new Date().toISOString());}
  create({id=randomUUID(),workspace,jobs}) {
    checkId(id);
    if(typeof workspace!=='string'||!isAbsolute(workspace)) throw new Error('Workspace must be absolute');
    if(!Array.isArray(jobs)||!jobs.length||jobs.length>100) throw new Error('Invalid jobs');
    const normalized=jobs.map(j=>{
      checkId(j.id); checkId(j.adapter);
      if(typeof j.task!=='string'||!j.task.trim()||j.task.length>8000) throw new Error('Invalid task');
      if(!Array.isArray(j.dependsOn)||j.dependsOn.some(x=>!idPattern.test(x))) throw new Error('Invalid dependencies');
      const resource=resolve(workspace,j.resource||'.');
      if(!within(workspace,resource)) throw new Error('Resource escapes workspace');
      return {...j, resource, dependsOn:[...j.dependsOn],criteria:j.criteria||[],missionId:id};
    });
    orderJobs(normalized.map(x=>({...x,state:'ready'})));
    const now=new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO missions VALUES(?,?,?)').run(id,resolve(workspace),now);
      for(const j of normalized) this.db.prepare('INSERT INTO jobs(id,mission_id,task,adapter,resource,state,depends,criteria,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(j.id,id,j.task,j.adapter,j.resource,'ready',compact(j.dependsOn),compact(j.criteria),now);
      this.emit(id,null,'mission_created',{count:jobs.length});
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    return id;
  }
  getJob(id) {checkId(id);const r=this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);return r?this.fromRow(r):null;}
  fromRow(r){return {id:r.id,missionId:r.mission_id,task:r.task,adapter:r.adapter,resource:r.resource,state:r.state,dependsOn:JSON.parse(r.depends),criteria:JSON.parse(r.criteria),attempt:r.attempt,result:r.result?JSON.parse(r.result):null,executor:r.executor};}
  jobs(missionId){checkId(missionId);return this.db.prepare('SELECT * FROM jobs WHERE mission_id=? ORDER BY rowid').all(missionId).map(r=>this.fromRow(r));}
  events(missionId){checkId(missionId);return this.db.prepare('SELECT seq,job_id as jobId,kind,data,at FROM journal WHERE mission_id=? ORDER BY seq').all(missionId).map(r=>({...r,data:JSON.parse(r.data)}));}
  claim(missionId) {
    checkId(missionId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows=this.jobs(missionId);
      const active=this.db.prepare("SELECT resource, adapter FROM jobs WHERE state IN ('running','interrupted')").all();
      if(active.length >= this.maxConcurrent){this.db.exec('COMMIT');return null;}
      for(const j of rows) {
        if(j.state!=='ready') continue;
        if(j.dependsOn.some(dep=>rows.find(x=>x.id===dep)?.state!=='accepted'))continue;
        const jReadonly = isReadonlyAdapter(j.adapter);
        const conflicts = active.some(a => {
          if (!overlapping(j.resource.toLowerCase(), a.resource.toLowerCase())) return false;
          // Concurrent read-only investigators/reviewers may share workspace; any non-readonly job locks exclusively.
          return !(jReadonly && isReadonlyAdapter(a.adapter));
        });
        if(conflicts)continue;
        this.db.prepare("UPDATE jobs SET state='running',attempt=attempt+1,updated_at=? WHERE id=? AND state='ready'").run(new Date().toISOString(),j.id);
        this.emit(missionId,j.id,'started',{adapter:j.adapter,attempt:j.attempt+1});
        this.db.exec('COMMIT');return {...j,state:'running',attempt:j.attempt+1};
      }
      this.db.exec('COMMIT');return null;
    } catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  transition(jobId,to,{reason='',result=null,executor=null}={}) {
    checkId(jobId);if(!states.has(to))throw new Error('Invalid state');
    const j=this.getJob(jobId);if(!j)throw new Error('Unknown job');
    const allowed={
      running:new Set(['reviewing','failed','cancelled','interrupted']),
      reviewing:new Set(['accepted','rejected','failed','cancelled']),
      cancelled:new Set(['ready']),
      rejected:new Set(['ready','failed','cancelled']),
      failed:new Set(['ready','cancelled']),
      interrupted:new Set(['ready','cancelled']),
      ready:new Set(['cancelled'])
    };
    if(!allowed[j.state]?.has(to))throw new Error('Illegal transition '+j.state+'->'+to);
    if(to==='ready' && j.attempt>=3) throw new Error('Rework budget exhausted');
    if(to==='accepted' && (!result || result.accepted!==true || !result.reviewerId || result.reviewerId===j.executor)) throw new Error('Independent acceptance proof required');
    const stored=result===null?null:compact(result);
    this.db.prepare("UPDATE jobs SET state=?,result=COALESCE(?,result),executor=COALESCE(?,executor),updated_at=? WHERE id=?").run(to,stored,executor,new Date().toISOString(),jobId);
    this.emit(j.missionId,jobId,to,{reason,attempt:j.attempt});
  }
  /** Recovery deliberately requires operator-proven termination, never automatic retry. */
  reconcile(jobId,{verifiedStopped=false}={}) {
    const j=this.getJob(jobId);if(!j||j.state!=='interrupted')throw new Error('Not interrupted');
    if(!verifiedStopped)throw new Error('Explicit stop verification required');
    this.transition(jobId,'ready',{reason:'operator confirmed previous worker stopped'});
  }
  close(){this.db.close();}
}