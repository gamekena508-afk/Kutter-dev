import assert from 'node:assert/strict';
import test from 'node:test';
import { readHttpReply } from '../packages/mcp/src/http-reply.mjs';

test('MCP SSE handles notifications, fragmented CRLF, UTF-8 and an open result stream', async () => {
  const bytes = new TextEncoder().encode(': heartbeat\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":1,"result":"olá"}\r\n\r\n');
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); },
    cancel() { cancelled = true; },
  });
  assert.equal(await readHttpReply(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), 1), 'olá');
  assert.equal(cancelled, true);
});

test('MCP HTTP requires a bounded correlated response for both supported media types', async () => {
  const response = (body, type) => new Response(body, { headers: { 'content-type': type } });
  await assert.rejects(readHttpReply(response('data: {"jsonrpc":"2.0","id":2,"result":{}}\n\n', 'text/event-stream'), 1), /envelope/);
  await assert.rejects(readHttpReply(response(': heartbeat\n\n', 'text/event-stream'), 1), /without the result/);
  await assert.rejects(readHttpReply(response('{"jsonrpc":"2.0","id":1,"result":{},"error":{}}', 'application/json'), 1), /envelope/);
  await assert.rejects(readHttpReply(response('x'.repeat(4 * 1024 * 1024 + 1), 'application/json'), 1), /too large/);
});
