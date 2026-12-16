import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {realpath,stat,readdir,readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve,relative,isAbsolute,sep,join,extname,dirname,parse} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer as viteServer} from 'vite';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const app=join(root,'apps','desktop');
const options=process.argv.slice(2),opt=name=>{const i=options.indexOf(name);return i<0?undefined:options[i+1]};
const port=Number(opt('--port')??process.env.KUTTER_WEB_PORT??1421);
if(!Number.isInteger(port)||port<0||port>65535)throw Error('Invalid port');
const dev=!options.includes('--production');
const noOpen=options.includes('--no-open');
const workspace=await realpath(resolve(opt('--workspace')??process.env.KUTTER_WORKSPACE??root));
const extra=options.flatMap((x,i)=>x==='--allow-root'?[options[i+1]]:[]);
const roots=await Promise.all([workspace,...extra].map(p=>realpath(resolve(p))));
const inside=(r,p)=>{const rel=relative(r,p);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))};

const BLOCKED_ROOT_PATTERNS=/(^|[\\/])(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\.[^\\/]*)?|secrets?|credentials?|passwords?)([\\/]|$)/i;
const WINDOWS_SYSTEM_ROOTS=['c:\\windows'];
function blockedRootReason(actualPath){
  if(BLOCKED_ROOT_PATTERNS.test(actualPath)){
    return `Pasta sensível ou de credenciais (${actualPath}) não pode ser autorizada como projeto`;
  }
  const lower=actualPath.toLowerCase();
  if(process.platform==='win32'){
    if(WINDOWS_SYSTEM_ROOTS.some(sys=>lower===sys||lower.startsWith(sys+'\\'))){
      return `Pasta crítica do sistema operacional (${actualPath}) não pode ser autorizada como projeto`;
    }
  }else if(['/etc','/usr','/bin','/sbin','/system','/proc','/sys'].some(sys=>lower===sys||lower.startsWith(sys+'/'))){
    return `Pasta crítica do sistema operacional (${actualPath}) não pode ser autorizada como projeto`;
  }
  return null;
}

async function authorizeRoot(p){
  if(typeof p!=='string')throw Error('Informe um caminho absoluto de pasta válido');
  let trimmed=p.trim();
  if(process.platform==='win32'&&/^[A-Za-z]:$/.test(trimmed))trimmed+='\\';
  if(!isAbsolute(trimmed)||trimmed.length>1000)throw Error('Informe um caminho absoluto de pasta válido');
  const actual=await realpath(trimmed);
  if(!(await stat(actual)).isDirectory())throw Error(`O caminho selecionado não é uma pasta: ${actual}`);
  const reason=blockedRootReason(actual);
  if(reason)throw Error(reason);
  if(!roots.some(r=>inside(r,actual)))roots.push(actual);
  return actual;
}

// Hydrate previously saved project folders from central config so reopened projects work seamlessly
try{
  const dataRoot=process.env.KUTTER_DATA_DIR||(process.platform==='win32'
    ?join(process.env.LOCALAPPDATA||join(homedir(),'AppData','Local'),'KutterDev')
    :join(homedir(),'.local','share','KutterDev'));
  const cfgPath=join(dataRoot,'config.json');
  if(existsSync(cfgPath)){
    const savedCfg=JSON.parse(await readFile(cfgPath,'utf8'));
    for(const proj of Array.isArray(savedCfg?.projects)?savedCfg.projects:[]){
      if(!proj?.archived&&typeof proj?.path==='string'&&isAbsolute(proj.path)){
        try{await authorizeRoot(proj.path);}catch{}
      }
    }
  }
}catch{}

