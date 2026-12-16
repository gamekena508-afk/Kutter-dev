import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { NoniClient } from '../packages/gateway/src/engine.mjs';
import {
  ChatCompletionsAdapter,
  ResponsesAdapter,
  ModelCapabilityMatrix,
  ProviderError,
  ERROR_CODES,
  PROVIDER_LIMITS,
  deriveModelCapabilities,
  validateToolDefinitions,
  validateToolChoice,
  validateChatMessages,
  validateResponsesInput,
  executeWithProviderPolicy
} from '../packages/gateway/src/provider-adapters.mjs';

const SAMPLE_TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file from the authorized workspace',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path']
    }
  },
  {
    name: 'search_text',
    description: 'Search text inside the workspace',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    }
  }
];

function startFixtureServer(handler) {
  const server = createServer(handler);
  return {
    async start() {
      await new Promise(ok => server.listen(0, '127.0.0.1', ok));
      return 'http://127.0.0.1:' + server.address().port;
    },
    async close() {
      server.closeAllConnections();
      await new Promise(ok => server.close(ok));
    }
  };
}

test('P01 ChatCompletionsAdapter JSON: sends tools/tool_choice, accepts tool-only content:null, handles role:tool follow-up without executing tools', async () => {
  const receivedBodies = [];
  let executedOutside = 0;

  const fixture = startFixtureServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            {
              id: 'fixture/chat-tools',
              owned_by: 'fixture',
              capabilities: { tools: true, reasoning: true, thinkingFormat: 'openai', streamUsage: true }
            }
          ]
        })
      );
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      receivedBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });

      const hasToolResult = body.messages.some(m => m.role === 'tool');
      if (!hasToolResult) {
        return res.end(
          JSON.stringify({
            id: 'chatcmpl-p01-1',
            model: 'fixture/chat-tools',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_read_1',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'fixture.txt' }) }
                    },
                    {
                      id: 'call_search_2',
                      type: 'function',
                      function: { name: 'search_text', arguments: JSON.stringify({ query: 'KUTTER' }) }
                    }
                  ]
                },
                finish_reason: 'tool_calls'
              }
            ],
            usage: { prompt_tokens: 120, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 40 } }
          })
        );
      }

      return res.end(
        JSON.stringify({
          id: 'chatcmpl-p01-2',
          model: 'fixture/chat-tools',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Marker confirmed from tool output.' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 180, completion_tokens: 12 }
        })
      );
    }
    res.writeHead(404);
    res.end();
  });

  const baseUrl = await fixture.start();
  try {
    const client = new NoniClient(baseUrl);
    await client.models({ fresh: true });

    // Round 1: tool-only response with content: null
    const round1 = await client.completeTurn({
      model: 'fixture/chat-tools',
      messages: [{ role: 'user', content: 'Read fixture.txt and search KUTTER' }],
      tools: SAMPLE_TOOLS,
      toolChoice: 'auto',
      effort: 'low'
    });

    assert.equal(executedOutside, 0);
    assert.equal(round1.protocol, 'chat_completions');
    assert.equal(round1.content, null);
    assert.equal(round1.text, '');
    assert.equal(round1.finishReason, 'tool_calls');
    assert.equal(round1.invalidToolCalls, 0);
    assert.equal(round1.toolCalls.length, 2);
    assert.deepEqual(round1.toolCalls[0].arguments, { path: 'fixture.txt' });
    assert.deepEqual(round1.toolCalls[1].arguments, { query: 'KUTTER' });
    assert.equal(round1.normalizedUsage.inputTokens, 120);
    assert.equal(round1.normalizedUsage.cacheTokens, 40);
    assert.ok(Number.isFinite(round1.latencyMs) && round1.latencyMs >= 0);
    assert.equal(receivedBodies[0].tools.length, 2);
    assert.equal(receivedBodies[0].tool_choice, 'auto');
    assert.equal(receivedBodies[0].reasoning_effort, 'low');

    // Round 2: assistant+tool_calls + role:tool with tool_call_id
    const round2 = await client.completeTurn({
      model: 'fixture/chat-tools',
      messages: [
        { role: 'user', content: 'Read fixture.txt and search KUTTER' },
        {
          role: 'assistant',
          content: null,
          tool_calls: round1.toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.rawArguments }
          }))
        },
        { role: 'tool', tool_call_id: 'call_read_1', content: 'KUTTER-READ-731' },
        { role: 'tool', tool_call_id: 'call_search_2', content: '[{"path":"fixture.txt","line":1}]' }
      ],
      tools: SAMPLE_TOOLS
    });

    assert.equal(round2.finishReason, 'stop');
    assert.equal(round2.text, 'Marker confirmed from tool output.');
    assert.equal(round2.toolCalls.length, 0);
    assert.equal(receivedBodies[1].messages[2].role, 'tool');
    assert.equal(receivedBodies[1].messages[2].tool_call_id, 'call_read_1');
  } finally {
    await fixture.close();
  }
});

