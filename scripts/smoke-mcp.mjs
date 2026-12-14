import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { McpRegistry } from '../packages/mcp/src/index.mjs';

const fixture = fileURLToPath(new URL('../packages/mcp/fixtures/stdio-server.mjs', import.meta.url));
const id = 'local-smoke';
const registry = new McpRegistry({
  endpoints: [{ id, transport: 'stdio', command: process.execPath, args: [fixture] }],
  authorize: ({ endpointId, toolName }) => endpointId === id && (!toolName || toolName === 'echo'),
});

try {
  await registry.start(id);
  assert.equal((await registry.health(id)).initialized, true);
  assert.ok((await registry.listTools(id)).some(tool => tool.name === 'echo'));
  const result = await registry.callTool(id, 'echo', { message: 'Kutter OK' });
  assert.deepEqual(JSON.parse(result.content[0].text), { message: 'Kutter OK' });
} finally {
  await registry.stop(id);
}
assert.equal((await registry.health(id)).status, 'stopped');
console.log('MCP stdio: initialized, discovered echo, verified reply, stopped.');
