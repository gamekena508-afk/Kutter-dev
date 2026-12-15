import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath, stat, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CatalogCache } from './optimization.mjs';

export const HARNESS_CONTEXT_LIMITS = Object.freeze({
  maxMessages: 30,
  maxMessageChars: 20000,
  maxUserDraftAndAttachmentsChars: 20000,
  historyBudgetChars: 24000,
  maxHistoryMessages: 16,
  optionalMemoryBudgetChars: 6000,
  recallBudgetChars: 6000
});
const positiveInt = value => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);
const advertisedContext = item => {
  if (!item || typeof item !== 'object') return null;
  for (const candidate of [
    item?.capabilities?.contextWindow,
    item?.capabilities?.context_window,
    item?.capabilities?.contextLength,
    item?.capabilities?.context_length,
    item?.context_window,
    item?.context_length,
    item?.contextWindow,
    item?.max_context_tokens
  ]) {
    const parsed = positiveInt(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
};
const advertisedMaxOutput = item => {
  if (!item || typeof item !== 'object') return null;
  for (const candidate of [
    item?.capabilities?.maxOutput,
    item?.capabilities?.max_output,
    item?.capabilities?.maxOutputTokens,
    item?.capabilities?.max_output_tokens,
    item?.max_output_tokens,
    item?.maxOutput
  ]) {
    const parsed = positiveInt(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
};
function resolveContextInfo(candidate, found) {
  const verified = positiveInt(candidate?.contextVerified);
  const liveCtx = advertisedContext(found);
  const catalogCtx = positiveInt(candidate?.context);
  let context = null;
  let contextSource = 'unavailable';
  if (verified !== null) {
    context = verified;
    contextSource = 'verified';
  } else if (liveCtx !== null) {
    context = liveCtx;
    contextSource = 'advertised';
  } else if (catalogCtx !== null) {
    context = catalogCtx;
    contextSource = 'local-catalog';
  }
  const liveOut = advertisedMaxOutput(found);
  const catalogOut = positiveInt(candidate?.maxOutput);
  let maxOutput = null;
  let maxOutputSource = 'unavailable';
  if (liveOut !== null) {
    maxOutput = liveOut;
    maxOutputSource = 'advertised';
  } else if (catalogOut !== null) {
    maxOutput = catalogOut;
    maxOutputSource = 'local-catalog';
  }
  return { context, contextSource, maxOutput, maxOutputSource };
}

const allowedEffort = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking']);
// Router capability metadata declares format, not measured thinking quality.
// Prefer explicit thinkingLevels advertised by the local router; otherwise keep
// conservative OpenAI-style choices only when provider advertises openai format.
const advertisedStreamUsage=item=>item?.capabilities?.streamUsage===true||Array.isArray(item?.supported_parameters)&&item.supported_parameters.includes('stream_options');
const advertisedEffort = item => {
  if (item?.capabilities?.reasoning !== true) return [];
  if (Array.isArray(item?.capabilities?.thinkingLevels)) {
    return [...new Set(item.capabilities.thinkingLevels.filter(x => allowedEffort.has(x)))];
  }
  return item?.capabilities?.thinkingFormat === 'openai' ? ['low', 'medium', 'high'] : [];
};
const safeModel = new RegExp('^[A-Za-z0-9_@./:+-]{1,160}$');
const safeID = /^[a-zA-Z0-9][\w.:-]{0,127}$/;
const maxRead = 1024 * 1024;
const blockedNames = new Set(['.env', '.npmrc', '.pypirc', 'id_rsa', 'id_ed25519']);
const blockedPath = /(^|[\\/])(?:\.git|node_modules|backups|secrets|credentials|sessions|\.kutter-quarantine)(?:[\\/]|$)/i;
const blockedExt = /\.(?:pem|p12|pfx|key|sqlite|db|db-wal|db-shm)$/i;
const real = async p => await realpath(resolve(p));
const contained = (root, candidate) => {
  const rel = relative(root.toLowerCase(), candidate.toLowerCase());
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};
export const MODES = ['orchestrate','execute','plan','review','research'];
export const PERMISSIONS = ['ask','edits','auto','readonly'];
export function normalizeExecution(value={}) {
  const {mode='orchestrate',permission='ask'}=value;
  if(!MODES.includes(mode)||!PERMISSIONS.includes(permission))throw Error('Invalid execution policy');
  return {mode,permission};
}
export function toolDecision(name,execution={}) {
  const {mode,permission}=normalizeExecution(execution);
  if(!['write_file','run_test'].includes(name))return 'allow';
  if(permission==='readonly'||['plan','review','research'].includes(mode))return 'deny';
  // Running project-controlled code always requires explicit approval.
  if(name==='run_test')return 'ask';
  return ['edits','auto'].includes(permission)?'allow':'ask';
}
export class ToolPolicy {
  constructor(workspace) { this.workspace = resolve(workspace); this.pending = new Map(); this.tasks = new Map(); }
  async resolveFile(input, allowNew = false) {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('Invalid file path');
    const root = await real(this.workspace);
    const supplied = resolve(root, input);
    if (!contained(root, supplied)) throw new Error('Out of workspace');
    const rawRelative = relative(root, supplied);
    if (blockedPath.test(rawRelative) || blockedNames.has(rawRelative.toLowerCase().split(/[\\/]/).at(-1)) || blockedExt.test(rawRelative)) throw new Error('Sensitive path forbidden');
    const target = allowNew ? join(await real(dirname(supplied)), supplied.split(/[\\/]/).at(-1)) : await real(supplied);
    if (!contained(root, target)) throw new Error('Symlink/junction escapes workspace');
    const rel = relative(root, target);
    if (blockedPath.test(rel) || blockedNames.has(rel.toLowerCase().split(/[\\/]/).at(-1)) || blockedExt.test(rel)) throw new Error('Sensitive path forbidden');
    return target;
  }
  async prepare(name, args, execution={}) {
    if (!['read_file', 'search_text', 'write_file', 'run_test', 'git_diff'].includes(name)) throw new Error('Unknown tool');
    const decision=toolDecision(name,execution);
    if(decision==='deny')return {status:'denied',reason:'Execution policy forbids this action'};
    if(name==='write_file')await this.resolveFile(args.path,true);
    if (decision==='ask') {
      const id = randomUUID();
      const nonce = randomUUID();
      this.pending.set(id, { name, args, nonce, expiresAt: Date.now() + 120000 });
      return { status: 'approval_required', id, description: `${name}: ${JSON.stringify(args).slice(0, 250)}` };
    }
    return { status: 'completed', output: await this.execute(name, args) };
  }
  async confirm(id, approved, execution={}) {
    const request = this.pending.get(id);
    this.pending.delete(id);
    if (!request || request.expiresAt < Date.now()) throw new Error('Approval expired');
    if (approved !== true || toolDecision(request.name,execution)==='deny') return { status: 'denied' };
    return { status: 'completed', output: await this.execute(request.name, request.args) };
  }
  async execute(name, args) {
    if (name === 'read_file') {
      const path = await this.resolveFile(args.path);
      const s = await stat(path);
      if (!s.isFile() || s.size > maxRead) throw new Error('Not a bounded regular file');
      return (await readFile(path, 'utf8')).slice(0, maxRead);
    }
    if (name === 'write_file') {
      if (typeof args.content !== 'string' || Buffer.byteLength(args.content) > maxRead) throw new Error('Invalid content');
      const path = await this.resolveFile(args.path, true);
      await writeFile(path, args.content, { flag: 'wx' }); // M07: safe create-only, overwrite not exposed
      return { path, bytes: Buffer.byteLength(args.content), sha256: createHash('sha256').update(args.content).digest('hex') };
    }
    if (name === 'search_text') {
      if (typeof args.query !== 'string' || args.query.length < 1 || args.query.length > 120) throw new Error('Invalid search');
      const root = await real(this.workspace);
      const matches = [];
      const walk = async (dir, depth = 0) => {
        if (depth > 5 || matches.length >= 60) return;
        for (const item of await readdir(dir, { withFileTypes: true })) {
          if (matches.length >= 60) break;
          if (item.isSymbolicLink() || blockedPath.test(item.name) || item.name.startsWith('.')) continue;
          const path = join(dir, item.name);
          if (item.isDirectory()) { await walk(path, depth + 1); continue; }
          if (!item.isFile() || blockedExt.test(item.name)) continue;
          const s = await stat(path); if (s.size > 256000) continue;
          const content = await readFile(path, 'utf8').catch(() => '');
          const line = content.split(/\r?\n/).findIndex(value => value.includes(args.query));
          if (line >= 0) matches.push({ path: relative(root, path), line: line + 1 });
        }
      };
      await walk(root);
      return matches;
    }
    if (name === 'run_test') {
      // only npm tests, without shell syntax, within the selected workspace
      const root = await real(this.workspace);
      const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      if (typeof packageJson.scripts?.test !== 'string') throw new Error('Project has no test script');
      const result = await new Promise((res, rej) => {
        const proc = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['test'], { cwd: root, shell: false, windowsHide: true, env: { ...process.env, CI: 'true' } });
        let output = '';
        const limit = chunk => { if (output.length < 50000) output += chunk.toString().slice(0, 50000 - output.length); };
        proc.stdout.on('data', limit); proc.stderr.on('data', limit);
        const timeout = setTimeout(() => proc.kill(), 60000);
        proc.once('error', rej); proc.once('close', code => { clearTimeout(timeout); res({ code, output }); });
      });
      return result;
    }
    if (name === 'git_diff') {
      const root = await real(this.workspace);
      return await new Promise((res, rej) => {
        const proc = spawn('git', ['--no-pager', 'diff', '--', '.'], { cwd: root, shell: false, windowsHide: true });
        let output = ''; const append=chunk=>{if(output.length<50000)output+=chunk.toString().slice(0,50000-output.length);};proc.stdout.on('data',append);proc.stderr.on('data',append);
        proc.once('error', rej); proc.once('close', code => res({ code, output }));
      });
    }
    throw new Error('No tool implementation');
  }
}

export class SessionStore {
  constructor(file) {
    if (!isAbsolute(file)) throw new Error('DB path must be absolute');
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id, created_at);
      CREATE TABLE IF NOT EXISTS session_favorites (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_execution (session_id TEXT PRIMARY KEY REFERENCES sessions(id), mode TEXT NOT NULL, permission TEXT NOT NULL);`);
  }
  create(workspace) {
    const id = randomUUID(), now = new Date().toISOString();
    this.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(id, 'Nova sessão', workspace, now);
    return { id, title: 'Nova sessão', workspace, createdAt: now };
  }
  list() {
    return this.db.prepare('SELECT s.id,s.title,s.workspace,s.created_at as createdAt, '+
      'EXISTS(SELECT 1 FROM session_favorites f WHERE f.session_id=s.id) as favorite '+
      'FROM sessions s ORDER BY s.created_at DESC,s.rowid DESC LIMIT 200').all();
  }
  execution(sessionId) {
    if(!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId))throw Error('Unknown session');
    return normalizeExecution(this.db.prepare('SELECT mode,permission FROM session_execution WHERE session_id=?').get(sessionId)??{});
  }
  setExecution(sessionId,value) {
    this.execution(sessionId);const {mode,permission}=normalizeExecution(value);
    this.db.prepare('INSERT INTO session_execution VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode,permission=excluded.permission').run(sessionId,mode,permission);
    return {mode,permission};
  }
  favorite(sessionId, enabled) {
    if (!safeID.test(sessionId) || typeof enabled !== 'boolean') throw new Error('Invalid favorite request');
    if (!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId)) throw new Error('Unknown session');
    if (enabled) this.db.prepare('INSERT OR IGNORE INTO session_favorites(session_id,created_at) VALUES(?,?)').run(sessionId,new Date().toISOString());
    else this.db.prepare('DELETE FROM session_favorites WHERE session_id=?').run(sessionId);
    return {sessionId,favorite:enabled};
  }
  messages(sessionId) {
    if (!safeID.test(sessionId)) throw new Error('Invalid session ID');
    return this.db.prepare('SELECT id,role,content,created_at as createdAt FROM messages WHERE session_id=? ORDER BY rowid ASC').all(sessionId);
  }
  recentMessages(sessionId,limit=100) {
    if (!safeID.test(sessionId)||!Number.isSafeInteger(limit)||limit<1||limit>200) throw Error('Invalid history window');
    const total=this.db.prepare('SELECT count(*) n FROM messages WHERE session_id=?').get(sessionId).n;
    const messages=this.db.prepare('SELECT id,role,content,created_at as createdAt FROM messages WHERE session_id=? ORDER BY rowid DESC LIMIT ?').all(sessionId,limit).reverse();
    return {total,messages};
  }
  add(sessionId, role, content) {
    if (!safeID.test(sessionId) || !['user','assistant'].includes(role) || typeof content !== 'string' || content.length > 20000) throw new Error('Invalid message');
    const id = randomUUID(), at = new Date().toISOString();
    this.db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(id, sessionId, role, content, at);
    if (role === 'user') {
      const firstLine = content.trim().split(/\r?\n/)[0].slice(0, 64).trim();
      if (firstLine) this.db.prepare('UPDATE sessions SET title=? WHERE id=? AND title=?')
        .run(firstLine,sessionId,'Nova sessão');
    }
    return { id, role, content, createdAt: at };
  }
  close() { this.db.close(); }
}
export class NoniClient {
  constructor(baseUrl='http://127.0.0.1:20127', {catalogPath=process.env.KUTTER_CATALOG_PATH}={}) {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.pathname !== '/' || u.search || u.hash) throw new Error('Only local Noni gateway permitted');
    this.baseUrl = u.origin;
    this.catalogCache=new CatalogCache();
    this.catalogPath=catalogPath||new URL('../../../config/noni-routes.json', import.meta.url);
  }
  async call(path, options={}) {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(this.baseUrl + path, { ...options, signal: options.signal?AbortSignal.any([options.signal,controller.signal]):controller.signal });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {this.catalogCache.invalidate();throw new Error(`Noni returned HTTP ${res.status}`);}
      return payload;
    } finally { clearTimeout(timer); }
  }
  async models(options={fresh:true}) { return this.catalogCache.get(()=>this.loadModels(),options); }
  async loadModels() {
    // Keep audited routes visible as offline metadata when Noni is unavailable.
    let values = [], cacheable=false;
    try {
      const response = await this.call('/v1/models');
      cacheable=Array.isArray(response.data);
      values = cacheable ? response.data : [];
    } catch { /* An offline route is never available for inferencing. */ }
    const live = new Map(values.filter(x => x && typeof x.id === 'string' && safeModel.test(x.id)).map(x => [x.id, x]));
    let catalog = { providers: [] };
    try {
      catalog = JSON.parse(await readFile(this.catalogPath, 'utf8'));
    } catch { /* Development can show live routes when local snapshot is missing. */ }
    const rows = [];
    for (const group of catalog.providers || []) {
      for (const candidate of group.models || []) {
        if (!safeModel.test(candidate.id)) continue;
        const found = live.get(candidate.id);
        const verified = Array.isArray(candidate.effortLevelsVerified) ? candidate.effortLevelsVerified.filter(x => allowedEffort.has(x)) : [];
        const levels = verified.length ? verified : advertisedEffort(found);
        const ctxInfo = resolveContextInfo(candidate, found);
        rows.push({
          id: candidate.id, label: candidate.label, providerId: group.id, provider: group.label,
          source: 'audit', auditStatus: candidate.auditStatus === 'APPROVED' ? 'approved' : 'smoke',
          online: !!found, thinkingSupported: !!found && levels.length > 0,
          effortLevels: !!found ? levels : [], effortStatus: verified.length ? 'verified' : levels.length ? 'advertised' : 'unavailable',
          vision: found?.capabilities?.vision===true, streamUsage: advertisedStreamUsage(found),
          ...ctxInfo
        });
        live.delete(candidate.id);
      }
    }
    for (const [id, item] of live) {
      const prefix = id.includes('/') ? id.split('/')[0] : (item.owned_by === 'combo' ? 'combos' : item.owned_by || 'other');
      const providerId = /^[a-z0-9-]{1,50}$/.test(prefix) ? prefix : 'other';
      const ctxInfo = resolveContextInfo(null, item);
      rows.push({
        id, label: id, providerId, provider: providerId === 'combos' ? 'Combos (Noni)' : providerId,
        source: 'live', auditStatus: 'experimental', online: true, vision:item?.capabilities?.vision===true, streamUsage:advertisedStreamUsage(item),
        thinkingSupported: advertisedEffort(item).length > 0,
        effortLevels: advertisedEffort(item), effortStatus: advertisedEffort(item).length ? 'advertised' : 'unavailable',
        ...ctxInfo
      });
    }
    return {value:rows,cacheable};
  }
  async chat({model, messages, effort, onDelta, signal}) {
    if (!safeModel.test(model) || !Array.isArray(messages) || messages.length > 30 || !messages.length) throw new Error('Invalid model request');
    const valid = messages.every(m => ['user','assistant','system'].includes(m.role) && (typeof m.content === 'string' && m.content.length <= 20000 || m.role==='user'&&Array.isArray(m.content)&&m.content.length<=5&&m.content.every(p=>p.type==='text'&&typeof p.text==='string'&&p.text.length<=20000||p.type==='image_url'&&typeof p.image_url?.url==='string'&&/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(p.image_url.url)&&p.image_url.url.length<=6000000)));
    if(messages.some(m=>Array.isArray(m.content))){const route=(await this.models({fresh:false})).find(x=>x.id===model);if(!route?.online||!route.vision)throw Error('Selected route has no advertised vision capability');}
    if (!valid) throw new Error('Invalid message history');
    if (effort !== undefined) {
      if (!allowedEffort.has(effort)) throw new Error('Invalid thinking effort');
      const routes = await this.models({fresh:false});
      const selected = routes.find(x => x.id === model);
      if (!selected?.online || !selected.effortLevels.includes(effort)) throw new Error('Thinking effort not advertised by this model');
    }
    const body = { model, messages, stream: Boolean(onDelta) };
    if (effort) body.reasoning_effort = effort;
    // Only send provider-specific optional fields when the route explicitly advertises them.
    // Do not add a network lookup just to discover this during a plain chat.
    if(onDelta&&this.catalogCache.peek()?.some(x=>x.id===model&&x.online&&x.streamUsage))body.stream_options={include_usage:true};
    if(onDelta){
      const timeout=AbortSignal.timeout(90000);
      const response=await fetch(this.baseUrl+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json','accept':'text/event-stream, application/json'},body:JSON.stringify(body),signal:signal?AbortSignal.any([signal,timeout]):timeout});
      if(!response.ok){this.catalogCache.invalidate();throw Error('Noni returned HTTP '+response.status);}
      if(!response.headers.get('content-type')?.includes('text/event-stream')){
        const payload=await response.json();const text=payload?.choices?.[0]?.message?.content;
        if(typeof text!=='string')throw Error('Model did not return text');
        return {text,usage:payload.usage??null,model:payload.model??model,streamed:false};
      }
      let pending='',text='',usage=null,returned=model,done=false,finished=false;
      const consume=line=>{
        if(!line.startsWith('data:'))return;
        const value=line.slice(5).trim();if(value==='[DONE]'){done=true;return;}if(!value)return;
        const payload=JSON.parse(value);if(payload.error)throw Error('Upstream streaming error');
        returned=payload.model??returned;
        if(payload.usage&&typeof payload.usage==='object'){
          const u=payload.usage,previous=usage||{};usage={...previous,...u};
          for(const key of ['prompt_tokens_details','input_tokens_details'])if(u[key])usage[key]={...(previous[key]||{}),...u[key]};
        }
        if(payload.choices?.[0]?.finish_reason!=null)finished=true;
        const delta=payload.choices?.[0]?.delta?.content;
        if(typeof delta==='string'&&delta){text+=delta;if(text.length>20000)throw Error('Response exceeds storage bound');onDelta(delta);}
      };
      const decoder=new TextDecoder();
      for await(const chunk of response.body){pending+=decoder.decode(chunk,{stream:true});const lines=pending.split('\n');pending=lines.pop();for(const line of lines)consume(line.trimEnd());if(done)break;}
      pending+=decoder.decode();if(pending.trim())consume(pending.trimEnd());
      if(!done&&!finished)throw Error('Upstream SSE closed before completion');
      if(!text)throw Error('Model did not return streamed text');
      return {text,usage,model:returned,streamed:true};
    }
    const response = await this.call('/v1/chat/completions',{ method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),signal});
    const text = response?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new Error('Model did not return text');
    return { text, usage: response.usage ?? null, model: response.model ?? model };
  }
}
export class OpenCodeCli {
  async health() {
    // Node on Windows cannot launch .cmd scripts with shell:false (spawn EINVAL).
    const binary = process.platform === 'win32'
      ? join(process.env.APPDATA || '', 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
      : 'opencode';
    return await new Promise(resolveHealth => {
      let done = false;
      let timer;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveHealth(value);
      };
      let proc;
      try {
        proc = spawn(binary, ['--version'], {
          shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
        });
      } catch {
        finish({ available: false });
        return;
      }
      let out = '';
      proc.stdout?.on('data', b => { if (out.length < 160) out += b.toString().slice(0, 160 - out.length); });
      proc.once('error', () => finish({ available: false }));
      proc.once('close', code => finish({ available: code === 0, version: code === 0 ? out.trim() : undefined }));
      timer = setTimeout(() => { proc.kill(); finish({ available: false, reason: 'timeout' }); }, 6000);
    });
  }
}
