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
const stages=new Set(['context','skill','permission','tool','model','output','error','memory','agent','criticism','learning','artifact','prompt','mcp','browser','computer','automation','plugin']);
const types=new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.webp','image/webp'],['.gif','image/gif'],['.js','text/javascript'],['.mjs','text/javascript'],['.ts','text/plain'],['.tsx','text/plain'],['.json','application/json'],['.md','text/markdown'],['.txt','text/plain'],['.py','text/plain'],['.lua','text/plain'],['.html','text/html'],['.css','text/css'],['.svg','text/plain'],['.pdf','application/pdf']]);
const blocked=/(^|[/\\])(?:\.git|\.env(?:\.[^/]*)?|node_modules|secrets?|credentials?|passwords?|backups?|\.ssh)(?:[/\\]|$)/i;
const danger=/((?:sk|rk|pk)[-_][A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~-]{12,}|(?:api[_ -]?key|secret|token|password|authorization)\s*[:=]\s*["']?[^,\s"'<>]{6,})/gi;
export function redact(value){
 if(typeof value==='string')return value.replace(danger,'[CREDENCIAL OCULTA]').slice(0,20000);
 if(Array.isArray(value))return value.slice(0,50).map(redact);
 if(value&&typeof value==='object'){
  const obj={};
  for(const [key,item] of Object.entries(value).slice(0,40))obj[key]=typeof item==='number'&&/^(?:estimatedTokens|baselineEstimatedTokens|observedInputTokens|observedOutputTokens|observedCacheTokens|observedCacheWriteTokens|observedUncachedTokens|historyEstimatedTokens|draftEstimatedTokens|prompt_tokens|completion_tokens|total_tokens|input_tokens|output_tokens)$/i.test(key)?item:/(?:secret|token|password|authorization|api.?key|credential)/i.test(key)?'[OCULTO]':redact(item);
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
 if(full!==base&&!full.startsWith(base+sep))throw Error('File escapes workspace');
 let cursor=base;
 for(const part of relative(base,full).split(sep).filter(Boolean)){
  if(part==='..'||part.startsWith('.'))throw Error('Hidden path denied');
  cursor=join(cursor,part);
  if(lstatSync(cursor).isSymbolicLink())throw Error('Symlink denied');
 }
 if(full!==realpathSync(full))throw Error('Real path mismatch');
 return full;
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
 trace({projectId,sessionId,stage,origin='kutter',status='completed',input=null,result=null,durationMs=null,error=null}){
  validId(projectId);validId(sessionId);
  if(!stages.has(stage)||!['completed','pending','failed','denied','unknown'].includes(status))throw Error('Invalid event');
  let detail=JSON.stringify(redact({input,result,error}));
  if(detail.length>32000){
   // Large contexts must not erase the optimization counters. Drop only the bulky preview.
   if(stage==='context'&&result?.optimization){
    const {observablePayload,components,...metadata}=result;
    detail=JSON.stringify(redact({input,result:{...metadata,payloadTruncated:true,componentCount:Array.isArray(components)?components.length:0},error}));
    if(detail.length>32000)detail=JSON.stringify(redact({input,result:{optimization:result.optimization,payloadTruncated:true},error}));
   }else detail=JSON.stringify({truncated:true,stage});
  }
  const event={id:randomUUID(),projectId,sessionId,at:new Date().toISOString(),stage,origin:String(origin).slice(0,80),status,durationMs:Number.isSafeInteger(durationMs)?durationMs:null,detail:JSON.parse(detail)};
  this.db.prepare('INSERT INTO trace_events(id,project_id,session_id,at,stage,origin,status,duration_ms,detail) VALUES(?,?,?,?,?,?,?,?,?)').run(event.id,projectId,sessionId,event.at,stage,event.origin,status,event.durationMs,detail);
  return event;
 }
 events(projectId,sessionId,limit=150){
  validId(projectId);validId(sessionId);
  if(!Number.isInteger(limit)||limit<1||limit>200)throw Error('Invalid event limit');
  return this.db.prepare('SELECT seq,id,at,stage,origin,status,duration_ms AS durationMs,detail FROM trace_events WHERE project_id=? AND session_id=? ORDER BY seq DESC LIMIT ?').all(projectId,sessionId,limit).map(row=>({...row,detail:JSON.parse(row.detail)}));
 }
 files(workspace,folder=''){
  const dir=projectPath(workspace,folder);
  if(!statSync(dir).isDirectory())throw Error('Not a folder');
  return readdirSync(dir,{withFileTypes:true}).filter(d=>!d.isSymbolicLink()&&!d.name.startsWith('.')&&!blocked.test(d.name)).slice(0,120).map(d=>{
   const path=folder?folder.replace(/[\\/]$/,'')+'/'+d.name:d.name;
   return {name:d.name,path,kind:d.isDirectory()?'folder':types.get(extname(d.name).toLowerCase())||'unknown',bytes:d.isFile()?statSync(join(dir,d.name)).size:null};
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
