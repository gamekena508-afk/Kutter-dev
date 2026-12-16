import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,realpath,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {chromium} from 'playwright-core';
import {findInstalledBrowser} from '../packages/browser/src/benchmark.mjs';

const real=process.argv.includes('--real-luna');
const flag=process.argv.indexOf('--screenshots');
const out=flag>0?resolve(process.argv[flag+1]):null;
const root=await mkdtemp(join(tmpdir(),'kutter-public-visual-'));
const workspace=join(root,'Projeto-Visual-Demo');
const state=join(root,'estado-de-teste');
await mkdir(workspace);
if(out)await mkdir(out,{recursive:true});
const fixtureModel='fixture/kutter-demo-vision';
const requestedModel=real?'cx/gpt-6-luna':fixtureModel;
const evidence={provider:real?'Luna real pelo roteador local':'respostas de modelo sintéticas',pages:'HTML sintético; Chrome/Edge real em headless'};
const errors=[];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const sha=b=>createHash('sha256').update(b).digest('hex');
const fromData=src=>Buffer.from(src.split(',')[1],'base64');
const json=(res,status,o)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(o));};
const listen=async s=>{s.listen(0,'127.0.0.1');await once(s,'listening');return 'http://127.0.0.1:'+s.address().port;};
const close=async s=>{if(s?.listening){s.closeAllConnections();await new Promise(r=>s.close(r));}};
const demo=createServer((req,res)=>{
  if(req.url!=='/demo')return res.writeHead(404).end();
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
  res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Painel Visual Demo</title><style>body{margin:0;background:#111d2d;color:#f0f6ff;font:24px system-ui}main{padding:45px}header{font-size:19px;color:#a9c9e6;margin-bottom:15px}h1{font-size:48px;margin:0}p{color:#c3d2e4}.areas{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin:34px 0}.card{height:310px;border-radius:18px;display:grid;align-content:center;text-align:center;font-size:33px;font-weight:800}.red{background:#ab283a}.blue{background:#2856d7}.tag{font-size:20px;font-weight:500}.foot{margin-top:20px;font-size:19px}</style><main><header>KUTTER DEV / PROJETO SINTÉTICO</header><h1>Painel Visual Demo</h1><p>Uma página local de demonstração, sem dados reais.</p><div class="areas"><div class="card red">Vermelho <span class="tag">Lado esquerdo</span></div><div class="card blue">Azul <span class="tag">Lado direito</span></div></div><p class="foot">Aba autorizada · Captura e análise</p></main></html>');
});
const demoUrl=(await listen(demo))+'/demo';
const capturePrompt='Capture a aba já aberta e autorizada no Navegador do Inspector. Use screenshot com target browser, sem URL nova. Analise a imagem pelo artifactId real com model vision. Diga quais são as cores da esquerda e da direita.';
const desktopPrompt='Teste apenas a disponibilidade de captura nativa do desktop do Windows, sem usar a captura do navegador. Diga o diagnóstico observado.';
const visual='O painel tem um cartão vermelho à esquerda e um cartão azul à direita.';
let visionHash=null,visionCalls=0;
const call=(id,name,args)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
function reply(res,request,content,tc){
  const model=fixtureModel, finish_reason=tc?'tool_calls':'stop';
  const message={role:'assistant',content:tc?null:content,...(tc?{tool_calls:[tc]}:{})};
  if(!request.stream)return json(res,200,{model,choices:[{message,finish_reason}]});
  const delta=tc?{role:'assistant',tool_calls:[{...tc,index:0}]}:message;
  res.writeHead(200,{'content-type':'text/event-stream'});
  return res.end('data: '+JSON.stringify({model,choices:[{index:0,delta,finish_reason}]})+'\n\ndata: [DONE]\n\n');
}
const fixture=createServer(async(req,res)=>{
  try{
    if(req.url==='/v1/models')return json(res,200,{data:[{id:fixtureModel,owned_by:'fixture',capabilities:{tools:true,vision:true,streaming:true,contextWindow:128000}}]});
    if(req.url!=='/v1/chat/completions')return json(res,404,{error:'unknown synthetic route'});
    let raw='';for await(const chunk of req)raw+=chunk;
    const request=JSON.parse(raw);assert.equal(request.model,fixtureModel);
    const user=request.messages.findLastIndex(m=>m.role==='user'), prompt=request.messages[user].content;
    const tools=request.messages.slice(user+1).filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
    if(Array.isArray(prompt)){
      const src=prompt.find(m=>m.type==='image_url')?.image_url?.url;
      assert.match(src,/^data:image\/png;base64,/);
      visionHash=sha(fromData(src));visionCalls++;return reply(res,request,visual);
    }
    if(prompt===capturePrompt){
      if(!tools.length)return reply(res,request,null,call('demo_selected_capture','screenshot',{target:'browser'}));
      assert.equal(tools[0].status,'completed');
      assert.equal(tools[0].data.url,demoUrl);
      if(tools.length===1)return reply(res,request,null,call('demo_selected_analysis','analyze_image',{artifactId:tools[0].data.artifactId,model:'vision',prompt:'Quais são as duas cores, em ordem da esquerda para direita?'}));
      assert.equal(tools[1].data.analysis,visual);
      return reply(res,request,'Capturei a aba autorizada e confirmei: vermelho à esquerda e azul à direita.');
    }
    if(prompt===desktopPrompt){
      if(!tools.length)return reply(res,request,null,call('demo_desktop_unavailable','screenshot',{target:'desktop'}));
      assert.equal(tools[0].error.code,'desktop_capture_unavailable');
      return reply(res,request,'Captura nativa do desktop não está disponível. Nenhuma imagem do Windows foi capturada.');
    }
    throw Error('Unexpected synthetic prompt');
  }catch(e){errors.push(e.message);return json(res,400,{error:{message:e.message}});}
});
const backend=real?'http://127.0.0.1:20127':await listen(fixture);
const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(path|pathext|systemroot|windir|comspec|temp|tmp|localappdata|appdata|userprofile|home|programfiles(?:\(x86\))?|processor_architecture|programdata|display|xdg_runtime_dir)$/i.test(key)));
const web=spawn(process.execPath,['scripts/web-local.mjs','--production','--no-open','--port','0','--workspace',workspace],{
  windowsHide:true,cwd:resolve('.'),env:{...cleanEnv,KUTTER_DATA_DIR:state,KUTTER_NONI_URL:backend},stdio:['ignore','pipe','pipe']
});
let ui,page,session,opened=false,stderr='',origin;

