import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {DurableScheduler} from '../../scheduler/src/index.mjs';
import {SchedulerService} from '../../scheduler/src/service.mjs';
import {McpRegistry} from '../../mcp/src/index.mjs';
import {PluginRegistry} from '../../plugins/src/index.mjs';
import {findInstalledBrowser,launchRestrictedBrowser} from '../../browser/src/benchmark.mjs';
import {redact} from '../../inspector/src/index.mjs';
const digest=value=>createHash('sha256').update(value).digest('hex');
const approved=p=>{if(p.approved!==true)throw Error('Explicit operator approval required');};
const manifest={apiVersion:1,id:'runtime-audit',version:'1.0.0',license:'MIT',capabilities:['event:receive'],description:'Counts real runtime events by stage, without storing payloads.'};
export class Integrations {
 constructor(root,{session,preview,event,execution}){
  this.session=session;this.preview=preview;this.event=event;this.execution=execution;this.clients=new Map();this.browsers=new Map();
  this.db=new DatabaseSync(join(root,'integration-v05.sqlite'));this.db.exec("CREATE TABLE IF NOT EXISTS endpoints(session TEXT,id TEXT,url TEXT,PRIMARY KEY(session,id)); CREATE TABLE IF NOT EXISTS audit_counts(stage TEXT PRIMARY KEY,count INTEGER NOT NULL)");
  this.scheduler=new DurableScheduler(join(root,'schedule-v05.sqlite'),{handlers:new Map([['workspace-read',async(args,run)=>{session(args.sessionId);try{const a=preview(args.sessionId,args.path);event(args.sessionId,'automation',{origin:'scheduler',input:{path:args.path,scheduleId:run.scheduleId,runId:run.runId},result:{sha256:a.sha256,size:a.size}});}catch(e){event(args.sessionId,'automation',{origin:'scheduler',status:'failed',input:{path:args.path,scheduleId:run.scheduleId,runId:run.runId},error:String(e.message)});throw e;}}]])});
  this.service=new SchedulerService(this.scheduler);this.service.start();
  this.plugins=new PluginRegistry(join(root,'plugins-v05.sqlite'),{factories:new Map([[manifest.id,async()=>({onEvent:async e=>{this.db.prepare('INSERT INTO audit_counts(stage,count) VALUES(?,1) ON CONFLICT(stage) DO UPDATE SET count=count+1').run(e.type);return true;},dispose:async()=>{}})]])});
  for(const item of this.plugins.list())if(item.state==='enabled')this.plugins.update(item.id,'disabled','Restart requires explicit activation');
 }
 observe(stage){void this.plugins.emit({type:stage}).catch(()=>{});}
 async run(stage,p,fn){this.session(p.sessionId);const start=Date.now();try{const result=await fn();this.event(p.sessionId,stage,{origin:'integration-v05',input:{action:p.action||null,id:p.id||null},result:redact(result?.src?{...result,src:undefined}:result),durationMs:Date.now()-start});return result;}catch(e){this.event(p.sessionId,stage,{origin:'integration-v05',status:'failed',error:String(e.message)});throw e;}}
 mutate(p){approved(p);const e=this.execution(p.sessionId);if(e.permission==='readonly'||['plan','review','research'].includes(e.mode))throw Error('Execution policy forbids external action');}
 async mcp(p){return this.run('mcp',p,async()=>{
  const {sessionId,id,action}=p,key=sessionId+':'+id;
  const rows=()=>this.db.prepare('SELECT id,url FROM endpoints WHERE session=? ORDER BY id').all(sessionId);
  if(action==='list')return {endpoints:await Promise.all(rows().map(async r=>({...r,status:this.clients.has(sessionId+':'+r.id)?(await this.clients.get(sessionId+':'+r.id).registry.health(r.id)).status:'stopped'})))};
  if(action==='register'){approved(p);new McpRegistry({endpoints:[{id,transport:'http',url:p.url}],authorize:()=>false});this.db.prepare('INSERT INTO endpoints VALUES(?,?,?)').run(sessionId,id,p.url);return {id,status:'registered'};}
  const descriptor=rows().find(r=>r.id===id);if(!descriptor)throw Error('Endpoint unavailable in this session');
  if(action==='start'){approved(p);if(this.clients.has(key))return this.clients.get(key).registry.health(id);const client={grant:null};client.registry=new McpRegistry({endpoints:[{...descriptor,transport:'http'}],authorize:req=>req.operation!=='tools/call'||client.grant===req.toolName});await client.registry.start(id);this.clients.set(key,client);return {id,status:'running'};}
  const client=this.clients.get(key);if(!client)throw Error('Connect first');
  if(action==='stop'){await client.registry.stop(id);this.clients.delete(key);return {id,status:'stopped'};}
  if(action==='tools')return client.registry.listTools(id);
  if(action==='call'){this.mutate(p);if(!p.args||typeof p.args!=='object'||Array.isArray(p.args)||JSON.stringify(p.args).length>8000)throw Error('Invalid tool arguments');const tools=await client.registry.listTools(id);if(!tools.some(t=>t.name===p.name))throw Error('Tool not listed');client.grant=p.name;try{return await client.registry.callTool(id,p.name,p.args);}finally{client.grant=null;}}
  throw Error('Unknown MCP action');
 });}
 async browser(p){return this.run(p.action==='point'?'computer':'browser',p,async()=>{
  const id=p.sessionId;let b=this.browsers.get(id);
  if(p.action==='close'){if(b)await b.browser.close();this.browsers.delete(id);return {state:'closed'};}
  if(p.action==='open'){approved(p);if(b)throw Error('Close current isolated browser first');const url=new URL(p.url);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password)throw Error('Only explicit local HTTP origin is supported');const path=findInstalledBrowser();if(!path)throw Error('Installed browser unavailable');const {chromium}=await import('playwright-core');b=await launchRestrictedBrowser(chromium,path,url.origin);b.origin=url.origin;try{b.page=await b.context.newPage();await b.page.goto(url.href,{timeout:10000});this.browsers.set(id,b);}catch(e){await b.browser.close();throw e;}}
  if(!b)throw Error('No isolated browser open');
  if(p.action==='click'){this.mutate(p);if(typeof p.selector!=='string'||p.selector.length>200)throw Error('Invalid selector');await b.page.locator(p.selector).click({timeout:5000});}
  if(p.action==='point'){this.mutate(p);if(!Number.isFinite(p.x)||!Number.isFinite(p.y)||p.x<0||p.x>=1000||p.y<0||p.y>=760)throw Error('Point outside viewport');await b.page.mouse.click(p.x,p.y);}
  if(!['open','click','point','inspect'].includes(p.action))throw Error('Unknown browser action');
  const screenshot=await b.page.screenshot({type:'png',timeout:10000});return {state:'open',url:b.page.url(),title:await b.page.title(),text:(await b.page.locator('body').innerText({timeout:5000})).slice(0,12000),sha256:digest(screenshot),src:'data:image/png;base64,'+screenshot.toString('base64'),blockedRequests:b.blockedRequests.length,viewport:{width:1000,height:760}};
 });}
 async schedule(p){return this.run('automation',p,async()=>{
  const scope=item=>{if(!item||JSON.parse(item.args).sessionId!==p.sessionId)throw Error('Schedule unavailable in this session');return item;};
  if(p.action==='list')return {running:Boolean(this.service.timer),items:this.scheduler.list().map(x=>this.scheduler.get(x.id)).filter(x=>JSON.parse(x.args).sessionId===p.sessionId).map(x=>({...x,args:JSON.parse(x.args),runs:this.scheduler.runs(x.id)}))};
  if(p.action==='add'){approved(p);this.preview(p.sessionId,p.path);return this.scheduler.add({id:'schedule-'+randomUUID(),handler:'workspace-read',runAt:p.runAt,timezone:p.timezone||'UTC',intervalMs:p.intervalMs??null,maxRuns:p.maxRuns??1,args:{sessionId:p.sessionId,path:p.path}});}
  scope(this.scheduler.get(p.id));if(p.action==='cancel')return this.scheduler.cancel(p.id);
  if(p.action==='rearm'){approved(p);return this.scheduler.reconcile(p.id,{verifiedStopped:true,reschedule:true});}throw Error('Unknown schedule action');
 });}
 async plugin(p){return this.run('plugin',p,async()=>{if(p.action==='list')return {manifest,items:this.plugins.list(),counts:this.db.prepare('SELECT stage,count FROM audit_counts ORDER BY stage').all(),audit:this.plugins.audit()};
  approved(p);if(p.action==='install')return this.plugins.install(manifest,{operatorApproved:true});if(p.action==='enable')return this.plugins.enable(manifest.id,{operatorApproved:true,grants:manifest.capabilities});if(p.action==='disable')return this.plugins.disable(manifest.id);throw Error('Unknown plugin action');
 });}
 async close(){this.service.stop();while(this.service.running)await new Promise(r=>setTimeout(r,25));this.scheduler.close();for(const [key,c] of this.clients){await c.registry.stop(key.split(':').at(-1));}for(const b of this.browsers.values())await b.browser.close();await this.plugins.close();this.db.close();}
}
