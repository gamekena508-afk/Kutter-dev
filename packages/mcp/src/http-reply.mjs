const byteLimit = 4 * 1024 * 1024;

function resultFor(message, id) {
  if (!message || message.jsonrpc !== '2.0' || message.id !== id ||
      Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) {
    throw new Error('Invalid MCP HTTP response envelope');
  }
  if (Object.hasOwn(message, 'error')) {
    const code = message.error?.code ?? 'unknown';
    const detail = typeof message.error?.message === 'string' && message.error.message ? `: ${message.error.message}` : '';
    const err = new Error(`MCP error ${code}${detail}`);
    err.mcpCode = code;
    err.mcpData = message.error?.data;
    throw err;
  }
  return message.result;
}

/**
 * Parse a Streamable HTTP POST response (application/json or text/event-stream).
 * Emits any server-to-client notifications arriving on the stream via `onNotification`,
 * and returns immediately when the correlated JSON-RPC response arrives.
 */
export async function readHttpReply(response, id, { onNotification = null } = {}) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!['application/json', 'text/event-stream'].includes(type) || !response.body) {
    await response.body?.cancel();
    throw new Error('Unsupported MCP HTTP response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let pending = '';
  let scan = 0;
  let data = [];
  let event = '';
  let eof = false;
  try {
    while (!eof) {
      const { value, done } = await reader.read();
      eof = done;
      bytes += value?.byteLength ?? 0;
      if (bytes > byteLimit) throw new Error('MCP HTTP response too large');
      pending += decoder.decode(value, { stream: !done });
      if (type === 'application/json') continue;
      let offset = 0;
      for (; scan < pending.length; scan++) {
        const i = scan;
        if (pending[i] !== '\n' && pending[i] !== '\r') continue;
        if (pending[i] === '\r' && i === pending.length - 1 && !done) break;
        const line = pending.slice(offset, i);
        if (pending[i] === '\r' && pending[i + 1] === '\n') scan++;
        offset = scan + 1;
        if (!line) {
          if (data.length && (!event || event === 'message')) {
            const message = JSON.parse(data.join('\n'));
            if (message?.jsonrpc === '2.0' && typeof message.method === 'string' && !Object.hasOwn(message, 'id')) {
              try { onNotification?.(message); } catch {}
            } else {
              return resultFor(message, id);
            }
          }
          data = [];
          event = '';
        } else {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const fieldValue = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'data') data.push(fieldValue);
          if (field === 'event') event = fieldValue;
        }
      }
      pending = pending.slice(offset);
      scan -= offset;
    }
    if (type === 'application/json') return resultFor(JSON.parse(pending), id);
    throw new Error('MCP event stream ended without the result');
  } finally {
    if (!eof) await reader.cancel();
    reader.releaseLock();
  }
}
