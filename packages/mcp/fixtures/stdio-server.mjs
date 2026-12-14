import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let phase = 'new';
for await (const line of rl) {
  const request = JSON.parse(line);
  const response = { jsonrpc: '2.0', id: request.id };
  if (request.method === 'initialize' && phase === 'new' && request.params?.protocolVersion === '2025-06-18') {
    phase = 'negotiated';
    response.result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
  } else if (request.method === 'notifications/initialized' && phase === 'negotiated' && !Object.hasOwn(request, 'id')) {
    phase = 'ready';
    continue;
  } else if (phase === 'ready' && request.method === 'tools/list') {
    response.result = { tools: [{ name: 'echo', description: 'fixture echo', inputSchema: { type: 'object' } }] };
  } else if (phase === 'ready' && request.method === 'tools/call' && request.params?.name === 'echo') {
    response.result = { content: [{ type: 'text', text: JSON.stringify(request.params.arguments) }], isError: false };
  } else {
    response.error = { code: -32600, message: 'Invalid fixture request or lifecycle' };
  }
  process.stdout.write(JSON.stringify(response) + '\n');
}
