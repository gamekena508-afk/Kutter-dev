import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {mkdirSync,readFileSync,readdirSync,realpathSync,statSync,lstatSync} from 'node:fs';
import {resolve,join,relative,isAbsolute,extname,sep,basename} from 'node:path';

const defaults=[
 {id:'soul',name:'Identidade — SOUL',content:'Você é Kutter. Informe o que realmente foi executado e não invente evidências, acesso ou capacidades.'},
 {id:'orchestration',name:'Orquestração',content:'Separe dependências e coordene etapas; não afirme delegações que não ocorreram.'},
 {id:'criticism',name:'Crítica independente',content:'Diferencie implementação, teste e homologação. Reconheça falhas e exija evidências.'},
 {id:'evolution',name:'Evolution',content:'Reutilize somente Skills aprovadas. Proponha melhorias sem publicar sem autorização.'},
 {id:'personality',name:'Personalidade',content:'Responda em português natural, de modo direto e tecnicamente fundamentado.'}
];
const allowed=new Map(defaults.map(x=>[x.id,x]));
const stages=new Set([
 'run','context','skill','permission','tool','process','model','output','error',
 'memory','agent','criticism','learning','artifact','prompt','mcp','browser','computer','automation','plugin','goal'
]);
export const OBSERVABILITY_EVENT_TYPES = Object.freeze([
 'run.started',
 'run.end',
 'context.assembled',
 'model.request',
 'model.delta',
 'model.completed',
 'tool.request',
 'tool.validated',
 'tool.approval',
 'tool.start',
 'tool.progress',
 'tool.result',
 'tool.error',
 'process.stdout',
 'process.stderr',
 'process.exit',
 'permission.changed',
 'artifact',
 'goal',
 'agent',
 'skill',
 'mcp',
 'error'
]);
const types=new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.webp','image/webp'],['.gif','image/gif'],['.js','text/javascript'],['.mjs','text/javascript'],['.ts','text/plain'],['.tsx','text/plain'],['.json','application/json'],['.md','text/markdown'],['.txt','text/plain'],['.py','text/plain'],['.lua','text/plain'],['.html','text/html'],['.css','text/css'],['.svg','text/plain'],['.pdf','application/pdf']]);
const blocked=/(^|[/\\])(?:\.git|\.env(?:\.[^/]*)?|node_modules|secrets?|credentials?|passwords?|backups?|\.ssh)(?:[/\\]|$)/i;
const danger=/((?:sk|rk|pk)[-_][A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~-]{12,}|(?:api[_ -]?key|secret|token|password|authorization)\s*[:=]\s*["']?[^,\s"'<>]{6,})/gi;
const SAFE_NUMERIC_TOKEN_KEYS = /^(?:inputTokens|outputTokens|cacheTokens|cacheWriteTokens|uncachedTokens|cached_tokens|estimatedTokens|baselineEstimatedTokens|observedInputTokens|observedOutputTokens|observedCacheTokens|observedCacheWriteTokens|observedUncachedTokens|historyEstimatedTokens|draftEstimatedTokens|toolSchemaEstimatedTokens|toolsSchemaEstimatedTokens|toolResultsEstimatedTokens|outputReserveTokens|planningEstimatedTokens|effectiveEstimatedTokens|prompt_tokens|completion_tokens|total_tokens|input_tokens|output_tokens|maxTokens)$/i;
const PRIVATE_REASONING_KEYS = /^(?:reasoning|reasoning_content|reasoningContent|reasoning_details|reasoningDetails|thinking|thinkingContent|thought|thoughts|privateReasoning|chainOfThought|chain_of_thought)$/i;
const SENSITIVE_FIELD_KEYS = /(?:secret|token|password|authorization|api.?key|credential)/i;

export function redact(value){
 if(typeof value==='string')return value.replace(danger,'[CREDENCIAL OCULTA]').slice(0,20000);
 if(Array.isArray(value))return value.slice(0,50).map(redact);
 if(value&&typeof value==='object'){
  const obj={};
  for(const [key,item] of Object.entries(value).slice(0,50)){
   if(PRIVATE_REASONING_KEYS.test(key)){
    obj[key]='[OCULTO: raciocínio privado não exibido]';
    continue;
   }
   if((typeof item==='number'||item===null)&&SAFE_NUMERIC_TOKEN_KEYS.test(key)){
    obj[key]=item;
    continue;
   }
   if(SENSITIVE_FIELD_KEYS.test(key)){
    obj[key]='[OCULTO]';
    continue;
   }
   obj[key]=redact(item);
  }
  return obj;
 }
 return value;
}

export const projectKey=workspace=>'p-'+createHash('sha256').update(resolve(workspace).toLowerCase()).digest('hex').slice(0,32);
export const estimatedTokens=value=>Math.ceil([...String(value||'')].length/4);
function validId(id){if(typeof id!=='string'||!/^[-a-zA-Z0-9_]{1,100}$/.test(id))throw Error('Invalid inspector identifier');return id;}
function projectPath(root,subpath){
 if(typeof subpath!=='string'||subpath.length>500||subpath.includes('\0')||isAbsolute(subpath)||/^[A-Za-z]:/.test(subpath)||subpath.startsWith('\\\\')||blocked.test(subpath))throw Error('File path denied');
 const base=realpathSync(root),full=resolve(base,subpath||'.');
 const basePrefix=base.endsWith(sep)?base:base+sep;
 if(full!==base&&!full.startsWith(basePrefix))throw Error('File escapes workspace');
 let cursor=base;
 for(const part of relative(base,full).split(sep).filter(Boolean)){
  if(part==='..'||part.startsWith('.'))throw Error('Hidden path denied');
  cursor=join(cursor,part);
  if(lstatSync(cursor).isSymbolicLink())throw Error('Symlink denied');
 }
 if(full!==realpathSync(full))throw Error('Real path mismatch');
 return full;
}

function inferEventType(stage, status, input, result) {
 if (stage === 'run') return result?.phase === 'run.end' ? 'run.end' : 'run.started';
 if (stage === 'context') return 'context.assembled';
 if (stage === 'model') return status === 'pending' ? 'model.request' : 'model.completed';
 if (stage === 'tool') return status === 'failed' || status === 'denied' ? 'tool.error' : 'tool.result';
 if (stage === 'permission') return input?.mode && input?.previousMode ? 'permission.changed' : 'tool.approval';
 if (stage === 'process') return result?.phase || 'process.exit';
 return stage;
}

export class KutterInspector {
 constructor(dir){
  mkdirSync(dir,{recursive:true,mode:0o700});
  this.db=new DatabaseSync(join(dir,'inspector.sqlite'));
  this.db.exec([
   'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;',
   'CREATE TABLE IF NOT EXISTS prompt_revisions(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,module_id TEXT NOT NULL,version INTEGER NOT NULL,content TEXT NOT NULL,enabled INTEGER NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(project_id,module_id,version));',
   'CREATE INDEX IF NOT EXISTS prompt_project ON prompt_revisions(project_id,module_id,version);',
   'CREATE TABLE IF NOT EXISTS prompt_active(project_id TEXT NOT NULL,module_id TEXT NOT NULL,revision_id TEXT NOT NULL REFERENCES prompt_revisions(id),PRIMARY KEY(project_id,module_id));',
   'CREATE TABLE IF NOT EXISTS trace_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL,project_id TEXT NOT NULL,session_id TEXT NOT NULL,at TEXT NOT NULL,stage TEXT NOT NULL,origin TEXT NOT NULL,status TEXT NOT NULL,duration_ms INTEGER,detail TEXT NOT NULL);',
   'CREATE INDEX IF NOT EXISTS trace_session ON trace_events(project_id,session_id,seq);'
  ].join(''));
  // Non-destructive V08 P10 schema migration for typed observability fields & orphan-pending resolution
  const migrations=[
   'ALTER TABLE trace_events ADD COLUMN event_type TEXT;',
   'ALTER TABLE trace_events ADD COLUMN run_id TEXT;',
   'ALTER TABLE trace_events ADD COLUMN call_id TEXT;',
   'ALTER TABLE trace_events ADD COLUMN settled_status TEXT;',
   'ALTER TABLE trace_events ADD COLUMN settled_at TEXT;'
  ];
  for(const sql of migrations){try{this.db.exec(sql);}catch{}}
  try{this.db.exec('CREATE INDEX IF NOT EXISTS trace_session_run ON trace_events(project_id,session_id,run_id,seq);');}catch{}
 }
 modules(projectId){
  validId(projectId);
  return defaults.map(m=>{
   const current=this.db.prepare('SELECT r.* FROM prompt_active a JOIN prompt_revisions r ON r.id=a.revision_id WHERE a.project_id=? AND a.module_id=?').get(projectId,m.id);
   const draft=this.db.prepare("SELECT * FROM prompt_revisions WHERE project_id=? AND module_id=? AND state='draft' ORDER BY version DESC LIMIT 1").get(projectId,m.id);
   return {...m,version:current?.version??0,content:current?.content??m.content,enabled:current?Boolean(current.enabled):true,
    draft:draft?{version:draft.version,content:draft.content}:null};
  });
 }
 history(projectId,moduleId){
  validId(projectId);if(!allowed.has(moduleId))throw Error('Invalid module');
  return this.db.prepare('SELECT version,content,enabled,state,created_at AS createdAt FROM prompt_revisions WHERE project_id=? AND module_id=? ORDER BY version DESC LIMIT 50').all(projectId,moduleId);
 }
 saveDraft(projectId,moduleId,content){
  validId(projectId);if(!allowed.has(moduleId)||typeof content!=='string'||!content.trim()||content.length>6000)throw Error('Invalid prompt draft');
  this.db.exec('BEGIN IMMEDIATE');
  try{
   const version=this.db.prepare('SELECT coalesce(max(version),0)+1 n FROM prompt_revisions WHERE project_id=? AND module_id=?').get(projectId,moduleId).n;
   this.db.prepare('INSERT INTO prompt_revisions VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),projectId,moduleId,version,content,1,'draft',new Date().toISOString());
   this.db.exec('COMMIT');return {moduleId,version,state:'draft',active:false};
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 activate(projectId,moduleId,version,enabled=true){
  validId(projectId);
  if(!allowed.has(moduleId)||typeof enabled!=='boolean'||!Number.isSafeInteger(version)||version<0)throw Error('Invalid activation');
  this.db.exec('BEGIN IMMEDIATE');
  try{
   const content=version===0?allowed.get(moduleId).content:this.db.prepare('SELECT content FROM prompt_revisions WHERE project_id=? AND module_id=? AND version=?').get(projectId,moduleId,version)?.content;
   if(typeof content!=='string')throw Error('Unknown revision');
   const next=this.db.prepare('SELECT coalesce(max(version),0)+1 n FROM prompt_revisions WHERE project_id=? AND module_id=?').get(projectId,moduleId).n;
   const id=randomUUID();
   this.db.prepare("UPDATE prompt_revisions SET state='superseded' WHERE project_id=? AND module_id=? AND state='active'").run(projectId,moduleId);
   this.db.prepare("UPDATE prompt_revisions SET state='consumed' WHERE project_id=? AND module_id=? AND version=? AND state='draft'").run(projectId,moduleId,version);
   this.db.prepare('INSERT INTO prompt_revisions VALUES(?,?,?,?,?,?,?,?)').run(id,projectId,moduleId,next,content,Number(enabled),'active',new Date().toISOString());
   this.db.prepare('INSERT INTO prompt_active VALUES(?,?,?) ON CONFLICT(project_id,module_id) DO UPDATE SET revision_id=excluded.revision_id').run(projectId,moduleId,id);
   this.db.exec('COMMIT');return {moduleId,version:next,enabled,active:true};
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 trace({projectId,sessionId,stage,origin='kutter',status='completed',eventType=null,runId=null,callId=null,input=null,result=null,durationMs=null,error=null}){
  validId(projectId);validId(sessionId);
  if(!stages.has(stage)||!['completed','pending','failed','denied','unknown'].includes(status))throw Error('Invalid event');
  const resolvedEventType=typeof eventType==='string'&&eventType.trim()?eventType.trim().slice(0,64):inferEventType(stage,status,input,result);
  const resolvedRunId=typeof runId==='string'&&runId.trim()?runId.trim().slice(0,120):(typeof input?.runId==='string'?input.runId.slice(0,120):typeof result?.runId==='string'?result.runId.slice(0,120):null);
  const resolvedCallId=typeof callId==='string'&&callId.trim()?callId.trim().slice(0,120):(typeof input?.callId==='string'?input.callId.slice(0,120):typeof result?.callId==='string'?result.callId.slice(0,120):null);
  let detail=JSON.stringify(redact({input,result,error}));
  if(detail.length>32000){
   // Large contexts must not erase the optimization counters. Drop only the bulky preview.
   if(stage==='context'&&result?.optimization){
    const {observablePayload,components,...metadata}=result;
    detail=JSON.stringify(redact({input,result:{...metadata,payloadTruncated:true,componentCount:Array.isArray(components)?components.length:0},error}));
    if(detail.length>32000)detail=JSON.stringify(redact({input,result:{optimization:result.optimization,payloadTruncated:true},error}));
   }else{
    detail=JSON.stringify(redact({
     input:{runId:resolvedRunId,callId:resolvedCallId,name:input?.name??null,eventType:resolvedEventType},
     result:{truncated:true,stage,status,artifactRefs:Array.isArray(result?.artifactRefs)?result.artifactRefs.slice(0,10):undefined},
     error:error?String(error).slice(0,1000):null
    }));
   }
  }
  const event={
   id:randomUUID(),
   projectId,
   sessionId,
   at:new Date().toISOString(),
   stage,
   eventType:resolvedEventType,
   runId:resolvedRunId,
   callId:resolvedCallId,
   origin:String(origin).slice(0,80),
   status,
   settledStatus:null,
   settledAt:null,
   durationMs:Number.isSafeInteger(durationMs)?durationMs:null,
   detail:JSON.parse(detail)
  };
  this.db.prepare('INSERT INTO trace_events(id,project_id,session_id,at,stage,origin,status,duration_ms,detail,event_type,run_id,call_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
   .run(event.id,projectId,sessionId,event.at,stage,event.origin,status,event.durationMs,detail,event.eventType,event.runId,event.callId);
  return event;
 }
 /**
  * Marks previously-emitted `pending` events as settled (completed/failed/denied)
  * without deleting rows from the append-only trace log, preventing orphan pending entries.
  */
 settlePending({projectId,sessionId,id=null,runId=null,callId=null,stage=null,status='completed',durationMs=null}){
  validId(projectId);validId(sessionId);
  if(!['completed','failed','denied','unknown'].includes(status))throw Error('Invalid settled status');
  const clauses=['project_id=?','session_id=?',"status='pending'"];
  const args=[projectId,sessionId];
  if(id){clauses.push('id=?');args.push(String(id));}
  if(runId){clauses.push('run_id=?');args.push(String(runId));}
  if(callId){clauses.push('call_id=?');args.push(String(callId));}
  if(stage){clauses.push('stage=?');args.push(String(stage));}
  if(args.length<=2)return 0;
  const now=new Date().toISOString();
  const sql=`UPDATE trace_events SET status=?, settled_status=?, settled_at=?, duration_ms=COALESCE(duration_ms, ?) WHERE ${clauses.join(' AND ')}`;
  const info=this.db.prepare(sql).run(status,status,now,Number.isSafeInteger(durationMs)?durationMs:null,...args);
  return Number(info?.changes||0);
 }
 _mapEventRow(row){
  const detail=JSON.parse(row.detail);
  return {
   seq:row.seq,
   id:row.id,
   at:row.at,
   stage:row.stage,
   eventType:row.event_type||inferEventType(row.stage,row.status,detail?.input,detail?.result),
   runId:row.run_id??detail?.input?.runId??detail?.result?.runId??null,
   callId:row.call_id??detail?.input?.callId??detail?.result?.callId??null,
   origin:row.origin,
   status:row.status,
   settledStatus:row.settled_status??null,
   settledAt:row.settled_at??null,
   durationMs:row.durationMs,
   detail
  };
 }
 _buildEventsWhere(projectId,sessionId,{beforeSeq=null,afterSeq=null,stage=null,status=null,eventType=null,runId=null,query=''}={}){
  validId(projectId);validId(sessionId);
  const clauses=['project_id=?','session_id=?'];
  const params=[projectId,sessionId];
  if(beforeSeq!==null&&beforeSeq!==undefined){
   const n=Number(beforeSeq);
   if(!Number.isSafeInteger(n)||n<1)throw Error('Invalid beforeSeq cursor');
   clauses.push('seq < ?');
   params.push(n);
  }
  if(afterSeq!==null&&afterSeq!==undefined){
   const n=Number(afterSeq);
   if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid afterSeq cursor');
   clauses.push('seq > ?');
   params.push(n);
  }
  if(stage){
   if(!stages.has(String(stage)))throw Error('Invalid event stage filter');
   clauses.push('stage=?');
   params.push(String(stage));
  }
  if(status){
   if(!['completed','pending','failed','denied','unknown'].includes(String(status)))throw Error('Invalid event status filter');
   clauses.push('status=?');
   params.push(String(status));
  }
  if(eventType&&typeof eventType==='string'&&eventType.trim()){
   clauses.push('event_type=?');
   params.push(eventType.trim().slice(0,64));
  }
  if(runId&&typeof runId==='string'&&runId.trim()){
   clauses.push('run_id=?');
   params.push(runId.trim().slice(0,120));
  }
  if(typeof query==='string'&&query.trim()){
   const needle='%'+query.trim().slice(0,200).toLowerCase()+'%';
   clauses.push('(LOWER(detail) LIKE ? OR LOWER(stage) LIKE ? OR LOWER(origin) LIKE ? OR LOWER(COALESCE(event_type, \'\')) LIKE ?)');
   params.push(needle,needle,needle,needle);
  }
  return {where:clauses.join(' AND '),params};
 }
 events(projectId,sessionId,limit=150,options={}){
  validId(projectId);validId(sessionId);
  if(!Number.isInteger(limit)||limit<1||limit>200)throw Error('Invalid event limit');
  const {where,params}=this._buildEventsWhere(projectId,sessionId,options);
  const order=options?.afterSeq!==null&&options?.afterSeq!==undefined?'ASC':'DESC';
  const rows=this.db.prepare(
   `SELECT seq,id,at,stage,origin,status,duration_ms AS durationMs,detail,event_type,run_id,call_id,settled_status,settled_at FROM trace_events WHERE ${where} ORDER BY seq ${order} LIMIT ?`
  ).all(...params,limit);
  return rows.map(row=>this._mapEventRow(row));
 }
 eventsPage(projectId,sessionId,{limit=100,beforeSeq=null,afterSeq=null,stage=null,status=null,eventType=null,runId=null,query=''}={}){
  validId(projectId);validId(sessionId);
  if(!Number.isInteger(limit)||limit<1||limit>200)throw Error('Invalid event limit');
  const {where,params}=this._buildEventsWhere(projectId,sessionId,{beforeSeq,afterSeq,stage,status,eventType,runId,query});
  const order=afterSeq!==null&&afterSeq!==undefined?'ASC':'DESC';
  const rows=this.db.prepare(
   `SELECT seq,id,at,stage,origin,status,duration_ms AS durationMs,detail,event_type,run_id,call_id,settled_status,settled_at FROM trace_events WHERE ${where} ORDER BY seq ${order} LIMIT ?`
  ).all(...params,limit+1);
  const hasMore=rows.length>limit;
  const pageRows=hasMore?rows.slice(0,limit):rows;
  const items=pageRows.map(row=>this._mapEventRow(row));
  const totalRow=this.db.prepare('SELECT count(*) n, max(seq) maxSeq FROM trace_events WHERE project_id=? AND session_id=?').get(projectId,sessionId);
  const nextBeforeSeq=items.length>0?Math.min(...items.map(x=>x.seq)):null;
  const nextAfterSeq=items.length>0?Math.max(...items.map(x=>x.seq)):(afterSeq??0);
  return {
   items,
   limit,
   hasMore,
   nextBeforeSeq,
   nextAfterSeq,
   latestSeq:totalRow?.maxSeq??0,
   total:totalRow?.n??0
  };
 }
 exportSanitized(projectId,sessionId,{format='json',limit=200,beforeSeq=null,stage=null,status=null,eventType=null,runId=null,query=''}={}){
  const safeFormat=format==='txt'?'txt':'json';
  const page=this.eventsPage(projectId,sessionId,{limit,beforeSeq,stage,status,eventType,runId,query});
  const sanitizedItems=page.items.map(ev=>redact(ev));
  if(safeFormat==='txt'){
   const lines=sanitizedItems.map(ev=>{
    const dur=ev.durationMs!=null?` · ${ev.durationMs}ms`:'';
    const err=ev.detail?.error?`\n  ERROR: ${redact(String(ev.detail.error))}`:'';
    return `[${ev.at}] #${ev.seq} ${ev.eventType||ev.stage} (${ev.status}) origin=${ev.origin}${dur}${err}`;
   });
   return {
    format:'txt',
    exportedAt:new Date().toISOString(),
    sessionId,
    count:sanitizedItems.length,
    total:page.total,
    hasMore:page.hasMore,
    nextBeforeSeq:page.nextBeforeSeq,
    content:lines.join('\n')
   };
  }
  const payload={
   exportedAt:new Date().toISOString(),
   sessionId,
   count:sanitizedItems.length,
   total:page.total,
   hasMore:page.hasMore,
   nextBeforeSeq:page.nextBeforeSeq,
   events:sanitizedItems
  };
  return {
   format:'json',
   ...payload,
   content:JSON.stringify(payload,null,2)
  };
 }
 files(workspace,folder=''){
  const dir=projectPath(workspace,folder);
  if(!statSync(dir).isDirectory())throw Error('Not a folder');
  return readdirSync(dir,{withFileTypes:true}).filter(d=>!d.isSymbolicLink()&&!d.name.startsWith('.')&&!blocked.test(d.name)).slice(0,120).map(d=>{
   const path=folder?folder.replace(/[\\/]$/,'')+'/'+d.name:d.name;
   let bytes=null;
   if(d.isFile()){try{bytes=statSync(join(dir,d.name)).size;}catch{bytes=null;}}
   return {name:d.name,path,kind:d.isDirectory()?'folder':types.get(extname(d.name).toLowerCase())||'unknown',bytes};
  });
 }
 preview(workspace,file){
  const path=projectPath(workspace,file),stat=statSync(path);
  if(!stat.isFile())throw Error('Not a file');
  const mime=types.get(extname(path).toLowerCase());if(!mime)throw Error('Unsupported preview type');
  const kind=mime.startsWith('image/')?'image':mime==='application/pdf'?'document':'text';
  if(stat.size>(kind==='image'?4*1024*1024:200*1024))throw Error('File too large');
  const bytes=readFileSync(path);
  return {path:file,name:basename(path),mime,kind,size:stat.size,sha256:createHash('sha256').update(bytes).digest('hex'),
   source:'workspace',observedAt:new Date().toISOString(),
   ...(kind==='image'?{src:'data:'+mime+';base64,'+bytes.toString('base64')}:kind==='text'?{text:redact(bytes.toString('utf8')).slice(0,25000)}:{message:'PDF identificado, visualização de páginas ainda indisponível'})};
 }
 close(){this.db.close();}
}