async function pickNativeFolder(initialPath=''){
  if(process.platform!=='win32'){
    return {cancelled:true,unsupported:true,path:null,roots};
  }
  const safeInit=typeof initialPath==='string'&&isAbsolute(initialPath)&&existsSync(initialPath)?initialPath:workspace;
  const psScript=[
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dialog.Description = "Selecionar pasta do projeto — Kutter"',
    '$dialog.UseDescriptionForTitle = $true',
    '$dialog.ShowNewFolderButton = $true',
    '$dialog.AutoUpgradeEnabled = $true',
    'if ($env:KUTTER_PICK_INIT -and (Test-Path -LiteralPath $env:KUTTER_PICK_INIT)) { $dialog.SelectedPath = $env:KUTTER_PICK_INIT }',
    '$res = $dialog.ShowDialog($owner)',
    '$owner.Dispose()',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) { [Console]::Out.Write($dialog.SelectedPath) }'
  ].join('; ');
  const selected=await new Promise((resolvePick,rejectPick)=>{
    const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-STA','-Command',psScript],{
      windowsHide:true,
      env:{...process.env,KUTTER_PICK_INIT:safeInit},
      stdio:['ignore','pipe','pipe']
    });
    let out='',err='';
    const timer=setTimeout(()=>{try{child.kill();}catch{}rejectPick(Error('Tempo limite ao aguardar seleção de pasta'));},180000);
    child.stdout.on('data',d=>{out+=d.toString('utf8');});
    child.stderr.on('data',d=>{err+=d.toString('utf8');});
    child.on('error',e=>{clearTimeout(timer);rejectPick(Error('Não foi possível abrir o seletor de pastas do sistema: '+e.message));});
    child.on('exit',code=>{
      clearTimeout(timer);
      if(code&&code!==0&&!out.trim())return rejectPick(Error((err||'Falha ao abrir seletor de pastas').trim().slice(0,240)));
      resolvePick(out.trim());
    });
  });
  if(!selected)return {cancelled:true,path:null,roots};
  const actual=await authorizeRoot(selected);
  return {cancelled:false,path:actual,roots};
}

function openBrowser(url){
  const launch=process.platform==='win32'
    ?spawn('rundll32.exe',['url.dll,FileProtocolHandler',url],{windowsHide:true,stdio:'ignore',detached:true})
    :spawn('xdg-open',[url],{stdio:'ignore',detached:true});
  launch.unref();
  launch.on('error',()=>console.error('Não foi possível abrir o navegador automaticamente; acesse '+url));
}

async function probeExisting(targetPort){
  if(!Number.isInteger(targetPort)||targetPort<=0)return {status:'none'};
  const targetOrigin='http://127.0.0.1:'+targetPort;
  try{
    const res=await fetch(targetOrigin+'/api/health',{signal:AbortSignal.timeout(1500)});
    const body=await res.json().catch(()=>null);
    if(body&&body.app==='kutter-web'&&body.http==='ready'){
      return {status:'kutter',httpStatus:res.status,body,origin:targetOrigin};
    }
    return {status:'other',httpStatus:res.status,origin:targetOrigin};
  }catch(err){
    const code=err?.cause?.code||err?.code||'';
    if(code==='ECONNREFUSED')return {status:'none'};
    // Distinguish connection failure from timeout or unexpected HTTP owner
    try{
      const raw=await fetch(targetOrigin+'/',{signal:AbortSignal.timeout(1000)});
      return {status:'other',httpStatus:raw.status,origin:targetOrigin};
    }catch{
      return {status:'none'};
    }
  }
}

if(!dev&&!existsSync(join(app,'dist','index.html'))){
  console.error('Build de produção ausente em apps/desktop/dist. Execute "npm run web:build".');
  process.exit(1);
}

if(port>0){
  const existing=await probeExisting(port);
  if(existing.status==='kutter'){
    const b=existing.body;
    if(b.gateway==='ready'){
      const pidText=b.pid??'desconhecido';
      const modeText=b.mode??'desconhecido';
      console.log(`Kutter Web já está ativo em ${existing.origin}/ (PID ${pidText}, modo ${modeText}, gateway pronto). Reutilizando instância existente.`);
      if(noOpen)console.log('KUTTER_WEB_READY '+existing.origin+'/');
      else openBrowser(existing.origin+'/');
      process.exit(0);
    }
    console.error(`Kutter Web responde HTTP em 127.0.0.1:${port}, mas o gateway não está pronto: ${b.error||'indisponível'}.`);
    process.exit(1);
  }
  if(existing.status==='other'){
    console.error(`A porta 127.0.0.1:${port} já está em uso por outro processo (HTTP ${existing.httpStatus}). Nenhum processo foi encerrado.`);
    process.exit(1);
  }
}

