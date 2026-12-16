import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { DurableScheduler } from '../../scheduler/src/index.mjs';
import { SchedulerService } from '../../scheduler/src/service.mjs';
import { McpRegistry, MCP_TRUST_LEVELS } from '../../mcp/src/index.mjs';
import { PluginRegistry } from '../../plugins/src/index.mjs';
import { findInstalledBrowser, launchRestrictedBrowser } from '../../browser/src/benchmark.mjs';
import { redact } from '../../inspector/src/index.mjs';
import { evaluateToolPolicy } from './execution-policy.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const approved = p => { if (p.approved !== true) throw Error('Explicit operator approval required'); };
const manifest = {
  apiVersion: 1,
  id: 'runtime-audit',
  version: '1.0.0',
  license: 'MIT',
  capabilities: ['event:receive'],
  description: 'Counts real runtime events by stage, without storing payloads.'
};

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function ensureColumn(db, table, col, defSql) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql}`);
  }
}

export class Integrations {
  constructor(root, { session, preview, event, execution, getSecret = null }) {
    this.session = session;
    this.preview = preview;
    this.event = event;
    this.execution = execution;
    this.getSecret = typeof getSecret === 'function' ? getSecret : null;
    this.clients = new Map();
    this.browsers = new Map();
    this.db = new DatabaseSync(join(root, 'integration-v05.sqlite'));
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS endpoints(session TEXT,id TEXT,url TEXT,PRIMARY KEY(session,id)); CREATE TABLE IF NOT EXISTS audit_counts(stage TEXT PRIMARY KEY,count INTEGER NOT NULL)"
    );
    // P06 non-destructive migration for stdio, Streamable HTTP, legacy SSE, protocolVersion, trust, allowlists & secretRef (never raw tokens)
    ensureColumn(this.db, 'endpoints', 'transport', "TEXT NOT NULL DEFAULT 'http'");
    ensureColumn(this.db, 'endpoints', 'command', 'TEXT');
    ensureColumn(this.db, 'endpoints', 'args_json', "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(this.db, 'endpoints', 'cwd', 'TEXT');
    ensureColumn(this.db, 'endpoints', 'env_json', "TEXT NOT NULL DEFAULT '{}'");
    ensureColumn(this.db, 'endpoints', 'protocol_version', "TEXT NOT NULL DEFAULT 'auto'");
    ensureColumn(this.db, 'endpoints', 'trust', "TEXT NOT NULL DEFAULT 'untrusted'");
    ensureColumn(this.db, 'endpoints', 'secret_ref', 'TEXT');
    ensureColumn(this.db, 'endpoints', 'allowed_domains_json', "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(this.db, 'endpoints', 'verified_readonly_json', "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(this.db, 'endpoints', 'allow_legacy_sse', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(this.db, 'endpoints', 'tasks_enabled', 'INTEGER NOT NULL DEFAULT 1');

    this.scheduler = new DurableScheduler(join(root, 'schedule-v05.sqlite'), {
      handlers: new Map([
        [
          'workspace-read',
          async (args, run) => {
            session(args.sessionId);
            try {
              const a = preview(args.sessionId, args.path);
              event(args.sessionId, 'automation', {
                origin: 'scheduler',
                input: { path: args.path, scheduleId: run.scheduleId, runId: run.runId },
                result: { sha256: a.sha256, size: a.size }
              });
            } catch (e) {
              event(args.sessionId, 'automation', {
                origin: 'scheduler',
                status: 'failed',
                input: { path: args.path, scheduleId: run.scheduleId, runId: run.runId },
                error: String(e.message)
              });
              throw e;
            }
          }
        ]
      ])
    });
    this.service = new SchedulerService(this.scheduler);
    this.service.start();
    this.plugins = new PluginRegistry(join(root, 'plugins-v05.sqlite'), {
      factories: new Map([
        [
          manifest.id,
          async () => ({
            onEvent: async e => {
              this.db
                .prepare('INSERT INTO audit_counts(stage,count) VALUES(?,1) ON CONFLICT(stage) DO UPDATE SET count=count+1')
                .run(e.type);
              return true;
            },
            dispose: async () => {}
          })
        ]
      ])
    });
    for (const item of this.plugins.list()) {
      if (item.state === 'enabled') this.plugins.update(item.id, 'disabled', 'Restart requires explicit activation');
    }
  }

  observe(stage) {
    void this.plugins.emit({ type: stage }).catch(() => {});
  }

  async run(stage, p, fn) {
    this.session(p.sessionId);
    const start = Date.now();
    try {
      const result = await fn();
      this.event(p.sessionId, stage, {
        origin: 'integration-v05',
        input: { action: p.action || null, id: p.id || null },
        result: redact(result?.src ? { ...result, src: undefined } : result),
        durationMs: Date.now() - start
      });
      return result;
    } catch (e) {
      this.event(p.sessionId, stage, {
        origin: 'integration-v05',
        status: 'failed',
        error: String(redact(String(e.message)))
      });
      throw e;
    }
  }

  mutate(p, descriptor = { name: p?.name || p?.action || 'external_action', category: 'external_effect', sideEffects: true, source: 'mcp' }) {
    approved(p);
    const e = this.execution(p.sessionId);
    const evalRes = evaluateToolPolicy(descriptor, e, { args: p?.args ?? null, sessionId: p.sessionId });
    if (evalRes.decision === 'deny') throw Error('Execution policy forbids external action');
  }

  #rowToDescriptor(row) {
    const transport = row.transport || 'http';
    const protocolVersion = row.protocol_version || 'auto';
    const trust = MCP_TRUST_LEVELS.has(row.trust) ? row.trust : 'untrusted';
    const tasksEnabled = row.tasks_enabled !== 0;
    if (transport === 'stdio') {
      return {
        id: row.id,
        transport: 'stdio',
        command: row.command,
        args: parseJsonSafe(row.args_json, []),
        ...(row.cwd ? { cwd: row.cwd } : {}),
        env: parseJsonSafe(row.env_json, {}),
        protocolVersion,
        trust,
        tasksEnabled
      };
    }
    return {
      id: row.id,
      transport,
      url: row.url,
      ...(transport === 'sse' ? { allowLegacySse: Boolean(row.allow_legacy_sse) } : {}),
      protocolVersion,
      trust,
      tasksEnabled,
      allowedDomains: parseJsonSafe(row.allowed_domains_json, []),
      ...(row.secret_ref ? { secretRef: row.secret_ref } : {})
    };
  }

  #buildAuthResolver(row) {
    if (!row.secret_ref || !this.getSecret) return null;
    const secretRef = row.secret_ref;
    return async () => {
      const token = await this.getSecret(secretRef);
      if (typeof token !== 'string' || !token.trim()) return null;
      return token.startsWith('Bearer ') ? token.trim() : `Bearer ${token.trim()}`;
    };
  }

  async mcp(p) {
    return this.run('mcp', p, async () => {
      const { sessionId, id, action } = p;
      const key = sessionId + ':' + id;
      const rows = () =>
        this.db.prepare('SELECT * FROM endpoints WHERE session=? ORDER BY id').all(sessionId);

      if (action === 'list') {
        return {
          endpoints: await Promise.all(
            rows().map(async r => {
              const client = this.clients.get(sessionId + ':' + r.id);
              const inspected = client ? await client.registry.inspect(r.id) : null;
              return {
                id: r.id,
                transport: r.transport || 'http',
                url: r.url || null,
                command: r.command || null,
                protocolVersion: inspected?.protocolVersion ?? r.protocol_version ?? 'auto',
                trust: r.trust || 'untrusted',
                tasksMode: inspected?.tasksMode ?? 'none',
                hasSecretRef: Boolean(r.secret_ref),
                verifiedReadOnlyTools: parseJsonSafe(r.verified_readonly_json, []),
                status: inspected ? inspected.status : 'stopped',
                serverInfo: inspected?.serverInfo ?? null,
                capabilities: inspected?.capabilities ?? null
              };
            })
          )
        };
      }

      if (action === 'register') {
        if (p.fromDocument === true || p.origin === 'document') {
          throw Error('Untrusted document cannot register MCP server or process');
        }
        if (p.token || p.apiKey || p.authorization || p.headers) {
          throw Error('Raw credentials are forbidden in MCP registration; store tokens via config.setSecret and pass secretRef');
        }
        approved(p);
        const transport = p.transport || 'http';
        const protocolVersion = p.protocolVersion || 'auto';
        const trust = p.trust || 'untrusted';
        const tasksEnabled = p.tasksEnabled !== false;
        const verifiedReadOnly = Array.isArray(p.verifiedReadOnlyTools)
          ? [...new Set(p.verifiedReadOnlyTools.filter(x => typeof x === 'string' && x.trim()))]
          : [];
        const allowedDomains = Array.isArray(p.allowedDomains) ? p.allowedDomains : [];

        const descriptor =
          transport === 'stdio'
            ? {
                id,
                transport: 'stdio',
                command: p.command,
                args: Array.isArray(p.args) ? p.args : [],
                ...(p.cwd ? { cwd: p.cwd } : {}),
                env: p.env && typeof p.env === 'object' ? p.env : {},
                protocolVersion,
                trust,
                tasksEnabled
              }
            : {
                id,
                transport,
                url: p.url,
                ...(transport === 'sse' ? { allowLegacySse: p.allowLegacySse === true } : {}),
                protocolVersion,
                trust,
                tasksEnabled,
                allowedDomains,
                ...(p.secretRef ? { secretRef: p.secretRef } : {})
              };

        // Fail-closed validation (executable allowlist, loopback/HTTPS allowlist, no shell, no secret env)
        new McpRegistry({
          endpoints: [descriptor],
          authorize: () => false,
          enforceExecutableAllowlist: true
        });

        this.db
          .prepare(`
            INSERT INTO endpoints(
              session, id, url, transport, command, args_json, cwd, env_json,
              protocol_version, trust, secret_ref, allowed_domains_json,
              verified_readonly_json, allow_legacy_sse, tasks_enabled
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `)
          .run(
            sessionId,
            id,
            transport === 'stdio' ? '' : descriptor.url,
            transport,
            transport === 'stdio' ? descriptor.command : null,
            JSON.stringify(transport === 'stdio' ? descriptor.args : []),
            transport === 'stdio' ? (descriptor.cwd || null) : null,
            JSON.stringify(transport === 'stdio' ? descriptor.env : {}),
            protocolVersion,
            trust,
            p.secretRef || null,
            JSON.stringify(allowedDomains),
            JSON.stringify(verifiedReadOnly),
            transport === 'sse' && p.allowLegacySse === true ? 1 : 0,
            tasksEnabled ? 1 : 0
          );
        return { id, transport, protocolVersion, trust, status: 'registered' };
      }

      const row = rows().find(r => r.id === id);
      if (!row) throw Error('Endpoint unavailable in this session');

      if (action === 'remove') {
        approved(p);
        const existing = this.clients.get(key);
        if (existing) {
          await existing.registry.stop(id);
          this.clients.delete(key);
        }
        this.db.prepare('DELETE FROM endpoints WHERE session=? AND id=?').run(sessionId, id);
        return { id, status: 'removed' };
      }

      if (action === 'start') {
        approved(p);
        if (this.clients.has(key)) return this.clients.get(key).registry.inspect(id);
        const descriptor = this.#rowToDescriptor(row);
        const verifiedReadOnly = parseJsonSafe(row.verified_readonly_json, []);
        const client = { grant: null, row, verifiedReadOnly };
        client.registry = new McpRegistry({
          endpoints: [descriptor],
          enforceExecutableAllowlist: true,
          getAuthHeader: this.#buildAuthResolver(row),
          authorize: req => req.operation !== 'tools/call' || client.grant === req.toolName
        });
        client.registry.onNotification(n => {
          this.event(sessionId, 'mcp', {
            origin: 'mcp-notification',
            input: { id, method: n.method, protocolVersion: n.protocolVersion },
            result: redact(n.params)
          });
        });
        const started = await client.registry.start(id);
        this.clients.set(key, client);
        return {
          id,
          status: 'running',
          transport: descriptor.transport,
          protocolVersion: started.protocolVersion,
          tasksMode: started.tasksMode,
          serverInfo: started.serverInfo ?? null
        };
      }

      const client = this.clients.get(key);
      if (!client) throw Error('Connect first');

      if (action === 'stop') {
        await client.registry.stop(id);
        this.clients.delete(key);
        return { id, status: 'stopped' };
      }
      if (action === 'refresh') {
        client.registry.invalidateCatalog(id, 'all');
        const tools = await client.registry.listTools(id, { fresh: true });
        return { id, refreshed: true, toolsCount: tools.length, tools };
      }
      if (action === 'tools') {
        return client.registry.listTools(id, { fresh: Boolean(p.fresh) });
      }
      if (action === 'resources') {
        return client.registry.listResources(id, { fresh: Boolean(p.fresh) });
      }
      if (action === 'readResource') {
        const descriptor = { name: `mcp__${id}__read_resource`, category: 'read', sideEffects: false, source: 'mcp', serverId: id };
        const evalRes = evaluateToolPolicy(descriptor, this.execution(sessionId), { args: { uri: p.uri }, sessionId });
        if (evalRes.decision === 'deny') throw Error('Execution policy forbids external action');
        return client.registry.readResource(id, p.uri);
      }
      if (action === 'prompts') {
        return client.registry.listPrompts(id, { fresh: Boolean(p.fresh) });
      }
      if (action === 'getPrompt') {
        const descriptor = { name: `mcp__${id}__get_prompt`, category: 'read', sideEffects: false, source: 'mcp', serverId: id };
        const evalRes = evaluateToolPolicy(descriptor, this.execution(sessionId), { args: { name: p.name }, sessionId });
        if (evalRes.decision === 'deny') throw Error('Execution policy forbids external action');
        return client.registry.getPrompt(id, p.name, p.args || {});
      }
      if (action === 'taskGet') {
        return client.registry.getTask(id, p.taskId);
      }
      if (action === 'taskUpdate') {
        this.mutate(p, { name: `mcp__${id}__task_update`, category: 'external_effect', sideEffects: true, source: 'mcp', serverId: id });
        return client.registry.updateTask(id, p.taskId, p.inputResponses || {});
      }
      if (action === 'taskCancel') {
        return client.registry.cancelTask(id, p.taskId);
      }
      if (action === 'call') {
        const isHostVerifiedReadOnly =
          client.row.trust === 'verified-readonly' && client.verifiedReadOnly.includes(p.name);
        const callDescriptor = {
          name: p.name || 'mcp_call',
          category: isHostVerifiedReadOnly ? 'read' : 'external_effect',
          sideEffects: !isHostVerifiedReadOnly,
          source: 'mcp',
          serverId: id
        };
        this.mutate(p, callDescriptor);
        if (!p.args || typeof p.args !== 'object' || Array.isArray(p.args) || JSON.stringify(p.args).length > 8000) {
          throw Error('Invalid tool arguments');
        }
        const tools = await client.registry.listTools(id);
        if (!tools.some(t => t.name === p.name)) throw Error('Tool not listed');
        client.grant = p.name;
        try {
          return await client.registry.callTool(id, p.name, p.args, {
            waitForTask: p.waitForTask !== false
          });
        } finally {
          client.grant = null;
        }
      }
      throw Error('Unknown MCP action');
    });
  }

  async connectedMcpTools(sessionId) {
    const prefix = sessionId + ':';
    const out = [];
    for (const [key, client] of this.clients) {
      if (!key.startsWith(prefix)) continue;
      const serverId = key.slice(prefix.length);
      try {
        const inspected = await client.registry.inspect(serverId);
        if (!inspected.initialized) continue;
        const tools = await client.registry.listTools(serverId);
        const verifiedReadOnlyTools =
          client.row.trust === 'verified-readonly' ? client.verifiedReadOnly : [];
        out.push({
          serverId,
          protocolVersion: inspected.protocolVersion,
          trust: inspected.trust,
          tasksMode: inspected.tasksMode,
          capabilities: inspected.capabilities,
          verifiedReadOnlyTools,
          tools,
          callTool: async (toolName, args, ctx = {}) => {
            client.grant = toolName;
            try {
              return await client.registry.callTool(serverId, toolName, args, {
                signal: ctx.signal ?? null,
                onProgress: ctx.onProgress ?? null,
                onLog: ctx.onLog ?? null,
                onTaskUpdate: ctx.onTaskUpdate ?? null,
                timeoutMs: ctx.timeoutMs ?? null
              });
            } finally {
              client.grant = null;
            }
          },
          readResource: inspected.capabilities?.resources
            ? async (uri, ctx = {}) => await client.registry.readResource(serverId, uri, { signal: ctx.signal ?? null })
            : null,
          getPrompt: inspected.capabilities?.prompts
            ? async (name, args, ctx = {}) => await client.registry.getPrompt(serverId, name, args, { signal: ctx.signal ?? null })
            : null
        });
      } catch {}
    }
    return out;
  }

  async browser(p) {
    return this.run(p.action === 'point' ? 'computer' : 'browser', p, async () => {
      const id = p.sessionId;
      let b = this.browsers.get(id);
      if (p.action === 'close') {
        if (b) await b.browser.close();
        this.browsers.delete(id);
        return { state: 'closed' };
      }
      if (p.action === 'open') {
        approved(p);
        if (b) throw Error('Close current isolated browser first');
        const url = new URL(p.url);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) {
          throw Error('Only explicit local HTTP origin is supported');
        }
        const path = findInstalledBrowser();
        if (!path) throw Error('Installed browser unavailable');
        const { chromium } = await import('playwright-core');
        b = await launchRestrictedBrowser(chromium, path, url.origin);
        b.origin = url.origin;
        try {
          b.page = await b.context.newPage();
          await b.page.goto(url.href, { timeout: 10000 });
          this.browsers.set(id, b);
        } catch (e) {
          await b.browser.close();
          throw e;
        }
      }
      if (!b) throw Error('No isolated browser open');
      if (p.action === 'click') {
        this.mutate(p);
        if (typeof p.selector !== 'string' || p.selector.length > 200) throw Error('Invalid selector');
        await b.page.locator(p.selector).click({ timeout: 5000 });
      }
      if (p.action === 'point') {
        this.mutate(p);
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.x >= 1000 || p.y < 0 || p.y >= 760) {
          throw Error('Point outside viewport');
        }
        await b.page.mouse.click(p.x, p.y);
      }
      if (!['open', 'click', 'point', 'inspect'].includes(p.action)) throw Error('Unknown browser action');
      const screenshot = await b.page.screenshot({ type: 'png', timeout: 10000 });
      return {
        state: 'open',
        url: b.page.url(),
        title: await b.page.title(),
        text: (await b.page.locator('body').innerText({ timeout: 5000 })).slice(0, 12000),
        sha256: digest(screenshot),
        src: 'data:image/png;base64,' + screenshot.toString('base64'),
        blockedRequests: b.blockedRequests.length,
        viewport: { width: 1000, height: 760 }
      };
    });
  }

  async schedule(p) {
    return this.run('automation', p, async () => {
      const scope = item => {
        if (!item || JSON.parse(item.args).sessionId !== p.sessionId) throw Error('Schedule unavailable in this session');
        return item;
      };
      if (p.action === 'list') {
        return {
          running: Boolean(this.service.timer),
          items: this.scheduler
            .list()
            .map(x => this.scheduler.get(x.id))
            .filter(x => JSON.parse(x.args).sessionId === p.sessionId)
            .map(x => ({ ...x, args: JSON.parse(x.args), runs: this.scheduler.runs(x.id) }))
        };
      }
      if (p.action === 'add') {
        approved(p);
        this.preview(p.sessionId, p.path);
        return this.scheduler.add({
          id: 'schedule-' + randomUUID(),
          handler: 'workspace-read',
          runAt: p.runAt,
          timezone: p.timezone || 'UTC',
          intervalMs: p.intervalMs ?? null,
          maxRuns: p.maxRuns ?? 1,
          args: { sessionId: p.sessionId, path: p.path }
        });
      }
      scope(this.scheduler.get(p.id));
      if (p.action === 'cancel') return this.scheduler.cancel(p.id);
      if (p.action === 'rearm') {
        approved(p);
        return this.scheduler.reconcile(p.id, { verifiedStopped: true, reschedule: true });
      }
      throw Error('Unknown schedule action');
    });
  }

  async plugin(p) {
    return this.run('plugin', p, async () => {
      if (p.action === 'list') {
        return {
          manifest,
          items: this.plugins.list(),
          counts: this.db.prepare('SELECT stage,count FROM audit_counts ORDER BY stage').all(),
          audit: this.plugins.audit()
        };
      }
      approved(p);
      if (p.action === 'install') return this.plugins.install(manifest, { operatorApproved: true });
      if (p.action === 'enable') return this.plugins.enable(manifest.id, { operatorApproved: true, grants: manifest.capabilities });
      if (p.action === 'disable') return this.plugins.disable(manifest.id);
      throw Error('Unknown plugin action');
    });
  }

  async close() {
    this.service.stop();
    while (this.service.running) await new Promise(r => setTimeout(r, 25));
    this.scheduler.close();
    for (const [key, c] of this.clients) {
      await c.registry.stop(key.split(':').at(-1));
    }
    for (const b of this.browsers.values()) await b.browser.close();
    await this.plugins.close();
    this.db.close();
  }
}