test('P01 ChatCompletionsAdapter SSE: assembles fragmented multi-call args by choice/index/id, detects invalid JSON, length, errors and truncated stream', async () => {
  let scenario = 'multi_tool_sse';

  const fixture = startFixtureServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.writeHead(200, { 'content-type': 'text/event-stream' });

    if (scenario === 'multi_tool_sse') {
      const chunks = [
        {
          id: 'sse-1',
          model: 'fixture/sse',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"pa' } }]
              },
              finish_reason: null
            }
          ]
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'search_text', arguments: '{"que' } }]
              },
              finish_reason: null
            }
          ]
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, function: { arguments: 'th":"a.txt"}' } },
                  { index: 1, function: { arguments: 'ry":"hello"}' } }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ]
        },
        {
          choices: [],
          usage: { prompt_tokens: 90, completion_tokens: 18, prompt_tokens_details: { cached_tokens: 30 } }
        }
      ];
      for (const c of chunks) {
        res.write('data: ' + JSON.stringify(c) + '\n\n');
      }
      return res.end('data: [DONE]\n\n');
    }

    if (scenario === 'invalid_json_args') {
      res.write(
        'data: ' +
          JSON.stringify({
            model: 'fixture/sse',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: 'call_bad', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }]
                },
                finish_reason: 'tool_calls'
              }
            ]
          }) +
          '\n\n'
      );
      return res.end('data: [DONE]\n\n');
    }

    if (scenario === 'length_finish') {
      res.write(
        'data: ' +
          JSON.stringify({
            model: 'fixture/sse',
            choices: [{ index: 0, delta: { content: 'Truncated output' }, finish_reason: 'length' }]
          }) +
          '\n\n'
      );
      return res.end('data: [DONE]\n\n');
    }

    if (scenario === 'upstream_error') {
      return res.end('data: ' + JSON.stringify({ error: { message: 'rate limit upstream' } }) + '\n\n');
    }

    if (scenario === 'incomplete_stream') {
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'Halfway' }, finish_reason: null }] }) + '\n\n');
      return res.end();
    }
  });

  const baseUrl = await fixture.start();
  const adapter = new ChatCompletionsAdapter({ baseUrl });

  try {
    // 1. Interleaved multi-call SSE fragments
    const deltas = [];
    const res1 = await adapter.complete({
      model: 'fixture/sse',
      messages: [{ role: 'user', content: 'run two tools' }],
      tools: SAMPLE_TOOLS,
      stream: true,
      onToolCallDelta: d => deltas.push(d)
    });
    assert.equal(res1.streamed, true);
    assert.equal(res1.content, null);
    assert.equal(res1.finishReason, 'tool_calls');
    assert.equal(res1.toolCalls.length, 2);
    assert.equal(res1.invalidToolCalls, 0);
    assert.equal(res1.toolCalls[0].id, 'call_a');
    assert.deepEqual(res1.toolCalls[0].arguments, { path: 'a.txt' });
    assert.equal(res1.toolCalls[1].id, 'call_b');
    assert.deepEqual(res1.toolCalls[1].arguments, { query: 'hello' });
    assert.equal(res1.normalizedUsage.cacheTokens, 30);
    assert.ok(deltas.length >= 4);
    assert.ok(res1.ttftMs !== null && res1.ttftMs >= 0);

    // 2. Malformed JSON arguments are flagged invalid at stream end, never executed
    scenario = 'invalid_json_args';
    const res2 = await adapter.complete({
      model: 'fixture/sse',
      messages: [{ role: 'user', content: 'bad json' }],
      tools: SAMPLE_TOOLS,
      stream: true
    });
    assert.equal(res2.invalidToolCalls, 1);
    assert.equal(res2.toolCalls[0].valid, false);
    assert.equal(res2.toolCalls[0].arguments, null);
    assert.match(res2.toolCalls[0].parseError, /Invalid tool call JSON/);

    // 3. finish_reason: length is preserved distinctly from stop
    scenario = 'length_finish';
    const res3 = await adapter.complete({
      model: 'fixture/sse',
      messages: [{ role: 'user', content: 'long answer' }],
      stream: true
    });
    assert.equal(res3.finishReason, 'length');
    assert.equal(res3.text, 'Truncated output');

    // 4. Upstream error chunk throws ProviderError
    scenario = 'upstream_error';
    await assert.rejects(
      () => adapter.complete({ model: 'fixture/sse', messages: [{ role: 'user', content: 'err' }], stream: true }),
      err => err instanceof ProviderError && err.code === ERROR_CODES.HTTP_ERROR && /rate limit upstream/.test(err.message)
    );

    // 5. Incomplete SSE stream throws STREAM_INCOMPLETE
    scenario = 'incomplete_stream';
    await assert.rejects(
      () => adapter.complete({ model: 'fixture/sse', messages: [{ role: 'user', content: 'cut' }], stream: true }),
      err => err instanceof ProviderError && err.code === ERROR_CODES.STREAM_INCOMPLETE
    );
  } finally {
    await fixture.close();
  }
});

