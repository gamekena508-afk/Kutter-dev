import readline from 'node:readline';

const args = process.argv.slice(2);
const opt = name => {
  const prefix = `--${name}=`;
  const found = args.find(a => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
};

const protocol = opt('protocol') || '2026-07-28';
const enableTasks = opt('tasks') !== 'false';
const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=';

let initialized = protocol === '2026-07-28';
let catalogVersion = 1;
const tasks = new Map();
const inFlightTimers = new Map();

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendResult(id, result) {
  writeMsg({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  writeMsg({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

function sendNotification(method, params = {}) {
  writeMsg({ jsonrpc: '2.0', method, params });
}

const toolsPage1 = () => [
  {
    name: 'echo',
    description: 'Echoes arguments with structuredContent',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
  },
  {
    name: 'read_note',
    description: 'Reads synthetic note and resource reference',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'bad_schema_tool',
    description: 'Malformed schema that host must skip',
    inputSchema: { type: 'string' }
  }
];

const toolsPage2 = () => [
  {
    name: 'synthetic_screenshot',
    description: 'Returns a synthetic 1x1 PNG image',
    inputSchema: { type: 'object', properties: { label: { type: 'string' } } }
  },
  {
    name: 'slow_task',
    description: 'Slow operation (Tasks in 2026-07-28 or progress/cancel in 2025-11-25)',
    inputSchema: {
      type: 'object',
      properties: {
        delayMs: { type: 'integer' },
        requireInput: { type: 'boolean' },
        value: { type: 'string' }
      }
    }
  },
  {
    name: 'failing_tool',
    description: 'Returns MCP isError: true',
    inputSchema: { type: 'object', properties: { reason: { type: 'string' } } }
  },
  ...(catalogVersion > 1
    ? [{ name: 'dynamic_tool_v2', description: 'Added after list_changed', inputSchema: { type: 'object', properties: {} } }]
    : [])
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  if (!line.trim()) continue;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    continue;
  }
  const { id, method, params = {} } = req;

  // Notifications (no id)
  if (id === undefined) {
    if (method === 'notifications/initialized' && protocol !== '2026-07-28') {
      initialized = true;
    } else if (method === 'notifications/cancelled' && params.requestId) {
      const timer = inFlightTimers.get(params.requestId);
      if (timer) {
        clearTimeout(timer);
        inFlightTimers.delete(params.requestId);
      }
    }
    continue;
  }

  // 2026-07-28 discovery
  if (method === 'server/discover') {
    if (protocol !== '2026-07-28') {
      sendError(id, -32601, 'Unknown method server/discover');
      continue;
    }
    const caps = {
      tools: { listChanged: true },
      resources: { listChanged: true },
      prompts: { listChanged: true },
      ...(enableTasks ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {})
    };
    sendResult(id, {
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      capabilities: caps,
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'p06-stdio-fixture', version: '2.0.0' } },
      instructions: 'P06 stdio fixture server (2026-07-28)'
    });
    continue;
  }

  // 2025-11-25 initialize handshake
  if (method === 'initialize') {
    if (protocol === '2026-07-28') {
      sendError(id, -32601, 'Use server/discover for 2026-07-28');
      continue;
    }
    const caps = {
      tools: { listChanged: true },
      resources: {},
      prompts: {},
      ...(enableTasks ? { tasks: {} } : {})
    };
    sendResult(id, {
      protocolVersion: protocol,
      capabilities: caps,
      serverInfo: { name: 'p06-stdio-fixture', version: '1.5.0' }
    });
    continue;
  }

  if (!initialized) {
    sendError(id, -32002, 'Server not initialized');
    continue;
  }

  // Verify 2026-07-28 _meta discipline
  if (protocol === '2026-07-28') {
    if (params?._meta?.['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') {
      sendError(id, -32602, 'Missing 2026-07-28 protocolVersion in _meta');
      continue;
    }
  }

  if (method === 'tools/list') {
    if (!params.cursor) {
      sendResult(id, { tools: toolsPage1(), nextCursor: 'page2' });
    } else if (params.cursor === 'page2') {
      sendResult(id, { tools: toolsPage2() });
    } else {
      sendError(id, -32602, 'Invalid cursor');
    }
    continue;
  }

  if (method === 'resources/list') {
    if (!params.cursor) {
      sendResult(id, { resources: [{ uri: 'memo://alpha', name: 'Alpha Memo', mimeType: 'text/plain' }], nextCursor: 'r2' });
    } else {
      sendResult(id, { resources: [{ uri: 'memo://beta', name: 'Beta Memo', mimeType: 'text/plain' }] });
    }
    continue;
  }

  if (method === 'resources/read') {
    if (params.uri === 'memo://alpha') {
      sendResult(id, { contents: [{ uri: 'memo://alpha', mimeType: 'text/plain', text: 'ALPHA-RESOURCE-77' }] });
    } else if (params.uri === 'memo://beta') {
      sendResult(id, { contents: [{ uri: 'memo://beta', mimeType: 'text/plain', text: 'BETA-RESOURCE-88' }] });
    } else {
      sendError(id, -32002, 'Resource not found');
    }
    continue;
  }

  if (method === 'prompts/list') {
    sendResult(id, { prompts: [{ name: 'audit_hint', description: 'Returns an audit prompt' }] });
    continue;
  }

  if (method === 'prompts/get') {
    if (params.name === 'audit_hint') {
      sendResult(id, {
        description: 'Audit prompt',
        messages: [{ role: 'user', content: { type: 'text', text: `Audit target: ${params.arguments?.target || 'default'}` } }]
      });
    } else {
      sendError(id, -32602, 'Unknown prompt');
    }
    continue;
  }

  if (method === 'tasks/get') {
    const t = tasks.get(params.taskId);
    if (!t) {
      sendError(id, -32602, 'Unknown taskId');
      continue;
    }
    if (t.status === 'working' && Date.now() >= t.readyAt) {
      if (t.requireInput && !t.inputReceived) {
        t.status = 'input_required';
        t.statusMessage = 'Confirmation token required';
        t.inputRequests = { confirmToken: { type: 'string', description: 'Provide token' } };
      } else {
        t.status = 'completed';
        t.statusMessage = 'Task finished';
        t.result = {
          content: [{ type: 'text', text: `task-done:${t.value}${t.inputReceived ? ':' + t.inputReceived : ''}` }],
          structuredContent: { value: t.value, input: t.inputReceived || null },
          isError: false
        };
      }
      t.lastUpdatedAt = new Date().toISOString();
    }
    sendResult(id, protocol === '2026-07-28' ? { resultType: 'complete', task: t } : t);
    continue;
  }

  if (method === 'tasks/update') {
    const t = tasks.get(params.taskId);
    if (!t || protocol !== '2026-07-28') {
      sendError(id, -32602, 'Task update unavailable');
      continue;
    }
    t.inputReceived = params.inputResponses?.confirmToken || 'ack';
    t.status = 'working';
    t.inputRequests = undefined;
    t.readyAt = Date.now() + 20;
    t.lastUpdatedAt = new Date().toISOString();
    sendResult(id, { resultType: 'complete', task: t });
    continue;
  }

  if (method === 'tasks/result') {
    const t = tasks.get(params.taskId);
    if (!t || t.status !== 'completed') {
      sendError(id, -32602, 'Task result not ready');
      continue;
    }
    sendResult(id, t.result);
    continue;
  }

  if (method === 'tasks/cancel') {
    const t = tasks.get(params.taskId);
    if (!t) {
      sendError(id, -32602, 'Unknown taskId');
      continue;
    }
    t.status = 'cancelled';
    t.statusMessage = 'Cancelled by client';
    t.lastUpdatedAt = new Date().toISOString();
    sendResult(id, { resultType: 'complete', task: t });
    continue;
  }

  if (method === 'tools/call') {
    const name = params.name;
    const toolArgs = params.arguments || {};

    if (name === 'echo') {
      if (toolArgs.text === '__BUMP_CATALOG__') {
        catalogVersion++;
        sendNotification('notifications/tools/list_changed', {});
      }
      if (toolArgs.text === '__CRASH__') {
        process.exit(1);
      }
      sendResult(id, {
        content: [{ type: 'text', text: `echo:${toolArgs.text}` }],
        structuredContent: { echoed: toolArgs.text, protocol },
        isError: false
      });
      continue;
    }

    if (name === 'read_note') {
      sendResult(id, {
        content: [
          { type: 'text', text: `note:${toolArgs.key}` },
          { type: 'resource', resource: { uri: `memo://${toolArgs.key}`, mimeType: 'text/plain', text: `body:${toolArgs.key}` } }
        ],
        isError: false
      });
      continue;
    }

    if (name === 'synthetic_screenshot') {
      sendResult(id, {
        content: [
          { type: 'text', text: `captured:${toolArgs.label || 'frame'}` },
          { type: 'image', mimeType: 'image/png', data: ONE_PIXEL_PNG }
        ],
        isError: false
      });
      continue;
    }

    if (name === 'failing_tool') {
      sendResult(id, {
        content: [{ type: 'text', text: `mcp-failure:${toolArgs.reason || 'err'}` }],
        isError: true
      });
      continue;
    }

    if (name === 'slow_task') {
      const delayMs = Math.max(20, Math.min(5000, Number(toolArgs.delayMs) || 60));
      const value = String(toolArgs.value || 'ok');

      if (protocol === '2026-07-28' && enableTasks) {
        const taskId = `task_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
        const now = new Date().toISOString();
        const task = {
          taskId,
          status: 'working',
          statusMessage: 'Processing async task',
          pollIntervalMs: 25,
          ttlMs: 30000,
          createdAt: now,
          lastUpdatedAt: now,
          readyAt: Date.now() + delayMs,
          requireInput: toolArgs.requireInput === true,
          inputReceived: null,
          value
        };
        tasks.set(taskId, task);
        sendResult(id, { resultType: 'task', task });
        continue;
      }

      if (protocol === '2025-11-25' && enableTasks) {
        const taskId = `task25_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
        const task = {
          taskId,
          status: 'working',
          pollInterval: 25,
          readyAt: Date.now() + delayMs,
          requireInput: false,
          value
        };
        tasks.set(taskId, task);
        sendResult(id, { task });
        continue;
      }

      // Non-task async execution with progress + log notifications
      const progressToken = params?._meta?.progressToken;
      sendNotification('notifications/message', { level: 'info', data: `starting slow_task:${value}` });
      if (progressToken) {
        sendNotification('notifications/progress', { progressToken, progress: 50, total: 100 });
      }
      const timer = setTimeout(() => {
        inFlightTimers.delete(id);
        if (progressToken) {
          sendNotification('notifications/progress', { progressToken, progress: 100, total: 100 });
        }
        sendResult(id, {
          content: [{ type: 'text', text: `async-done:${value}` }],
          structuredContent: { value, mode: 'local-async' },
          isError: false
        });
      }, delayMs);
      inFlightTimers.set(id, timer);
      continue;
    }

    sendError(id, -32601, `Unknown tool: ${name}`);
    continue;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}
