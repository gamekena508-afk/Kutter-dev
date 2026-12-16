import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const base = await mkdtemp(join(tmpdir(), 'kutter-p11-browser-'));
const workspace = join(base, 'workspace');
await mkdir(workspace);
await mkdir(join(workspace,'.agents','skills','p11-demo','references'),{recursive:true});
await writeFile(join(workspace,'.agents','skills','p11-demo','SKILL.md'),'---\nname: p11-demo\ndescription: Demonstração isolada de Skill\n---\nInstrução segura da fixture.\n');
await writeFile(join(workspace,'.agents','skills','p11-demo','references','guia.md'),'REFERENCIA-P11-OK');
const fake = createServer(async (req,res) => {
  if (req.url === '/v1/models') {res.setHeader('content-type','application/json'); return res.end(JSON.stringify({data:[{id:'fixture/browser-agent',owned_by:'fixture',capabilities:{tools:true,streaming:true,contextWindow:128000}},{id:'fixture/browser-reviewer',owned_by:'fixture',capabilities:{tools:true,streaming:true,contextWindow:128000}}]}));}
  if (req.url !== '/v1/chat/completions') {res.writeHead(404);return res.end();}
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
  const user=body.messages.filter(m=>m.role==='user').at(-1)?.content || '';
  const match=String(user).match(/case-(approve|deny|cancel|mobile)/);const name=match?.[1] || 'unknown';
  const after=body.messages.some(m=>m.role==='tool');
  const delta=after ? {role:'assistant',content:'Finalizado com a decisão recebida.'} : {role:'assistant',tool_calls:[{index:0,id:`call_${name}`,type:'function',function:{name:'write_file',arguments:JSON.stringify({path:`${name}.txt`,content:`APPROVED-${name}`})}}]};
  if(body.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({model:body.model,choices:[{index:0,delta,finish_reason:after?'stop':'tool_calls'}]})+'\n\n');return res.end('data: [DONE]\n\n');}
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({model:body.model,choices:[{index:0,message:delta,finish_reason:after?'stop':'tool_calls'}]}));
});
await new Promise(ok=>fake.listen(0,'127.0.0.1',ok));
const server=spawn(process.execPath,['scripts/web-local.mjs','--no-open','--port','0','--workspace',workspace],{cwd:resolve('.'),windowsHide:true,env:{...process.env,KUTTER_DATA_DIR:join(base,'data'),KUTTER_NONI_URL:`http://127.0.0.1:${fake.address().port}`},stdio:['ignore','pipe','pipe']});
const url=await new Promise((ok,fail)=>{const timer=setTimeout(()=>fail(Error('web timeout')),20000);server.stdout.on('data',d=>{const m=String(d).match(/KUTTER_WEB_READY\s+(http:\/\/\S+)/);if(m){clearTimeout(timer);ok(m[1]);}});server.stderr.on('data',d=>process.stderr.write(d));server.once('exit',c=>fail(Error(`web exit ${c}`)));});
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const errors=[];
async function pageRpc(page,method,params={}){return page.evaluate(async({method,params})=>{let proof=sessionStorage.getItem('kutter-web-proof');if(!proof){const r=await fetch('/api/session',{method:'POST',headers:{'content-type':'application/json','x-kutter-local':'1'},body:'{}'});proof=(await r.json()).proof;sessionStorage.setItem('kutter-web-proof',proof);}const r=await fetch('/api/rpc',{method:'POST',headers:{'content-type':'application/json','x-kutter-local':'1','x-kutter-session':proof},body:JSON.stringify({method,params})});const j=await r.json();if(!j.ok)throw Error(method+': '+j.error);return j.result;},{method,params});}
async function waitJob(page,sessionId,id,states){for(let i=0;i<100;i++){const j=await pageRpc(page,'chat.poll',{sessionId,id});if(states.includes(j.state))return j;await new Promise(r=>setTimeout(r,100));}throw Error('job timeout '+id);}
async function newPage(viewport){const p=await browser.newPage({viewport});p.on('pageerror',e=>errors.push(String(e)));await p.addInitScript(()=>localStorage.setItem('kutter-v07-wizard-dismissed','1'));await p.goto(url,{waitUntil:'domcontentloaded'});await p.waitForSelector('.v07-exec-trigger');return p;}
try {
  const page=await newPage({width:1440,height:900});
  await page.locator('.v07-exec-trigger').click();const menu=page.locator('.v07-exec-popover');
  for(const label of ['Orquestrador','Planejador','Executador','Pedir permissão','Aceitar edições','Full permissão']) assert.equal(await menu.locator('button').filter({has:page.getByText(label,{exact:true})}).count(),1,`opção ${label} ausente`);
  await menu.locator('button').filter({has:page.getByText('Planejador',{exact:true})}).click();
  await menu.locator('button').filter({has:page.getByText('Full permissão',{exact:true})}).click();
  await page.reload({waitUntil:'domcontentloaded'});await page.waitForSelector('.v07-exec-trigger');
  await page.waitForFunction(()=>document.querySelector('.v07-exec-trigger')?.textContent?.includes('Planejador'));
  assert.match(await page.locator('.v07-exec-trigger').innerText(),/Full permissão.*Planejador/);
  await page.keyboard.press('Control+k');await page.waitForSelector('.v07-palette-input');await page.keyboard.press('Escape');
  const matrixSession=await pageRpc(page,'sessions.create',{workspace});
  await page.evaluate(({id,workspace})=>{const key='kutter-v07-ui-state';const s=JSON.parse(localStorage.getItem(key)||'{}');s.selectedSessionId=id;s.selectedWorkspace=workspace;s.panel='conversation';localStorage.setItem(key,JSON.stringify(s));},{id:matrixSession.id,workspace});
  await page.reload({waitUntil:'domcontentloaded'});await page.waitForSelector('.v07-exec-trigger');
  const modes=[['orchestrate','Orquestrador'],['plan','Planejador'],['execute','Executador']];
  const perms=[['ask','Pedir permissão'],['edits','Aceitar edições'],['auto','Full permissão']];
  for(const [mode,modeLabel] of modes){
    for(const [permission,permLabel] of perms){
      if(!(await page.locator('.v07-exec-popover').isVisible()))await page.locator('.v07-exec-trigger').click();
      await page.locator('.v07-exec-popover button').filter({has:page.getByText(modeLabel,{exact:true})}).click();
      await page.locator('.v07-exec-popover button').filter({has:page.getByText(permLabel,{exact:true})}).click();
      let state;for(let i=0;i<60;i++){state=await pageRpc(page,'sessions.executionState',{sessionId:matrixSession.id});if(state.mode===mode&&state.permission===permission)break;await new Promise(r=>setTimeout(r,50));}
      assert.equal(state.mode,mode,`modo ${mode}/${permission}`);assert.equal(state.permission,permission,`permissão ${mode}/${permission}`);
      assert.equal(await page.locator('.v07-exec-trigger').getAttribute('data-effective-permission'),mode==='plan'?'plan':permission);
    }
  }
  console.log('P11 browser 9 (3x3) mode-permission combinations persisted OK');
  await pageRpc(page,'sessions.setExecution',{sessionId:matrixSession.id,mode:'orchestrate',permission:'ask'});
  await page.reload({waitUntil:'domcontentloaded'});await page.waitForSelector('.v07-exec-trigger');
  await page.waitForFunction(()=>document.querySelector('.v07-exec-trigger')?.textContent?.includes('Pedir permissão'));
  if(await page.getByRole('button',{name:'Mais',exact:true}).getAttribute('aria-expanded')!=='true')await page.getByRole('button',{name:'Mais',exact:true}).click();
  const moreNav=page.locator('.v07-more-list');
  await moreNav.getByRole('button',{name:'Skills',exact:true}).click();await page.getByRole('button',{name:'p11-demo',exact:false}).click();
  await page.getByRole('button',{name:'references/guia.md',exact:true}).click();await page.getByText('REFERENCIA-P11-OK',{exact:true}).waitFor();
  assert.equal((await page.locator('.studio-detail').innerText()).includes(workspace),false,'Skill exibiu caminho privado');
  await moreNav.getByRole('button',{name:'Agentes',exact:true}).click();await page.getByRole('button',{name:/Missões multiagente/}).click();
  await page.getByLabel('Modelo executor',{exact:true}).selectOption('fixture/browser-agent');await page.getByLabel('Modelo revisor independente',{exact:true}).selectOption('fixture/browser-reviewer');
  await page.getByLabel('Tarefas',{exact:true}).fill('Investigar arquivo\nExecutar ajuste');
  await page.getByLabel('Papel da tarefa 2').selectOption('executor');await page.getByLabel('Recurso da tarefa 2').fill('src');
  await page.getByLabel('Perfil da tarefa 2').selectOption({index:1});
  await page.getByRole('button',{name:'Criar missão'}).click();await page.getByText('Executor: fixture/browser-agent', {exact:false}).waitFor();
  const missions=await pageRpc(page,'agents.list',{sessionId:matrixSession.id});assert.equal(missions.missions[0].jobs[1].meta.role,'executor');assert.equal(missions.missions[0].jobs[1].meta.resourceRel,'src');assert.ok(missions.missions[0].jobs[1].meta.profileId);
  await moreNav.getByRole('button',{name:'Integrações',exact:true}).click();await page.getByLabel('ID do endpoint').fill('p11-stdio');await page.getByLabel('Transporte MCP').selectOption('stdio');
  await page.getByLabel('Executável MCP').fill(process.execPath);await page.getByLabel('Argumentos do processo MCP').fill(JSON.stringify([resolve('packages/mcp/fixtures/p06-stdio-server.mjs'),'--protocol=2026-07-28']));
  await page.getByLabel('Habilitar Tasks MCP').check();await page.getByText('Autorizar explicitamente a próxima ação indicada').click();await page.getByRole('button',{name:'Registrar endpoint'}).click();
  await page.getByText('p11-stdio · stdio',{exact:false}).waitFor();await page.getByText('Autorizar explicitamente a próxima ação indicada').click();await page.getByRole('button',{name:'Conectar MCP',exact:true}).click();
  await page.getByRole('button',{name:'Listar ferramentas MCP'}).click();await page.getByLabel('Ferramenta MCP').selectOption('slow_task');
  await page.getByLabel('Argumentos JSON').fill('{"delayMs":30,"requireInput":true,"value":"P11"}');
  await page.getByLabel('Aguardar conclusão da Task').uncheck();await page.getByText('Autorizar explicitamente a próxima ação indicada').click();
  await page.getByRole('button',{name:'Executar ferramenta MCP'}).click();await page.waitForFunction(()=>document.querySelector('[aria-label="ID da Task MCP"]')?.value?.startsWith('task_'));
  const taskId=await page.getByLabel('ID da Task MCP').inputValue();assert.ok(taskId);
  await page.getByRole('button',{name:'Consultar Task'}).click();await page.getByText('input_required',{exact:false}).first().waitFor();
  await page.getByLabel('Respostas da Task MCP').fill('{"confirmToken":"p11-ok"}');await page.getByText('Autorizar explicitamente a próxima ação indicada').click();await page.getByRole('button',{name:'Responder Task'}).click();
  await page.getByText('Autorizar explicitamente a próxima ação indicada').click();await page.getByRole('button',{name:'Cancelar Task'}).click();await page.getByText('cancelled',{exact:false}).first().waitFor();
  assert.ok((await pageRpc(page,'integrations.mcp',{sessionId:matrixSession.id,action:'list'})).endpoints.some(x=>x.id==='p11-stdio'&&x.transport==='stdio'));
  console.log('P11 browser Skills, missions, MCP stdio and Tasks controls OK');
  await page.close();
  for(const name of ['approve','deny','cancel','mobile']) {
    const p=await newPage(name==='mobile'?{width:390,height:844}:{width:1440,height:900});
    const session=await pageRpc(p,'sessions.create',{workspace});
    await pageRpc(p,'sessions.setExecution',{sessionId:session.id,mode:'execute',permission:'ask'});
    const started=await pageRpc(p,'chat.start',{sessionId:session.id,model:'fixture/browser-agent',text:`case-${name}`});
    const waiting=await waitJob(p,session.id,started.id,['waiting_approval','failed']);assert.equal(waiting.state,'waiting_approval',JSON.stringify(waiting));
    await p.evaluate(({id,workspace})=>{const key='kutter-v07-ui-state';const s=JSON.parse(localStorage.getItem(key)||'{}');s.selectedSessionId=id;s.selectedWorkspace=workspace;s.panel='conversation';s.inspectorOpen=true;localStorage.setItem(key,JSON.stringify(s));},{id:session.id,workspace});
    await p.reload({waitUntil:'domcontentloaded'});
    const dialog=p.getByRole('dialog',{name:'Confirmar ferramenta'});await dialog.waitFor({timeout:15000});
    await p.reload({waitUntil:'domcontentloaded'});await dialog.waitFor({timeout:15000});
    assert.equal((await pageRpc(p,'chat.active',{sessionId:session.id})).id,started.id);
    if(name==='approve'){await p.screenshot({path:join(base,'desktop-approval.png')});}if(name==='mobile'){await p.screenshot({path:join(base,'mobile-approval.png')});}
    await dialog.getByRole('button',{name:name==='deny'?'Negar':name==='cancel'?'Cancelar execução':'Aprovar',exact:true}).click();
    const done=await waitJob(p,session.id,started.id,['completed','failed','cancelled']);
    if(name==='cancel'){assert.equal(done.state,'cancelled');const stale=await pageRpc(p,'tools.confirm',{sessionId:session.id,id:waiting.pendingApprovals[0].approvalId,approved:true}).catch(e=>({error:String(e)}));assert.notEqual(stale.status,'completed','aprovação cancelada executou');}else assert.equal(done.state,'completed',JSON.stringify(done));
    if(name==='approve'){await p.getByRole('tab',{name:'Execução'}).click();await p.locator('[data-policy-banner="1"]').waitFor();await p.getByRole('button',{name:'Política',exact:true}).click();assert.equal(await p.locator('.inspector-error').count(),0);await p.screenshot({path:join(base,'desktop-inspector.png')});}
    if(name==='approve'||name==='mobile')assert.equal(await readFile(join(workspace,`${name}.txt`),'utf8'),`APPROVED-${name}`);else assert.equal(await stat(join(workspace,`${name}.txt`)).then(()=>true,()=>false),false);
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+2),true,`overflow ${name}`);
    if(name==='mobile'){await p.locator('.v07-exec-trigger').click();await p.getByRole('dialog',{name:'Selecionar modo e permissões'}).getByText('Executador',{exact:true}).scrollIntoViewIfNeeded();assert.ok(await p.getByRole('dialog',{name:'Selecionar modo e permissões'}).getByText('Executador',{exact:true}).isVisible());await p.keyboard.press('Escape');await p.getByRole('button',{name:'Fechar Inspector'}).click();await p.getByRole('button',{name:'Recolher menu'}).click();const composer=p.getByRole('textbox',{name:'Mensagem para o Kutter'});await composer.waitFor();const box=await composer.boundingBox();assert.ok(box && box.width > 200 && box.x >= 0 && box.x+box.width <= 390,JSON.stringify(box));await p.screenshot({path:join(base,'mobile-conversation.png')});}
    await p.close();console.log(`P11 browser ${name} ${done.state} OK`);
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,base,errors}));
} finally {await browser.close();server.kill();fake.closeAllConnections();await new Promise(ok=>fake.close(ok));}