test('P01 ResponsesAdapter JSON & SSE: function_call/call_id + function_call_output continuity, no format mixing, 404 -> provider_unsupported', async () => {
  const receivedBodies = [];
  let force404 = false;

  const fixture = startFixtureServer(async (req, res) => {
    if (req.url !== '/v1/responses') {
      res.writeHead(404);
      return res.end();
    }
    if (force404) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not implemented' }));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    receivedBodies.push(body);

    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ type: 'response.created', response: { id: 'resp_sse_1', model: body.model } }) + '\n\n');
      res.write(
        'data: ' +
          JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: { id: 'fc_1', type: 'function_call', call_id: 'call_resp_1', name: 'read_file', arguments: '' }
          }) +
          '\n\n'
      );
      res.write(
        'data: ' +
          JSON.stringify({
            type: 'response.function_call_arguments.delta',
            output_index: 0,
            item_id: 'fc_1',
            delta: '{"path":"re'
          }) +
          '\n\n'
      );
      res.write(
        'data: ' +
          JSON.stringify({
            type: 'response.function_call_arguments.delta',
            output_index: 0,
            item_id: 'fc_1',
            delta: 'adme.md"}'
          }) +
          '\n\n'
      );
      res.write(
        'data: ' +
          JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_sse_1',
              model: body.model,
              status: 'completed',
              usage: { input_tokens: 60, output_tokens: 15, input_tokens_details: { cached_tokens: 20 } }
            }
          }) +
          '\n\n'
      );
      return res.end();
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({
        id: 'resp_json_2',
        model: body.model,
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Responses continuation OK.' }] }],
        usage: { input_tokens: 95, output_tokens: 10 }
      })
    );
  });

  const baseUrl = await fixture.start();
  const adapter = new ResponsesAdapter({ baseUrl });
  const responsesCaps = { tools: { supported: true, source: 'advertised' }, continuation: { supported: true, protocol: 'responses', source: 'advertised' } };

  try {
    // 1. Streaming function_call
    const turn1 = await adapter.complete({
      model: 'fixture/resp',
      input: [{ role: 'user', content: 'Read readme.md' }],
      tools: SAMPLE_TOOLS,
      effort: 'medium',
      stream: true,
      routeCapabilities: responsesCaps
    });
    assert.equal(turn1.protocol, 'responses');
    assert.equal(turn1.responseId, 'resp_sse_1');
    assert.equal(turn1.finishReason, 'tool_calls');
    assert.equal(turn1.toolCalls.length, 1);
    assert.equal(turn1.toolCalls[0].callId, 'call_resp_1');
    assert.deepEqual(turn1.toolCalls[0].arguments, { path: 'readme.md' });
    assert.equal(turn1.normalizedUsage.cacheTokens, 20);
    assert.deepEqual(receivedBodies[0].reasoning, { effort: 'medium' });

    // 2. Continuation with previous_response_id + function_call_output
    const turn2 = await adapter.complete({
      model: 'fixture/resp',
      previousResponseId: turn1.responseId,
      input: [{ type: 'function_call_output', call_id: 'call_resp_1', output: '# README' }],
      tools: SAMPLE_TOOLS,
      routeCapabilities: responsesCaps
    });
    assert.equal(turn2.finishReason, 'stop');
    assert.equal(turn2.text, 'Responses continuation OK.');
    assert.equal(receivedBodies[1].previous_response_id, 'resp_sse_1');

    // 3. Continuity enforcement: function_call_output without previousResponseId or matching function_call fails
    assert.throws(
      () => validateResponsesInput([{ type: 'function_call_output', call_id: 'orphan_call', output: 'x' }]),
      err => err instanceof ProviderError && err.code === ERROR_CODES.PROTOCOL_ERROR && /continuity/.test(err.message)
    );

    // 4. Format mixing strictly rejected in both directions
    assert.throws(
      () => validateResponsesInput([{ role: 'tool', tool_call_id: 'c1', content: 'x' }]),
      err => err instanceof ProviderError && /Cannot mix Chat Completions/.test(err.message)
    );
    assert.throws(
      () => validateChatMessages([{ type: 'function_call_output', call_id: 'c1', output: 'x' }]),
      err => err instanceof ProviderError && /Cannot mix Responses API/.test(err.message)
    );

    // 5. Router returning 404 on /v1/responses reports provider_unsupported
    force404 = true;
    await assert.rejects(
      () =>
        adapter.complete({
          model: 'fixture/resp',
          input: [{ role: 'user', content: 'hi' }],
          routeCapabilities: responsesCaps
        }),
      err => err instanceof ProviderError && err.code === ERROR_CODES.PROVIDER_UNSUPPORTED && err.status === 404
    );
  } finally {
    await fixture.close();
  }
});

