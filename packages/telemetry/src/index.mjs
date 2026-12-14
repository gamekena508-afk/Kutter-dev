import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname,isAbsolute } from 'node:path';
const idRe=/^[A-Za-z0-9_@.\/:+-]{1,160}$/;
const statuses=new Set(['completed','failed','cancelled','rate_limited','payment_required','blocked']);
const integerOrNull=x=>x===null||(Number.isSafeInteger(x)&&x>=0);
const finiteOrNull=x=>x===null||(typeof x==='number'&&Number.isFinite(x)&&x>=0);
const validId=(v,label)=>{if(typeof v!=='string'||!idRe.test(v))throw Error('Invalid '+label);return v;};

/** Local metrics only; never record prompts, completions, credentials or inferred costs. */
export class LocalTelemetry{
  constructor(file){
    if(!isAbsolute(file))throw Error('Absolute telemetry path required');
    mkdirSync(dirname(file),{recursive:true,mode:0o700});this.db=new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;"+
      "CREATE TABLE IF NOT EXISTS calls(seq INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT NOT NULL,mission_id TEXT,job_id TEXT,provider TEXT NOT NULL,model TEXT NOT NULL,route TEXT NOT NULL,status TEXT NOT NULL,duration_ms INTEGER,ttft_ms INTEGER,input_tokens INTEGER,output_tokens INTEGER,cache_tokens INTEGER,cost_usd REAL,tool_calls INTEGER NOT NULL);"+
      "CREATE INDEX IF NOT EXISTS calls_provider ON calls(provider,model);"+
      "CREATE INDEX IF NOT EXISTS calls_mission ON calls(mission_id);"+
      "CREATE TABLE IF NOT EXISTS quotas(provider TEXT PRIMARY KEY,remaining INTEGER,unit TEXT,source TEXT,verified_at TEXT);");
  }
  record(input){
    if(!input || typeof input!=='object' || Array.isArray(input))throw Error('Invalid metric');
    const keys=new Set(['missionId','jobId','provider','model','route','status','durationMs','ttftMs','inputTokens','outputTokens','cacheTokens','costUsd','toolCalls']);
    if(Object.keys(input).some(k=>!keys.has(k)))throw Error('Unrecognized metric field (possible sensitive payload)');
    const {missionId=null,jobId=null,provider,model,route,status,
       durationMs=null,ttftMs=null,inputTokens=null,outputTokens=null,cacheTokens=null,costUsd=null,toolCalls=0}=input;
    for(const [name,v] of Object.entries({provider,model,route}))validId(v,name);
    for(const [name,v] of Object.entries({missionId,jobId})){if(v!==null)validId(v,name);}
    if(!statuses.has(status))throw Error('Invalid outcome');
    for(const n of [durationMs,ttftMs,inputTokens,outputTokens,cacheTokens,toolCalls])if(!integerOrNull(n))throw Error('Invalid observed metric');
    if(!finiteOrNull(costUsd))throw Error('Invalid cost');
    this.db.prepare('INSERT INTO calls(at,mission_id,job_id,provider,model,route,status,duration_ms,ttft_ms,input_tokens,output_tokens,cache_tokens,cost_usd,tool_calls) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(new Date().toISOString(),missionId,jobId,provider,model,route,status,durationMs,ttftMs,inputTokens,outputTokens,cacheTokens,costUsd,toolCalls);
    return {stored:true,cost:'observed_or_unknown',provider,model,status};
  }
  /** Unknown stays null; never infer quota from HTTP 200. */
  setQuota({provider,remaining=null,unit=null,source=null,verifiedAt=null}){
    validId(provider,'provider');
    if(!integerOrNull(remaining))throw Error('Invalid quota remaining');
    if(remaining!==null&&(typeof unit!=='string'||!['requests','tokens','credits'].includes(unit)||typeof source!=='string'||source.length<2))throw Error('Observed quota needs a source and unit');
    if(verifiedAt!==null&&(typeof verifiedAt!=='string'||!Number.isFinite(Date.parse(verifiedAt))))throw Error('Invalid quota timestamp');
    this.db.prepare('INSERT INTO quotas(provider,remaining,unit,source,verified_at) VALUES(?,?,?,?,?) ON CONFLICT(provider) DO UPDATE SET remaining=excluded.remaining,unit=excluded.unit,source=excluded.source,verified_at=excluded.verified_at')
      .run(provider,remaining,unit,source,verifiedAt);
  }
  quota(provider){return this.db.prepare('SELECT provider,remaining,unit,source,verified_at as verifiedAt FROM quotas WHERE provider=?').get(provider)||{provider,remaining:null,unit:null,source:null,verifiedAt:null};}
  summary({provider=null,model=null,missionId=null}={}){
    const filters=[],params=[];
    if(provider){validId(provider,'provider');filters.push('provider=?');params.push(provider);}
    if(model){validId(model,'model');filters.push('model=?');params.push(model);}
    if(missionId){validId(missionId,'missionId');filters.push('mission_id=?');params.push(missionId);}
    const where=filters.length?' WHERE '+filters.join(' AND '):'';
    const data=this.db.prepare("SELECT count(*) AS count,"+
      "sum(CASE WHEN status IN ('failed','rate_limited','payment_required','blocked') THEN 1 ELSE 0 END) AS failures,"+
      "sum(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completions,"+
      "sum(COALESCE(input_tokens,0)) AS observedInputTokens,"+
      "sum(COALESCE(output_tokens,0)) AS observedOutputTokens,"+
      "sum(cache_tokens) AS observedCacheTokens,count(cache_tokens) AS cacheReports,"+
      "sum(CASE WHEN cache_tokens>0 THEN 1 ELSE 0 END) AS cacheHits,avg(ttft_ms) AS averageTtftMs,"+
      "sum(COALESCE(tool_calls,0)) AS toolCalls,"+
      "sum(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unknownCosts,"+
      "sum(COALESCE(cost_usd,0)) AS observedCostUsd,"+
      "avg(duration_ms) AS averageDurationMs FROM calls"+where).get(...params);
    return {...data,unknownCosts:data.unknownCosts??0,observedCostUsd:data.observedCostUsd??0,
      observedInputTokens:data.observedInputTokens??0,observedOutputTokens:data.observedOutputTokens??0,toolCalls:data.toolCalls??0};
  }
  /** Budget decisions use ONLY observed values; unknown cost is never treated as free. */
  admit({missionId,maxObservedCostUsd=null,maxObservedTokens=null,allowUnknownCost=false}){
    validId(missionId,'missionId');
    if(!finiteOrNull(maxObservedCostUsd)||!integerOrNull(maxObservedTokens))throw Error('Invalid budget');
    const data=this.summary({missionId});
    if(data.unknownCosts>0 && maxObservedCostUsd!==null && !allowUnknownCost)return {allowed:false,reason:'Unknown costs must be reviewed'};
    if(maxObservedCostUsd!==null&&data.observedCostUsd>=maxObservedCostUsd)return {allowed:false,reason:'Observed cost budget reached'};
    if(maxObservedTokens!==null&&data.observedInputTokens+data.observedOutputTokens>=maxObservedTokens)return {allowed:false,reason:'Observed token budget reached'};
    return {allowed:true,reason:'Observed limits not reached; future costs unknown'};
  }
  close(){this.db.close();}
}