async function folder(p){
  if(typeof p!=='string'||!isAbsolute(p)||p.length>1000)throw Error('Absolute folder required');
  const actual=await realpath(p);
  if(!roots.some(r=>inside(r,actual))||!(await stat(actual)).isDirectory())throw Error('Folder outside explicitly authorized roots');
  return actual;
}

const random=()=>randomBytes(32).toString('hex');
const sessions=new Map();
const MAX_SESSIONS=64;
const cookieName='kutter_web_session';
const eq=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const parseCookie=(req,name)=>(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1);
const sessionCookieValue=req=>parseCookie(req,cookieName);
const sessionKey=req=>{const val=sessionCookieValue(req);return val?sessions.get(val):undefined;};
const authenticated=req=>Boolean(sessionKey(req));
function issueSession(res){
  if(sessions.size>=MAX_SESSIONS){
    const oldest=sessions.keys().next().value;
    if(oldest)sessions.delete(oldest);
  }
  const session=random();
  const proof=random();
  sessions.set(session,proof);
  res.setHeader('Set-Cookie',cookieName+'='+session+'; HttpOnly; SameSite=Strict; Path=/');
  return {session,proof};
}

const methods=new Set('status sessions.list sessions.create sessions.messages sessions.favorite sessions.execution sessions.executionState sessions.setExecution sessions.compact models.list chat.start chat.poll chat.active chat.cancel chat.pause chat.resume chat.guide chat.planUpdate chat.reconcile chat.events chat.list chat.send commands.execute goals.get goals.list goals.create goals.edit goals.pause goals.resume goals.clear goals.reconcile goals.run tools.prepare tools.confirm telemetry.summary memory.list memory.search memory.write memory.history memory.revise memory.archive skills.search skills.discover skills.load skills.studioList skills.studioSave skills.studioActivate skills.studioRevision inspector.events inspector.eventsPage inspector.logs inspector.export inspector.context inspector.diff prompts.list prompts.history prompts.save prompts.activate prompts.compare artifacts.files artifacts.preview artifacts.observed artifacts.toolImage artifacts.rollbackPreview artifacts.rollbackConfirm agents.list agents.create agents.start agents.cancel agents.retry agents.profiles.list agents.profiles.upsert agents.profiles.archive learning.list learning.propose learning.verify learning.approve learning.rollback integrations.mcp integrations.browser integrations.schedule integrations.plugin mcp.list config.get config.update config.history config.restore config.export config.listSecrets config.setSecret config.discover providers.test projects.upsert projects.archive attachments.upload editor.read editor.save search.universal context.analyze'.split(' '));

let lastGatewayError=null;
const host=spawn(process.execPath,[join(root,'packages/gateway/src/server.mjs')],{cwd:root,windowsHide:true,env:{...process.env,KUTTER_WORKSPACE:workspace},stdio:['pipe','pipe','pipe']});
host.stderr.on('data',chunk=>{
  const text=String(chunk).trim();
  if(text){
    lastGatewayError=text.slice(0,300);
    process.stderr.write(chunk);
  }
});
let seq=0;const pending=new Map();let dead=false;
createInterface({input:host.stdout}).on('line',line=>{
  try{
    const msg=JSON.parse(line),p=pending.get(msg.id);
    if(p){clearTimeout(p.timer);pending.delete(msg.id);msg.ok?p.resolve(msg.result):p.reject(Error(msg.error));}
  }catch{}
});
host.on('error',err=>{dead=true;lastGatewayError=String(err?.message||err).slice(0,300);});
host.on('exit',code=>{dead=true;if(code&&!lastGatewayError)lastGatewayError='Gateway encerrado com código '+code;for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('Gateway stopped'));}pending.clear();});
host.stdin.on('error',()=>{dead=true;});

