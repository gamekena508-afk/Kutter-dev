import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as native from '../packages/gateway/src/native-tools.mjs';
import { AgentLoop } from '../packages/gateway/src/agent-loop.mjs';
import { ToolPolicy } from '../packages/gateway/src/engine.mjs';
import { ToolExecutor } from '../packages/gateway/src/tool-executor.mjs';
import { createDefaultToolRegistry } from '../packages/gateway/src/tool-registry.mjs';
import { MODE_PROFILES } from '../packages/gateway/src/execution-policy.mjs';

const execution = {mode:'plan',permission:'ask'};
const model = 'fixture/vision';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pQAAAABJRU5ErkJggg==','base64');

test('unreachable local capture reports a stable non-policy code without internal request details', () => {
  const result = native.classifyBrowserCaptureError(new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:3000/private-marker'), 'navigation', '127.0.0.1:3000');
  assert.equal(result.code, 'capture_target_unreachable');
  assert.match(result.message, /127\.0\.0\.1:3000/);
  assert.doesNotMatch(result.message, /private-marker|page\.goto|negad/i);
});

test('ambiguous image reference is not silently resolved; model gets safe hints and a single valid ref can recover', async () => {
  const workspace=await mkdtemp(join(tmpdir(),'kutter-ambiguous-input-'));
  await writeFile(join(workspace,'local.png'),image);
  let calls=0;
  const runtimeCtx = { getActiveModel:()=>model, sessionId:'fixture', gateway:{
    async models(){return [{id:model,online:true,vision:true}];},
    async completeTurn(){calls++;return {text:'confirmed',model};}
  }};
  const policy = new ToolPolicy(workspace,runtimeCtx);
  const ex = new ToolExecutor({registry:createDefaultToolRegistry(policy,{runtimeCtx}),toolPolicy:policy});
  const call = args => ex.executeCall({name:'analyze_image',args,execution});
  const ambiguous = await call({path:'local.png',artifactId:'unknown-marker'});
  assert.equal(ambiguous.error.code,'image_reference_conflict');
  assert.doesNotMatch(ambiguous.error.message,/unknown-marker/);
  const unknown = await call({artifactId:'unknown-marker'});
  assert.equal(unknown.error.code,'image_artifact_unavailable');
  assert.doesNotMatch(unknown.error.message,/unknown-marker/);
  assert.equal(calls,0);
  const fixed = await call({path:'local.png',model:'vision'});
  assert.equal(fixed.status,'completed');
  assert.equal(calls,1);

  // Placeholder paths (".", "-", "x") paired with a real session artifactId must resolve cleanly without false conflict
  const artifactStore = new Map([[
    'shot_deadbeef1234_abc123',
    { artifactId: 'shot_deadbeef1234_abc123', kind: 'image', mime: 'image/png', buffer: image, artifactPath: join(workspace, 'shot_deadbeef1234_abc123.png') }
  ]]);
  const sessionPolicy = new ToolPolicy(workspace, { ...runtimeCtx, artifactStore });
  const sessionEx = new ToolExecutor({ registry: createDefaultToolRegistry(sessionPolicy, { runtimeCtx: { ...runtimeCtx, artifactStore } }), toolPolicy: sessionPolicy });
  for (const placeholder of ['.', '-', 'x', 'none']) {
    const okPlaceholder = await sessionEx.executeCall({
      name: 'analyze_image',
      args: { artifactId: 'shot_deadbeef1234_abc123', path: placeholder },
      execution
    });
    assert.equal(okPlaceholder.status, 'completed', `Expected placeholder "${placeholder}" with valid artifactId to succeed`);
    assert.equal(okPlaceholder.data.artifactId, 'shot_deadbeef1234_abc123');
  }
  // Real conflicting workspace path + session artifactId MUST still fail with image_reference_conflict
  const realConflict = await sessionEx.executeCall({
    name: 'analyze_image',
    args: { artifactId: 'shot_deadbeef1234_abc123', path: 'local.png' },
    execution
  });
  assert.equal(realConflict.error.code, 'image_reference_conflict');
});

function makeLoop(final) {
  const requests=[];
  const executed=[];
  const tc={name:'analyze_image',callId:'vision-1',arguments:{path:'test.png'},rawArguments:'{"path":"test.png"}',valid:true};
  const gateway={
    async models(){return[];},
    getModelCapabilities(){return {tools:{supported:true}};},
    async completeTurn(x){
      requests.push(x);
      const tools=requests.length===1?[tc]:final==='unexpected-tool'?[{...tc,callId:'no-2'}]:[];
      const text=tools.length?'':'Síntese fixture';
      return {model,text,content:text,toolCalls:tools,finishReason:tools.length?'tool_calls':'stop'};
    }
  };
  const registry={list:()=>[], get:()=>({category:'visual_read',sideEffects:false}),
    toProviderTools:()=>({eligible:[{name:'analyze_image',category:'visual_read'}],excluded:[],tools:[{type:'function',function:{name:'analyze_image'}}]})};
  const executor={async executeCall(p){executed.push(p.name); return {callId:p.callId,toolName:p.name,status:'completed',
    data:{analysis:'CONFIRMED EVIDENCE RED, BLUE',model},artifactRefs:[],error:null,durationMs:1,truncated:false};}};
  return {requests,executed, loop:new AgentLoop({gateway,registry,executor})};
}
const run = (loop, maxSteps) => loop.run({model,messages:[{role:'user',content:'Analise a imagem'}],execution,budgets:{maxSteps}});

test('observed vision at the last step yields useful partial evidence without an extra model call', async () => {
  const {loop,requests,executed}=makeLoop();
  const out=await run(loop,1);
  assert.deepEqual(executed,['analyze_image']);
  assert.equal(requests.length,1);
  assert.equal(out.status,'blocked');
  assert.equal(out.stopReason,'budget_steps_exceeded');
  assert.match(out.text,/CONFIRMED EVIDENCE RED, BLUE/);
  assert.doesNotMatch(out.text,/concluída com sucesso/i);
});

test('existing vision evidence before the last slot gets bounded, tool-free synthesis; provider cannot sneak in another action', async () => {
  for(const variant of ['normal','unexpected-tool']){
    const {loop,requests,executed}=makeLoop(variant);
    const out=await run(loop,2);
    assert.equal(requests.length,2);
    assert.equal(requests[1].tools,undefined);
    assert.equal(requests[1].stream,false);
    assert.ok(out.toolCatalogExcluded.every(t => t.reasonCode === 'final_synthesis_only'));
    assert.ok(requests[1].timeoutMs>0&&requests[1].timeoutMs<=10000);
    assert.deepEqual(executed,['analyze_image']);
    assert.equal(out.status,'blocked');
    assert.equal(out.stopReason,'budget_steps_exceeded');
    assert.match(out.text,/CONFIRMED EVIDENCE RED, BLUE/);
    if(variant==='normal')assert.match(out.text,/Síntese fixture/);
  }
});

test('execute guidance prefers the existing safe tool for only an explicitly named ordinary file', () => {
  assert.match(MODE_PROFILES.execute.systemInstructions,/arquivo.*run_script/i);
  assert.match(MODE_PROFILES.execute.systemInstructions,/não adivinhe a porta/i);
});
test('capture requests in execute mode always pass through the model without directCapture bypass', async () => {
  const requests = [];
  const executed = [];
  const gateway = {
    async models() { return []; },
    getModelCapabilities() { return { tools: { supported: true } }; },
    async completeTurn(x) {
      requests.push(x);
      return {
        model,
        text: 'Informe a URL local ou abra uma aba no navegador do Kutter para capturar a tela.',
        content: 'Informe a URL local ou abra uma aba no navegador do Kutter para capturar a tela.',
        toolCalls: [],
        finishReason: 'stop'
      };
    }
  };
  const registry = {
    list: () => [],
    get: () => ({ category: 'visual_read', sideEffects: false }),
    toProviderTools: () => ({
      eligible: [{ name: 'screenshot', category: 'visual_read' }, { name: 'analyze_image', category: 'visual_read' }],
      excluded: [],
      tools: [
        { type: 'function', function: { name: 'screenshot' } },
        { type: 'function', function: { name: 'analyze_image' } }
      ]
    })
  };
  const executor = {
    async executeCall(p) {
      executed.push(p.name);
      return { callId: p.callId, toolName: p.name, status: 'error', data: null, artifactRefs: [], error: { code: 'tool_execution_error', message: 'should not bypass model' }, durationMs: 1, truncated: false };
    }
  };
  const loop = new AgentLoop({ gateway, registry, executor });
  const out = await loop.run({
    model,
    messages: [{ role: 'user', content: 'tire print da tela e analisa a tela' }],
    execution: { mode: 'execute', permission: 'auto' }
  });
  assert.equal(requests.length, 1, 'Model must always be consulted for capture requests');
  assert.deepEqual(executed, [], 'No tool should execute before the model decides');
  assert.equal(out.status, 'completed');
  assert.match(out.text, /URL local/i);
});