async function rpc(method,params={},raw=false){
  const result=await page.evaluate(async({method,params})=>{
    let proof=sessionStorage.getItem('kutter-web-proof');
    if(!proof){
      const r=await fetch('/api/session',{method:'POST',headers:{'content-type':'application/json','x-kutter-local':'1'},body:'{}'});
      proof=(await r.json()).proof;
      sessionStorage.setItem('kutter-web-proof',proof);
    }
    const r=await fetch('/api/rpc',{method:'POST',headers:{'content-type':'application/json','x-kutter-local':'1','x-kutter-session':proof},body:JSON.stringify({method,params})});
    return {status:r.status,body:await r.json()};
  },{method,params});
  if(raw)return result;
  if(result.status!==200||!result.body.ok)throw Error(method+': '+result.body.error);
  return result.body.result;
}
async function waitJob(job){
  for(let i=0;i<160;i++){
    const j=await rpc('chat.poll',{sessionId:session.id,id:job.id});
    if(['completed','failed','cancelled','waiting_approval'].includes(j.state))return j;
    await sleep(140);
  }
  await rpc('chat.cancel',{sessionId:session.id,id:job.id}).catch(()=>{});
  throw Error('Demo job timeout');
}
async function cleanScreenshot(name,clip=null){
  if(!out||real)return;
  const base=await realpath(root);
  await page.evaluate(base=>{
    const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    const variants=[base,base.replaceAll('\\','/'),base.replaceAll('\\','\\\\')];
    while(walk.nextNode()){
      const text=walk.currentNode;
      if(!text.parentElement||['SCRIPT','STYLE'].includes(text.parentElement.tagName))continue;
      for(const f of variants)text.nodeValue=text.nodeValue.replaceAll(f,'[pasta de demonstração]');
    }
  },base);
  assert.doesNotMatch(await page.locator('body').innerText(),/[A-Z]:[\\/]+Users[\\/]|(?:sk-|ghp_)[a-z0-9_-]{16,}/i,'Personal path found in screenshot');
  if(clip)await clip.screenshot({path:join(out,name),animations:'disabled'});
  else await page.screenshot({path:join(out,name),animations:'disabled'});
}
const pastTools=async j=>(await rpc('chat.events',{sessionId:session.id,runId:j.id,afterSeq:0,limit:200})).filter(e=>e.type==='tool.result');
try{
  const ready=await new Promise((yay,nay)=>{
    const timer=setTimeout(()=>nay(Error('Public build startup timeout: '+stderr)),18000).unref();
    let stdout='';
    web.stdout.on('data',d=>{
      stdout+=String(d);
      const m=stdout.match(/KUTTER_WEB_READY\s+(http:\/\/\S+)/);
      if(m){clearTimeout(timer);yay(m[1]);}
    });
    web.stderr.on('data',d=>stderr+=String(d));
    web.once('exit',c=>{clearTimeout(timer);nay(Error('Public build exited '+c+': '+stderr));});
  });
  origin=new URL(ready).origin;
  const exe=findInstalledBrowser();assert.ok(exe);
  ui=await chromium.launch({executablePath:exe,headless:true,args:['--disable-gpu','--disable-background-networking']});
  page=await ui.newPage({viewport:{width:1470,height:1030}});
  page.setDefaultTimeout(9000);
  await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  const pageErrors=[];
  page.on('pageerror',e=>pageErrors.push(e.message));
  await page.addInitScript(()=>localStorage.setItem('kutter-v07-wizard-dismissed','1'));
  await page.goto(ready);
  const model=(await rpc('models.list')).find(x=>x.id===requestedModel);
  assert.ok(model?.online&&model?.vision,'Chosen demo model must be online with declared vision');
  session=await rpc('sessions.create',{workspace});
  const policy=await rpc('sessions.setExecution',{sessionId:session.id,mode:'execute',permission:'auto'});
  assert.equal(policy.mode,'execute');assert.equal(policy.permission,'auto');
  await page.evaluate(({id,workspace})=>{
    const key='kutter-v07-ui-state', old=JSON.parse(localStorage.getItem(key)||'{}');
    localStorage.setItem(key,JSON.stringify({...old,selectedSessionId:id,selectedWorkspace:workspace,panel:'conversation',inspectorOpen:false}));
  },{id:session.id,workspace});
  await page.reload();
  const selected=page.locator('.session-item.selected').first();
  try{ await selected.waitFor({timeout:3500}); }catch{
    // The clean page can finish saving its blank initial state just before reload.
    // Before any demo probes exist the only listed session is the requested test session.
    await page.locator('.session-main').first().click();
    await selected.waitFor();
  }
  const inspector=page.getByRole('button',{name:'Abrir Inspector'});
  await inspector.click();
  await page.getByRole('tab',{name:'Navegador',exact:true}).click();
  const url=page.getByLabel('URL local autorizada');
  assert.equal(await url.inputValue(),origin+'/','Public Inspector points outside its own origin');
  const permissionProbe=await rpc('sessions.create',{workspace});
  const unauthorized=await rpc('integrations.browser',{sessionId:permissionProbe.id,action:'open',approved:false,url:demoUrl},true);
  assert.ok(!unauthorized.body.ok||unauthorized.body.result?.status==='denied'||unauthorized.body.result?.error,'Unapproved open unexpectedly permitted');
  await url.fill(demoUrl);
  const open=page.getByRole('button',{name:'Abrir página'});
  assert.equal(await open.isDisabled(),true);
  await page.getByLabel('Autorizar explicitamente a próxima ação').check();
  await open.click();
  const initial=page.getByRole('img',{name:'Captura real'});
  await initial.waitFor();
  opened=true;
  const original=await initial.getAttribute('src');
  assert.match(original,/^data:image\/png;base64,/);
  const openSha=sha(fromData(original));
  await cleanScreenshot('03-navegador-autorizado.png',page.getByRole('complementary',{name:'Kutter Inspector'}));
  await inspector.click();
  let begin;
  if(real){
    const explicitTarget='Capture em target browser somente a URL local autorizada '+demoUrl+'. Passe exatamente esta URL, sem adivinhar portas. Depois analise o resultado com analyze_image, usando somente o artifactId retornado e model vision. Diga as cores da esquerda e da direita.';
    const pf=await rpc('inspector.context',{sessionId:session.id,draft:explicitTarget});
    assert.ok(pf.components.every(c=>c.kind==='policy'||(c.kind==='prompt'&&c.source==='authorial-v0')||c.kind==='skill-index'),'Non-demo context present');
    begin=await rpc('chat.start',{sessionId:session.id,model:model.id,text:explicitTarget,budgets:{maxSteps:4,maxDurationMs:22000,maxToolCalls:3}});
  }else{
    const pick=page.getByLabel('Modelo',{exact:true});
    if(await pick.inputValue()!==model.id){
      const show=page.getByRole('button',{name:'Exibir rotas experimentais'});
      if(model.source!=='audit'&&await show.count())await show.click();
      await page.getByLabel('Provedor',{exact:true}).selectOption(model.providerId);
      await pick.selectOption(model.id);
    }
    const msg=page.getByRole('textbox',{name:'Mensagem para o Kutter'});
    await msg.fill(capturePrompt);
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url()===origin+'/api/rpc'&&r.request().method()==='POST'&&JSON.parse(r.request().postData()||'{}').method==='chat.start'),
      msg.press('Enter')
    ]);
    begin=(await response.json()).result;
  }
  const j=await waitJob(begin);
  const tools=await pastTools(j);
  evidence.capture={model:model.id,steps:j.steps,toolCalls:j.toolCalls,loopStatus:j.loopStatus,stopReason:j.stopReason??null,
    approvals:j.pendingApprovals?.length??0,tools:tools.map(e=>({name:e.payload.name,status:e.payload.status,error:e.payload.errorCode??null}))};
  assert.equal(j.loopStatus,'completed',JSON.stringify(evidence.capture));
  assert.match(j.text,/vermelh[\s\S]*azul/i);
  const cap=tools.find(e=>e.payload.name==='screenshot'), vis=tools.find(e=>e.payload.name==='analyze_image');
  assert.equal(cap?.payload.status,'completed');
  assert.equal(vis?.payload.status,'completed');
  const artifactId=cap.payload.imageMeta?.artifactId;assert.ok(artifactId);
  const source=await rpc('artifacts.toolImage',{sessionId:session.id,artifactId});
  assert.equal(openSha,source.sha256,'Wrong browser target: the authorized tab pixels differ');
  assert.equal(sha(fromData(source.src)),source.sha256);
  assert.equal(vis.payload.imageMeta?.sha256,source.sha256);
  if(!real){assert.equal(visionCalls,1);assert.equal(visionHash,source.sha256);}
  const isolated=await rpc('sessions.create',{workspace});
  assert.equal((await rpc('artifacts.toolImage',{sessionId:isolated.id,artifactId},true)).status,400);
  evidence.capture.verifiedSha256=source.sha256;
  evidence.capture.imageSize=source.width+'x'+source.height;
  evidence.capture.selectedTabMatch=true;
  evidence.capture.requestedTarget=real?'URL de demonstração exata, autorizada e verificada':'aba isolada já aberta, sem URL no tool call';
  evidence.capture.crossSessionBlocked=true;
  evidence.inspectorOriginMatchesPublicOrigin=true;
  evidence.explicitBrowserAuthorization=true;
  if(real)await page.reload();
  const run=page.locator('[data-live-run-id="'+j.id+'"]');
  await run.waitFor();
  await run.getByText(/vermelh.*azul/i).first().waitFor();
  if(!real)await page.getByRole('button',{name:'Enviar mensagem',exact:true}).waitFor();
  await cleanScreenshot('01-interface-v09.png');
  await page.reload();
  await run.waitFor();
  const exp=run.getByRole('button',{name:'Expandir tudo'});
  if(await exp.count())await exp.click();
  const rendered=run.locator('[data-live-image-role="capture"] img').first();
  await rendered.waitFor();
  await rendered.evaluate(async img=>{await img.decode();if(img.naturalWidth<900)throw Error('Screenshot image failed to decode');});
  await run.locator('[data-live-vision-analysis="1"]').getByText(/vermelh.*azul/i).first().waitFor();
  evidence.capture.restoredInUiAfterReload=true;
  const analyzedCard=run.locator('[data-live-tool="analyze_image"]').first();
  await cleanScreenshot('02-captura-e-analise.png',analyzedCard);
  if(!real){
    const d=await waitJob(await rpc('chat.start',{sessionId:session.id,model:model.id,text:desktopPrompt,budgets:{maxSteps:3,maxToolCalls:2}}));
    const ev=await pastTools(d);
    assert.equal(ev.length,1);
    assert.equal(ev[0].payload.errorCode,'desktop_capture_unavailable');
    assert.ok(!ev[0].payload.imageMeta);
    assert.match(d.text,/não está disponível/i);
    evidence.desktop={code:ev[0].payload.errorCode,operatorDenial:false,browserSubstituted:false};
  }
  assert.deepEqual(pageErrors,[]);
  assert.deepEqual(errors,[]);
  evidence.passed=true;
}catch(e){
  evidence.passed=false;evidence.failure=e.message;evidence.fixtureErrors=errors;throw e;
}finally{
  if(opened)await rpc('integrations.browser',{sessionId:session.id,action:'close'}).catch(()=>{});
  await ui?.close();
  if(web.exitCode===null){const closed=Promise.race([once(web,'exit'),sleep(3000)]);web.kill();await closed;}
  await close(demo);await close(fixture);
  if(out)await writeFile(join(out,'resultado-validacao.json'),JSON.stringify(evidence,null,2)+'\n');
  console.log(JSON.stringify(evidence,null,2));
}