function gateway(method,params={},timeoutMs=240000){
  if(dead||pending.size>=32)return Promise.reject(Error('Gateway unavailable or busy'));
  return new Promise((resolvePromise,rejectPromise)=>{
    const id=++seq;
    const timer=setTimeout(()=>{pending.delete(id);rejectPromise(Error('Gateway request timed out; verify execution before retry'))},timeoutMs);
    pending.set(id,{resolve:resolvePromise,reject:rejectPromise,timer});
    host.stdin.write(JSON.stringify({id,method,params})+'\n');
  });
}

async function rpc(method,p){
  if(method==='workspace.roots')return roots;
  if(method==='workspace.folders'){
    const dir=await folder(p.path);
    const entries=await readdir(dir,{withFileTypes:true});
    const directories=[];
    for(const item of entries.filter(x=>x.isDirectory()&&!x.isSymbolicLink()&&!x.name.startsWith('.')).slice(0,250)){
      try{directories.push({name:item.name,path:await folder(join(dir,item.name))})}catch{}
    }
    const parentCandidate=dirname(dir);
    const parent=parentCandidate&&parentCandidate!==dir&&roots.some(r=>inside(r,parentCandidate))?parentCandidate:null;
    return {path:dir,parent,directories};
  }
  if(method==='workspace.validate')return folder(p.path);
  if(method==='workspace.authorizeRoot'){
    const actual=await authorizeRoot(p?.path);
    return {path:actual,roots};
  }
  if(method==='workspace.pickNative'){
    return await pickNativeFolder(p?.initialPath||workspace);
  }
  if(!methods.has(method))throw Error('Unknown or unavailable RPC method');
  if(method==='sessions.create')p={...p,workspace:await folder(p.workspace||workspace)};
  if(method==='sessions.list'){const all=await gateway(method,p);const allowed=[];for(const s of all){try{await folder(s.workspace);allowed.push(s)}catch{}}return allowed;}
  if(p.workspace&&typeof p.workspace==='string'){p={...p,workspace:await folder(p.workspace)};}
  if(p.sessionId){const all=await gateway('sessions.list');const s=all.find(x=>x.id===p.sessionId);if(!s)throw Error('Session unavailable');await folder(s.workspace);}
  if((method.startsWith('tools.')||method.startsWith('integrations.'))&&!p.sessionId)throw Error('Explicit session required');
  return gateway(method,p);
}

function json(res,code,body){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body));}
async function body(req){if(req.headers['content-type']!=='application/json')throw Error('JSON required');let size=0,parts=[];for await(const chunk of req){size+=chunk.length;if(size>6*1024*1024)throw Error('Request too large');parts.push(chunk);}const p=JSON.parse(Buffer.concat(parts).toString('utf8'));if(!p||typeof p!=='object'||Array.isArray(p))throw Error('Object required');return p;}

let origin,vite;
const isCrossSite=req=>req.headers['sec-fetch-site']==='cross-site'||(Boolean(req.headers.origin)&&req.headers.origin!==origin);

