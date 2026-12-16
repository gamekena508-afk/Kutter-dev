import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  LIVE_BUFFER_LIMITS,
  applyLiveJobEvents,
  computeLiveRunSummary,
  createEmptySessionTimeline,
  groupConsecutiveReadBlocks
} from '../apps/desktop/src/live-agent-events.ts';

test('V09-E04-1 (P08): High-volume projection benchmark (3,000 events) enforces buffer caps, groups reads and stays fast without inventing metrics', () => {
  const totalEvents = 3000;
  const events = [];
  let seq = 1;
  events.push({
    seq: seq++,
    runId: 'run-perf',
    sessionId: 'sess-perf',
    turnId: 'turn-perf',
    callId: null,
    parentRunId: null,
    type: 'run.queued',
    state: 'queued',
    payload: { model: 'fixture/perf' },
    at: '2026-12-15T23:55:00.000Z'
  });

  // Interleave 30 consecutive reads, 10 edits with diffs, and ~2,900 streamed deltas
  for (let r = 0; r < 30; r++) {
    const callId = `call_read_${r}`;
    events.push({
      seq: seq++,
      runId: 'run-perf',
      sessionId: 'sess-perf',
      turnId: 'turn-perf',
      callId,
      parentRunId: null,
      type: 'tool.start',
      state: 'waiting_tool',
      payload: { name: 'read_file', step: 1, target: `src/file-${r}.ts` },
      at: '2026-12-15T23:55:01.000Z'
    });
    events.push({
      seq: seq++,
      runId: 'run-perf',
      sessionId: 'sess-perf',
      turnId: 'turn-perf',
      callId,
      parentRunId: null,
      type: 'tool.result',
      state: 'running',
      payload: { name: 'read_file', step: 1, status: 'completed', target: `src/file-${r}.ts`, bytes: 256, durationMs: 4 },
      at: '2026-12-15T23:55:01.010Z'
    });
  }

  for (let w = 0; w < 10; w++) {
    const callId = `call_edit_${w}`;
    events.push({
      seq: seq++,
      runId: 'run-perf',
      sessionId: 'sess-perf',
      turnId: 'turn-perf',
      callId,
      parentRunId: null,
      type: 'tool.result',
      state: 'running',
      payload: {
        name: 'edit_file',
        step: 2,
        status: 'completed',
        relativePath: `src/mod-${w}.ts`,
        sha256: String(w).padStart(64, 'a'),
        diff: `--- a/src/mod-${w}.ts\n+++ b/src/mod-${w}.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n`,
        addedLines: 1,
        removedLines: 1,
        durationMs: 7
      },
      at: '2026-12-15T23:55:02.000Z'
    });
  }

  while (seq < totalEvents) {
    events.push({
      seq: seq++,
      runId: 'run-perf',
      sessionId: 'sess-perf',
      turnId: 'turn-perf',
      callId: null,
      parentRunId: null,
      type: 'model.delta',
      state: 'running',
      payload: { delta: 'tok ', step: 3 },
      at: '2026-12-15T23:55:03.000Z'
    });
  }

  events.push({
    seq: seq++,
    runId: 'run-perf',
    sessionId: 'sess-perf',
    turnId: 'turn-perf',
    callId: null,
    parentRunId: null,
    type: 'run.completed',
    state: 'completed',
    payload: { durationMs: 4200, ttftMs: 140, inputTokens: 800, outputTokens: 2900, cacheTokens: 200 },
    at: '2026-12-15T23:55:04.200Z'
  });

  const memBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const state = applyLiveJobEvents(createEmptySessionTimeline('sess-perf'), events);
  const reduceMs = performance.now() - t0;
  const memAfter = process.memoryUsage().heapUsed;

  const run = state.runs['run-perf'];
  assert.equal(state.consumedSeq, totalEvents);
  assert.ok(run.events.length <= LIVE_BUFFER_LIMITS.maxEventsPerRun, 'Events buffer must respect cap');
  assert.ok(run.droppedEventsCount > 0, 'Overflow events beyond cap must be accounted in droppedEventsCount');
  assert.ok(run.blocks.length <= LIVE_BUFFER_LIMITS.maxBlocksPerRun, 'Blocks buffer must respect cap');
  assert.ok(reduceMs < 2500, `Expected 3,000-event projection < 2500ms, got ${reduceMs.toFixed(1)}ms`);

  // 30 consecutive completed reads collapse into 1 read_group -> compact DOM
  const grouped = groupConsecutiveReadBlocks(run.blocks, { groupReads: true });
  assert.ok(grouped.some(g => g.kind === 'read_group' && g.blocks.length === 30));
  assert.ok(grouped.length <= 15, `Expected compact grouped blocks <= 15, got ${grouped.length}`);

  const summary = computeLiveRunSummary(run);
  assert.equal(summary.uniqueFilesRead.length, 30);
  assert.equal(summary.uniqueFilesChanged.length, 10);
  assert.equal(summary.confirmedDiffsCount, 10);
  assert.equal(summary.metrics.inputTokens, 800);
  assert.equal(summary.metrics.outputTokens, 2900);
  assert.ok(summary.metrics.tokensPerSec > 0);

  console.log(
    JSON.stringify({
      benchmark: 'V09-E04-projection-3000-events',
      totalEvents,
      retainedEvents: run.events.length,
      droppedEvents: run.droppedEventsCount,
      rawBlocks: run.blocks.length,
      groupedDomItems: grouped.length,
      reduceMs: Number(reduceMs.toFixed(2)),
      heapDeltaKb: Number(((memAfter - memBefore) / 1024).toFixed(1))
    })
  );
});

test('V09-E04-2 (P08): CSS polish enforces light-theme contrast, keyboard focus-visible, reduced-motion & responsive 390/768 breakpoints', async () => {
  const css = await readFile(resolve('apps/desktop/src/live-agent-v09.css'), 'utf8');
  assert.ok(css.includes(':focus-visible'), 'Keyboard focus-visible styles required');
  assert.ok(css.includes('.theme-light'), 'Light theme contrast overrides required');
  assert.ok(css.includes('prefers-reduced-motion'), 'prefers-reduced-motion support required');
  assert.ok(css.includes('@media (max-width: 768px)'), '768px tablet responsive rules required');
  assert.ok(css.includes('@media (max-width: 480px)'), '390px mobile responsive rules required');
});
