import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {realpath,stat,readdir,readFile} from 'node:fs/promises';
import {resolve,relative,isAbsolute,sep,join,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer as viteServer} from 'vite';
const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const app=join(root,'apps','desktop');
const options=process.argv.slice(2),opt=name=>{const i=options.indexOf(name);return i<0?undefined:options[i+1]};
const port=Number(opt('--port')??process.env.KUTTER_WEB_PORT??1421);
if(!Number.isInteger(port)||port<0||port>65535)throw Error('Invalid port');
const workspace=await realpath(resolve(opt('--workspace')??process.env.KUTTER_WORKSPACE??root));
const extra=options.flatMap((x,i)=>x==='--allow-root'?[options[i+1]]:[]);
const roots=await Promise.all([workspace,...extra].map(p=>realpath(resolve(p))));
const inside=(r,p)=>{const rel=relative(r,p);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))};
async function folder(p){if(typeof p!=='string'||!isAbsolute(p)||p.length>1000)throw Error('Absolute folder required');const actual=await realpath(p);if(!roots.some(r=>inside(r,actual))||!(await stat(actual)).isDirectory())throw Error('Folder outside explicitly authorized roots');return actual;}
const random=()=>randomBytes(32).toString('hex');
let bootstrap=random();const sessions=new Map();const cookieName='kutter_dev_web_session';
const eq=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const sessionKey=req=>{const value=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1);return sessions.get(value)};
const authenticated=req=>Boolean(sessionKey(req));
const nonce=()=>randomBytes(16).toString('base64');
const methods=new Set('status sessions.list sessions.create sessions.messages sessions.favorite sessions.execution sessions.setExecution models.list chat.start chat.poll chat.active chat.cancel chat.send tools.prepare tools.confirm telemetry.summary memory.list memory.search memory.write memory.history memory.revise memory.archive skills.search skills.studioList skills.studioSave skills.studioActivate skills.studioRevision inspector.events inspector.context inspector.diff prompts.list prompts.history prompts.save prompts.activate prompts.compare artifacts.files artifacts.preview artifacts.observed artifacts.rollbackPreview artifacts.rollbackConfirm agents.list agents.create agents.start agents.cancel agents.retry agents.profiles.list agents.profiles.upsert agents.profiles.archive learning.list learning.propose learning.verify learning.approve learning.rollback integrations.mcp integrations.browser integrations.schedule integrations.plugin mcp.list config.get config.update config.history config.restore config.export config.listSecrets config.setSecret config.discover providers.test projects.upsert projects.archive attachments.upload editor.read editor.save search.universal context.analyze'.split(' '));
const host=spawn(process.execPath,[join(root,'packages/gateway/src/server.mjs')],{cwd:root,windowsHide:true,env:{...process.env,KUTTER_WORKSPACE:workspace},stdio:['pipe','pipe','inherit']});
let seq=0;const pending=new Map();let dead=false;
createInterface({input:host.stdout}).on('line',line=>{try{const msg=JSON.parse(line),p=pending.get(msg.id);if(p){clearTimeout(p.timer);pending.delete(msg.id);msg.ok?p.resolve(msg.result):p.reject(Error(msg.error));}}catch{}});
host.on('error',()=>{dead=true;});host.on('exit',()=>{dead=true;for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('Gateway stopped'));}pending.clear();});
host.stdin.on('error',()=>{dead=true;});
function gateway(method,params={}){if(dead||pending.size>=32)throw Error('Gateway unavailable or busy');return new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(Error('Gateway request timed out; verify execution before retry'))},240000);pending.set(id,{resolve,reject,timer});host.stdin.write(JSON.stringify({id,method,params})+'\n');});}
async function rpc(method,p){
 if(method==='workspace.roots')return roots;
 if(method==='workspace.folders'){const dir=await folder(p.path);const entries=await readdir(dir,{withFileTypes:true});const directories=[];for(const item of entries.filter(x=>x.isDirectory()&&!x.isSymbolicLink()&&!x.name.startsWith('.')).slice(0,250)){try{directories.push({name:item.name,path:await folder(join(dir,item.name))})}catch{}}return {path:dir,directories};}
 if(method==='workspace.validate')return folder(p.path);
 if(!methods.has(method))throw Error('Unknown or unavailable RPC method');
 if(method==='sessions.create')p={...p,workspace:await folder(p.workspace||workspace)};
 if(method==='sessions.list'){const all=await gateway(method,p);const allowed=[];for(const s of all){try{await folder(s.workspace);allowed.push(s)}catch{}}return allowed;}
 if(p.workspace&&typeof p.workspace==='string'){p={...p,workspace:await folder(p.workspace)};}
 if(p.sessionId){const all=await gateway('sessions.list');const s=all.find(s=>s.id===p.sessionId);if(!s)throw Error('Session unavailable');await folder(s.workspace);}
 if((method.startsWith('tools.')||method.startsWith('integrations.'))&&!p.sessionId)throw Error('Explicit session required');
 return gateway(method,p);
}
function json(res,code,body){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body));}
async function body(req){if(req.headers['content-type']!=='application/json')throw Error('JSON required');let size=0,parts=[];for await(const chunk of req){size+=chunk.length;if(size>6*1024*1024)throw Error('Request too large');parts.push(chunk);}const p=JSON.parse(Buffer.concat(parts).toString('utf8'));if(!p||typeof p!=='object'||Array.isArray(p))throw Error('Object required');return p;}
let origin,vite;const dev=!options.includes('--production');
const server=createServer(async(req,res)=>{
 res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Cache-Control','no-store');
 if(req.headers.host!==new URL(origin).host){return json(res,403,{error:'Host denied'});}
 const pathname=new URL(req.url,origin).pathname;
 if(pathname.startsWith('/api/')){
  if(req.method!=='POST'||req.headers.origin!==origin||req.headers['x-kutter-local']!=='1')return json(res,403,{error:'Origin or request denied'});
  try{
   if(pathname==='/api/login'){const p=await body(req);if(!bootstrap||!eq(p.token,bootstrap))return json(res,401,{error:'Invalid launch token'});bootstrap=null;const session=random();const proof=random();sessions.set(session,proof);res.setHeader('Set-Cookie',cookieName+'='+session+'; HttpOnly; SameSite=Strict; Path=/');return json(res,200,{ok:true,proof});}
   if(!authenticated(req)||!eq(req.headers['x-kutter-session'],sessionKey(req)))return json(res,401,{error:'Launch Kutter using the local shortcut'});
   if(pathname!=='/api/rpc')return json(res,404,{error:'Unknown endpoint'});
   const p=await body(req);if(typeof p.method!=='string'||!p.params||typeof p.params!=='object'||Array.isArray(p.params))throw Error('Invalid RPC');
   const result=await rpc(p.method,p.params);return json(res,200,{ok:true,result});
  }catch(e){return json(res,400,{ok:false,error:String(e.message).slice(0,1000)});}
 }
 if(!authenticated(req)){
  if(pathname!=='/'||req.method!=='GET')return json(res,401,{error:'Authentication required'});
  const n=nonce();res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'nonce-"+n+"'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('Content-Type','text/html; charset=utf-8');return res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Kutter Local</title><body style="background:#191919;color:#e5e5e5;font:14px Segoe UI;padding:24px"><p id="status">Abra o Kutter pelo atalho local para autenticar.</p><script nonce="'+n+'">const token=location.hash.slice(1);history.replaceState(null,"","/");if(token)fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json","X-Kutter-Local":"1"},body:JSON.stringify({token})}).then(r=>{if(r.ok)r.json().then(v=>{sessionStorage.setItem("kutter-web-proof",v.proof);location.reload()});else document.getElementById("status").textContent="Token inválido. Reinicie o Kutter pelo atalho.";});</script></body></html>');
 }
 if(dev){return vite.middlewares(req,res);}
 res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
 try{
  const dist=join(app,'dist');const target=resolve(dist,'.'+(pathname==='/'?'/index.html':decodeURIComponent(pathname)));if(!inside(dist,target))return json(res,403,{error:'Path denied'});const actual=await realpath(target);if(!inside(dist,actual))return json(res,403,{error:'Path denied'});
  const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.png':'image/png','.svg':'image/svg+xml'}[extname(actual)]||'application/octet-stream';res.setHeader('Content-Type',mime);res.end(await readFile(actual));
 }catch{return json(res,404,{error:'Not found'});}
});
await new Promise((ok,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',ok)}).catch(e=>{host.stdin.end();throw e;});
origin='http://127.0.0.1:'+server.address().port;
if(dev){vite=await viteServer({root:app,configFile:join(app,'vite.config.ts'),server:{middlewareMode:true,host:'127.0.0.1',allowedHosts:['127.0.0.1'],hmr:{server},fs:{strict:true,allow:[app,join(root,'node_modules')]},cors:false},appType:'spa'});server.prependListener('upgrade',(req,socket)=>{if(req.headers.host!==new URL(origin).host||req.headers.origin!==origin||!authenticated(req))socket.destroy();});}
const url=origin+'/#'+bootstrap;
if(options.includes('--no-open'))console.log('KUTTER_WEB_READY '+url);else{console.log('Kutter Web: '+origin+' (local, '+(dev?'HMR':'production')+')');const launch=process.platform==='win32'?spawn('rundll32.exe',['url.dll,FileProtocolHandler',url],{windowsHide:true,stdio:'ignore'}):spawn('xdg-open',[url],{stdio:'ignore'});launch.on('error',()=>console.error('Could not open browser; restart with --no-open for launch URL'));}
let closing=false;async function stop(){if(closing)return;closing=true;await vite?.close();server.closeAllConnections();server.close();host.stdin.end();const timeout=setTimeout(()=>host.kill(),5000);timeout.unref();}
process.on('SIGINT',stop);process.on('SIGTERM',stop);process.on('exit',()=>{if(!dead)host.kill();});