const server=createServer(async(req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Cache-Control','no-store');
  if(req.headers.host!==new URL(origin).host){return json(res,403,{error:'Host denied'});}
  const pathname=new URL(req.url,origin).pathname;

  // Public branding only; application assets and RPC remain protected.
  if(pathname==='/kutter-icon.png'&&['GET','HEAD'].includes(req.method)){
    try{const icon=await readFile(join(app,'public','kutter-icon.png'));res.writeHead(200,{'Content-Type':'image/png','Content-Length':icon.length});return res.end(req.method==='HEAD'?undefined:icon);}catch{return json(res,404,{error:'Icon unavailable'});}
  }

  if(pathname==='/api/health'&&['GET','HEAD'].includes(req.method)){
    if(isCrossSite(req))return json(res,403,{error:'Origin or request denied'});
    let gatewayStatus=null,gatewayReady=false;
    if(!dead){
      try{
        gatewayStatus=await gateway('status',{},2500);
        gatewayReady=Boolean(gatewayStatus&&gatewayStatus.name==='Kutter');
      }catch(err){
        lastGatewayError=String(err?.message||err).slice(0,300);
      }
    }
    const payload={
      ok:gatewayReady,
      app:'kutter-web',
      http:'ready',
      gateway:gatewayReady?'ready':'unavailable',
      mode:dev?'dev':'production',
      port:server.address().port,
      pid:process.pid,
      version:gatewayStatus?.version??null,
      ready:gatewayReady,
      ...(gatewayReady?{}:{error:lastGatewayError||'Gateway indisponível'})
    };
    res.writeHead(gatewayReady?200:503,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    return res.end(req.method==='HEAD'?undefined:JSON.stringify(payload));
  }

  if(pathname==='/api/events'&&['GET','HEAD'].includes(req.method)){
    if(req.headers.origin&&req.headers.origin!==origin)return json(res,403,{error:'Origin denied'});
    if(req.headers['sec-fetch-site']==='cross-site')return json(res,403,{error:'Cross-site SSE denied'});
    const parsedUrl=new URL(req.url,origin);
    const proofParam=parsedUrl.searchParams.get('proof')||'';
    const sessionProof=sessionKey(req);
    const presentedProof=String(req.headers['x-kutter-session']||proofParam);
    if(!sessionProof||!eq(presentedProof,sessionProof))return json(res,401,{error:'Sessão técnica local ausente ou expirada'});
    if(req.method==='HEAD'){res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'});return res.end();}

    const sessionId=parsedUrl.searchParams.get('sessionId')||'';
    const runId=parsedUrl.searchParams.get('runId')||'';
    const afterSeq=Math.max(0,Number(parsedUrl.searchParams.get('afterSeq')||req.headers['last-event-id']||0)||0);

    res.writeHead(200,{
      'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-store',
      'Connection':'keep-alive',
      'X-Accel-Buffering':'no'
    });

    let cursor=afterSeq;
    let closed=false;
    let draining=false;
    const sendFrame=(ev)=>{
      if(closed||res.writableEnded||res.destroyed)return;
      if(typeof ev.seq==='number'&&ev.seq<=cursor)return;
      if(typeof ev.seq==='number')cursor=ev.seq;
      res.write(`id: ${ev.seq ?? cursor}\nevent: ${ev.type || 'job'}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    const drainPages=async(maxPages=25)=>{
      if(closed||draining)return;
      draining=true;
      try{
        for(let page=0;page<maxPages&&!closed;page++){
          const batch=await rpc('chat.events',{sessionId,runId:runId||null,afterSeq:cursor,limit:200});
          if(!Array.isArray(batch)||batch.length===0)break;
          const before=cursor;
          for(const item of batch)sendFrame(item);
          if(batch.length<200||cursor===before)break;
        }
      }catch{}
      finally{draining=false;}
    };

    await drainPages(50);

    const pollTimer=setInterval(()=>{
      void drainPages(10);
    },120);
    pollTimer.unref?.();

    const keepAlive=setInterval(()=>{
      if(closed||res.writableEnded||res.destroyed)return;
      res.write(`: ping ${Date.now()}\n\n`);
    },15000);
    keepAlive.unref?.();

    const cleanup=()=>{
      if(closed)return;
      closed=true;
      clearInterval(pollTimer);
      clearInterval(keepAlive);
    };
    req.on('close',cleanup);
    req.on('aborted',cleanup);
    res.on('close',cleanup);
    return;
  }

  if(pathname.startsWith('/api/')){
    if(req.method!=='POST'||req.headers.origin!==origin||req.headers['x-kutter-local']!=='1'||req.headers['sec-fetch-site']==='cross-site')return json(res,403,{error:'Origin or request denied'});
    try{
      if(pathname==='/api/session'){
        await body(req).catch(()=>({}));
        const existingProof=sessionKey(req);
        if(existingProof)return json(res,200,{ok:true,proof:existingProof,reused:true});
        const {proof}=issueSession(res);
        return json(res,200,{ok:true,proof,reused:false});
      }
      if(!authenticated(req)||!eq(req.headers['x-kutter-session'],sessionKey(req)))return json(res,401,{error:'Sessão técnica local ausente ou expirada'});
      if(pathname!=='/api/rpc')return json(res,404,{error:'Unknown endpoint'});
      const p=await body(req);
      if(typeof p.method!=='string'||!p.params||typeof p.params!=='object'||Array.isArray(p.params))throw Error('Invalid RPC');
      const result=await rpc(p.method,p.params);
      return json(res,200,{ok:true,result});
    }catch(e){return json(res,400,{ok:false,error:String(e.message).slice(0,1000)});}
  }

  const isAppEntry=(pathname==='/'||pathname==='/index.html')&&['GET','HEAD'].includes(req.method);
  if(isAppEntry){
    if(req.headers.origin&&req.headers.origin!==origin)return json(res,403,{error:'Origin denied'});
    if(req.headers['sec-fetch-site']==='cross-site'&&req.headers['sec-fetch-mode']!=='navigate')return json(res,403,{error:'Cross-site request denied'});
    if(!authenticated(req))issueSession(res);
  }else if(!authenticated(req)){
    return json(res,401,{error:'Authentication required'});
  }

  if(dev){return vite.middlewares(req,res);}
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  try{
    const dist=join(app,'dist');
    const target=resolve(dist,'.'+(pathname==='/'?'/index.html':decodeURIComponent(pathname)));
    if(!inside(dist,target))return json(res,403,{error:'Path denied'});
    const actual=await realpath(target);
    if(!inside(dist,actual))return json(res,403,{error:'Path denied'});
    const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.png':'image/png','.svg':'image/svg+xml'}[extname(actual)]||'application/octet-stream';
    res.setHeader('Content-Type',mime);
    const bytes=await readFile(actual);
    res.end(req.method==='HEAD'?undefined:bytes);
  }catch{return json(res,404,{error:'Not found'});}
});

await new Promise((ok,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',ok)}).catch(async e=>{
  host.stdin.end();
  if(e?.code==='EADDRINUSE'&&port>0){
    const existing=await probeExisting(port);
    if(existing.status==='kutter'&&existing.body?.gateway==='ready'){
      console.log(`Kutter Web já está ativo em ${existing.origin}/. Reutilizando instância existente.`);
      if(noOpen)console.log('KUTTER_WEB_READY '+existing.origin+'/');
      else openBrowser(existing.origin+'/');
      process.exit(0);
    }
    console.error(`Falha ao iniciar na porta 127.0.0.1:${port}: porta já ocupada.`);
  }else{
    console.error('Falha ao iniciar servidor HTTP local:',String(e?.message||e));
  }
  process.exit(1);
});

origin='http://127.0.0.1:'+server.address().port;

try{
  const initialStatus=await gateway('status',{},8000);
  if(!initialStatus||initialStatus.name!=='Kutter')throw Error('Resposta inesperada do gateway');
}catch(err){
  const reason=lastGatewayError||String(err?.message||err);
  console.error('Servidor HTTP local respondeu, mas o gateway falhou na inicialização:',reason);
  server.closeAllConnections();
  server.close();
  host.stdin.end();
  process.exit(1);
}

if(dev){
  vite=await viteServer({root:app,configFile:join(app,'vite.config.ts'),server:{middlewareMode:true,host:'127.0.0.1',allowedHosts:['127.0.0.1'],hmr:{server},fs:{strict:true,allow:[app,join(root,'node_modules')]},cors:false},appType:'spa'});
  server.prependListener('upgrade',(req,socket)=>{if(req.headers.host!==new URL(origin).host||req.headers.origin!==origin||!authenticated(req))socket.destroy();});
}

const url=origin+'/';
if(noOpen)console.log('KUTTER_WEB_READY '+url);
else{
  console.log('Kutter Web: '+origin+' (local, '+(dev?'HMR':'production')+', gateway pronto)');
  openBrowser(url);
}

let closing=false;
async function stop(){
  if(closing)return;
  closing=true;
  await vite?.close();
  server.closeAllConnections();
  server.close();
  host.stdin.end();
  const timeout=setTimeout(()=>host.kill(),5000);
  timeout.unref();
}
process.on('SIGINT',stop);
process.on('SIGTERM',stop);
process.on('exit',()=>{if(!dead)host.kill();});