test('P01 schema/size limits, effort compatibility, and ModelCapabilityMatrix (WORKS textual is NEVER tool-ready)', async () => {
  // Schema validation bounds
  assert.throws(
    () => validateToolDefinitions([{ name: 'dup' }, { name: 'dup' }]),
    err => err instanceof ProviderError && err.code === ERROR_CODES.INVALID_SCHEMA
  );
  assert.throws(
    () => validateToolDefinitions([{ name: 'bad name!' }]),
    err => err instanceof ProviderError && err.code === ERROR_CODES.INVALID_SCHEMA
  );
  assert.throws(
    () => validateToolDefinitions([{ name: 'oversize', inputSchema: { type: 'object', pad: 'x'.repeat(PROVIDER_LIMITS.maxToolSchemaBytes + 10) } }]),
    err => err instanceof ProviderError && err.code === ERROR_CODES.INVALID_SCHEMA
  );
  const validTools = validateToolDefinitions(SAMPLE_TOOLS);
  assert.throws(
    () => validateToolChoice({ type: 'function', function: { name: 'nonexistent' } }, validTools),
    err => err instanceof ProviderError && err.code === ERROR_CODES.INVALID_SCHEMA
  );

  // Capability matrix: WORKS textual NEVER marks tools as ready
  const worksOnly = deriveModelCapabilities({
    id: 'cx/gpt-6-luna',
    catalogEntry: { id: 'cx/gpt-6-luna', auditStatus: 'WORKS', thinkingFormat: 'openai', effortLevelsVerified: [] },
    liveEntry: { id: 'cx/gpt-6-luna', owned_by: 'cx' }
  });
  assert.equal(worksOnly.text.supported, true);
  assert.equal(worksOnly.text.source, 'tested');
  assert.equal(worksOnly.tools.supported, null);
  assert.equal(worksOnly.tools.source, 'unknown');

  const matrix = new ModelCapabilityMatrix();
  matrix.upsertDerived('cx/gpt-6-luna', {
    catalogEntry: { id: 'cx/gpt-6-luna', auditStatus: 'WORKS' },
    liveEntry: { id: 'cx/gpt-6-luna', capabilities: { tools: true, vision: true, parallelToolCalls: true } }
  });
  // Advertised != tested
  assert.deepEqual(matrix.isToolReady('cx/gpt-6-luna'), { supported: true, source: 'advertised', ready: true, verified: false });

  // Tested observation promotes verified: true
  matrix.recordObservation('cx/gpt-6-luna', 'tools', { supported: true, source: 'tested' });
  assert.deepEqual(matrix.isToolReady('cx/gpt-6-luna'), { supported: true, source: 'tested', ready: true, verified: true });

  // Failed observation marks unsupported and blocks sending tools on adapter before any network call
  let networkTouched = false;
  matrix.recordObservation('fixture/no-tools', 'tools', { supported: false, source: 'failed', note: 'HTTP 400 tools unsupported' });
  const adapter = new ChatCompletionsAdapter({
    baseUrl: 'http://localhost',
    fetchImpl: async () => {
      networkTouched = true;
      throw new Error('should not call fetch');
    }
  });
  await assert.rejects(
    () =>
      adapter.complete({
        model: 'fixture/no-tools',
        messages: [{ role: 'user', content: 'hi' }],
        tools: SAMPLE_TOOLS,
        routeCapabilities: matrix.get('fixture/no-tools')
      }),
    err => err instanceof ProviderError && err.code === ERROR_CODES.PROVIDER_UNSUPPORTED
  );
  assert.equal(networkTouched, false);
});

