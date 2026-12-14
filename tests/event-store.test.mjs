import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EventStore } from "@kutter/event-store";
import { validateEventDraft } from "@kutter/contracts";

const fixture = (extra = {}) => ({
  type: "mission.planned",
  origin: "m01-fixture",
  correlationId: "corr-01",
  scope: { workspaceId: "workspace-a", projectId: "project-a" },
  missionId: "mission-a",
  payload: { accepted: true, summary: "synthetic" },
  ...extra
});
const freshPath = () => join(mkdtempSync(join(tmpdir(), "kutter-m01-sqlite-")), "state.sqlite");

test("real SQLite: v1 migration, WAL and FTS5 are usable", () => {
  const store = EventStore.open(freshPath());
  try {
    assert.equal(store.getSchemaVersion(), 1);
    assert.equal(store.getJournalMode(), "wal");
    assert.equal(store.hasFts5(), true);
  } finally { store.close(); }
});

test("events survive close/reopen and keep correlation, origin, payload and order", () => {
  const file = freshPath();
  let store = EventStore.open(file);
  const first = store.append(fixture());
  const second = store.append(fixture({type:"job.ready",jobId:"job-a",payload:{status:"ready"}}));
  assert.equal(first.sequence + 1, second.sequence);
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  assert.equal(first.schemaVersion, 1);
  store.close();
  store = EventStore.open(file);
  try {
    const rows = store.list("workspace-a");
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.type), ["mission.planned","job.ready"]);
    assert.equal(rows[0].origin, "m01-fixture");
    assert.equal(rows[0].correlationId, "corr-01");
    assert.equal(rows[0].scope.projectId, "project-a");
    assert.deepEqual(rows[0].payload, { accepted:true, summary:"synthetic" });
    assert.equal(rows[1].jobId, "job-a");
  } finally { store.close(); }
});

test("appendBatch is fully transactional even when second event is rejected", () => {
  const store = EventStore.open(freshPath());
  try {
    assert.throws(
      () => store.appendBatch([
        fixture(),
        fixture({type:"job.ready",payload:{nested:{apiKey:"redacted-fixture"}}})
      ]),
      /prohibited key/
    );
    assert.deepEqual(store.list("workspace-a"), []);
  } finally { store.close(); }
});

test("idempotency replays safely and conflicts are rejected", () => {
  const store = EventStore.open(freshPath());
  try {
    const sample = fixture({idempotencyKey:"request-123"});
    const first = store.append(sample);
    const second = store.append(sample);
    assert.deepEqual(second, first);
    assert.equal(store.list("workspace-a").length, 1);
    assert.throws(
      () => store.append(fixture({idempotencyKey:"request-123",payload:{accepted:false}})),
      /conflicts/
    );
    assert.equal(store.list("workspace-a").length, 1);
  } finally { store.close(); }
});

test("workspace isolation, cursor and limit are enforced", () => {
  const store = EventStore.open(freshPath());
  try {
    const first = store.append(fixture({scope:{workspaceId:"workspace-a"}}));
    store.append(fixture({scope:{workspaceId:"workspace-b"}}));
    const third = store.append(fixture({scope:{workspaceId:"workspace-a"},type:"job.ready"}));
    assert.deepEqual(store.list("workspace-a",first.sequence,1).map(e=>e.id),[third.id]);
    assert.equal(store.list("workspace-b").length, 1);
    assert.throws(()=>store.list("workspace-a",0,999),/limit/);
    assert.throws(()=>store.list("workspace-a",-1),/cursor/);
  } finally { store.close(); }
});

test("untrusted events reject sensitive keys, non-JSON, cyclic payload and overlarge data", () => {
  assert.throws(()=>validateEventDraft(fixture({payload:{auth:{password:"placeholder"}}})),/prohibited/);
  assert.throws(()=>validateEventDraft(fixture({payload:{n:Number.NaN}})),/non-JSON/);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(()=>validateEventDraft(fixture({payload:cyclic})),/cyclic/);
  assert.throws(()=>validateEventDraft(fixture({payload:{message:"x".repeat(66000)}})),/64 KiB/);
  assert.throws(()=>validateEventDraft(fixture({type:"INVALID TYPE"})),/event type/);
});

test("future database migration fails closed", () => {
  const file = freshPath();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version = 999");
  db.close();
  assert.throws(()=>EventStore.open(file),/newer Kutter/);
});