test('P01 retry & fallback guardrails: no mutable retry after timeout, no silent chat/paid fallback, explicit pre-effect fallback allowed', async () => {
  // 1. Mutable call after timeout MUST NOT retry
  let mutableCalls = 0;
  await assert.rejects(
    () =>
      executeWithProviderPolicy({
        request: { model: 'm1', tools: SAMPLE_TOOLS },
        hasSideEffects: true,
        maxRetries: 2,
        invoke: async () => {
          mutableCalls++;
          throw new ProviderError(ERROR_CODES.TIMEOUT, 'timed out', { retryable: true, model: 'm1' });
        }
      }),
    err => err instanceof ProviderError && err.code === ERROR_CODES.TIMEOUT
  );
  assert.equal(mutableCalls, 1);

  // 2. Read-only call before side effects CAN retry transient timeout
  let readCalls = 0;
  const retried = await executeWithProviderPolicy({
    request: { model: 'm1', tools: SAMPLE_TOOLS },
    hasSideEffects: false,
    maxRetries: 1,
    invoke: async () => {
      readCalls++;
      if (readCalls === 1) throw new ProviderError(ERROR_CODES.TIMEOUT, 'transient timeout', { retryable: true, model: 'm1' });
      return { text: 'recovered', toolCalls: [] };
    }
  });
  assert.equal(readCalls, 2);
  assert.equal(retried.text, 'recovered');
  assert.equal(retried.usedFallback, false);

  // 3. Silent fallback to paid route is forbidden
  await assert.rejects(
    () =>
      executeWithProviderPolicy({
        request: { model: 'free/m1', tools: SAMPLE_TOOLS },
        fallback: { model: 'paid/m2', paid: true },
        hasSideEffects: false,
        invoke: async () => {
          throw new ProviderError(ERROR_CODES.HTTP_ERROR, 'HTTP 503', { retryable: false, model: 'free/m1' });
        }
      }),
    err => err instanceof ProviderError && err.code === ERROR_CODES.FALLBACK_BLOCKED && /paid/.test(err.message)
  );

  // 4. Silent fallback to plain chat (stripping tools) is forbidden
  await assert.rejects(
    () =>
      executeWithProviderPolicy({
        request: { model: 'free/m1', tools: SAMPLE_TOOLS },
        fallback: { model: 'free/m2', stripTools: true },
        hasSideEffects: false,
        invoke: async () => {
          throw new ProviderError(ERROR_CODES.PROVIDER_UNSUPPORTED, 'no tools', { retryable: false, model: 'free/m1' });
        }
      }),
    err => err instanceof ProviderError && err.code === ERROR_CODES.FALLBACK_BLOCKED && /stripping tools/.test(err.message)
  );

  // 5. Fallback blocked after side effects without reconciliation
  await assert.rejects(
    () =>
      executeWithProviderPolicy({
        request: { model: 'free/m1', tools: SAMPLE_TOOLS },
        fallback: { model: 'free/m2', paid: false },
        hasSideEffects: true,
        reconciled: false,
        invoke: async () => {
          throw new ProviderError(ERROR_CODES.HTTP_ERROR, 'HTTP 502', { retryable: false, model: 'free/m1' });
        }
      }),
    err => err instanceof ProviderError && err.code === ERROR_CODES.FALLBACK_BLOCKED && /reconciliation/.test(err.message)
  );

  // 6. Configured non-paid fallback before side effects succeeds
  const usedModels = [];
  const fbRes = await executeWithProviderPolicy({
    request: { model: 'free/m1', tools: SAMPLE_TOOLS },
    fallback: { model: 'free/m2', paid: false },
    hasSideEffects: false,
    invoke: async req => {
      usedModels.push(req.model);
      if (req.model === 'free/m1') {
        throw new ProviderError(ERROR_CODES.HTTP_ERROR, 'HTTP 503', { retryable: false, model: 'free/m1' });
      }
      return { text: 'from fallback', toolCalls: [] };
    }
  });
  assert.deepEqual(usedModels, ['free/m1', 'free/m2']);
  assert.equal(fbRes.usedFallback, true);
  assert.equal(fbRes.fallbackFrom, 'free/m1');
  assert.equal(fbRes.text, 'from fallback');
});
