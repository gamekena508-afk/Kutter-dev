import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '../packages/memory/src/index.mjs';

const alpha = { projectId: 'alpha', sessionId: 'session-1' };
const later = { ...alpha, sessionId: 'session-2' };
const beta = { ...alpha, projectId: 'beta' };
const fact = (patch = {}) => ({ ...alpha, layer: 'PROJECT', key: 'import-format',
  text: 'Use semicolon delimiters', source: 'fixture-operator', confidence: 1, ...patch });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kutter-learning-'));
  const store = new MemoryStore(dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('WAL and FTS5 retain curated facts and provenance across fresh sessions', t => {
  const { dir, store } = fixture(t);
  fs.writeFileSync(path.join(dir, 'history.txt'), 'unselected legacy material');
  const saved = store.write(fact());
  const newSession = MemoryStore.open(dir);
  try {
    assert.equal(newSession.getJournalMode(), 'wal');
    const [entry] = newSession.search('semicolon delimiters', later);
    assert.equal(entry.id, saved.id);
    assert.equal(entry.source, 'fixture-operator');
    assert.equal(entry.sessionId, alpha.sessionId);
    assert.equal(entry.confidence, 1);
    assert.deepEqual(newSession.onboard(later).map(r => r.id), [saved.id]);
    assert.deepEqual(newSession.search('legacy', later), []);
  } finally { newSession.close(); }
});

test('a correction replaces only the current scoped revision and archive retains its lineage', t => {
  const { store } = fixture(t);
  const old = store.write(fact());
  const corrected = store.revise(old.id, { text: 'Use tab delimiters', source: 'operator-correction' }, later);
  assert.equal(corrected.revision, 2);
  assert.equal(corrected.supersedes, old.id);
  assert.equal(store.get(old.id, later), undefined);
  assert.equal(store.inspectRevision(old.id, later).text, old.text);
  assert.deepEqual(store.search('semicolon', later), []);
  assert.equal(store.search('tab', later)[0].id, corrected.id);
  assert.throws(() => store.revise(old.id, { text: 'stale write' }, later), /current/i);
  assert.throws(() => store.archive(old.id, later), /current/i);
  const archived = store.archive(corrected.id, later);
  assert.equal(archived.revision, 3);
  assert.equal(archived.supersedes, corrected.id);
  assert.equal(archived.status, 'archived');
  assert.deepEqual(store.list(later), []);
});

test('duplicate and conflicting writes fail atomically, including quota failure during correction', t => {
  const { dir, store } = fixture(t);
  const saved = store.write(fact());
  assert.throws(() => store.write(fact({ ...later })), /duplicate/i);
  assert.throws(() => store.write(fact({ text: 'Use commas' })), /conflict/i);
  assert.throws(() => store.revise(saved.id, { projectId: 'beta' }, alpha), /fields/i);
  const fixtureDb = new DatabaseSync(path.join(dir, 'memory.sqlite'));
  try { fixtureDb.prepare('UPDATE entries SET bytes=? WHERE id=?').run(32 * 1024 * 1024, saved.id); }
  finally { fixtureDb.close(); }
  assert.throws(() => store.revise(saved.id, { text: 'Over quota' }, alpha), /volume/i);
  assert.equal(store.get(saved.id, later).revision, 1);
});

test('project boundaries precede ranking and limit, session entries require both identifiers', t => {
  const { store } = fixture(t);
  for (const layer of ['SOUL', 'USER', 'PROJECT', 'LESSONS', 'SESSION']) {
    store.write(fact({ layer }));
  }
  const foreign = store.write(fact({ ...beta, layer: 'SESSION' }));
  assert.deepEqual(store.list(later).map(r => r.layer).sort(), ['LESSONS','PROJECT','SOUL','USER']);
  assert.deepEqual(store.onboard(later).map(r => r.layer).sort(), ['PROJECT','SOUL','USER']);
  assert.equal(store.search('semicolon', alpha, 1)[0].projectId, 'alpha');
  assert.deepEqual(store.search('semicolon', beta).map(r => r.id), [foreign.id]);
  assert.equal(store.inspectRevision(foreign.id, alpha), undefined);
  assert.throws(() => store.archive(foreign.id, alpha), /scoped/i);
  assert.throws(() => store.write(fact({ scope: 'global' })), /scope/i);
  assert.throws(() => store.write(fact({ layer: 'SESSION', sessionId: null })), /sessionId/);
  assert.throws(() => store.list({ sessionId: alpha.sessionId }), /projectId/);
  assert.equal(new Set(store.search('semicolon', alpha).map(r => r.layer)).size, 5);
});

test('expired, invalid and hypothetical statements stay out of all active retrieval', t => {
  const { store } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const expired = store.write(fact({ expiresAt: Date.now() + 100 }));
  t.mock.timers.tick(101);
  assert.equal(store.archive(expired.id, alpha).status, 'archived');
  for (const status of ['hypothesis','invalid']) {
    const hidden = store.write(fact({ key: status, status }));
    assert.equal(store.get(hidden.id, alpha), undefined);
    assert.throws(() => store.revise(hidden.id, { status: 'active' }, alpha), /promotion/i);
    assert.deepEqual(store.search('semicolon', alpha), []);
    assert.deepEqual(store.onboard(alpha), []);
    assert.equal(store.archive(hidden.id, alpha).status, 'archived');
  }
});

test('credential-shaped input, oversized text, permission fields and raw operators are rejected or literal', t => {
  const { store } = fixture(t);
  for (const name of ['text','source','key','projectId','sessionId']) {
    assert.throws(() => store.write(fact({ [name]: 'api_key=fixture-value' })), /secret|credential/i);
  }
  for (const value of ['Authorization: Basic Zml4dHVyZQ==', '-----BEGIN ' + 'PRIVATE KEY-----', '--access-token fixture']) {
    assert.throws(() => store.write(fact({ text: value })), /credential/i);
  }
  assert.throws(() => store.write(fact({ permissions: 'allow' })), /fields/i);
  assert.throws(() => store.write(fact({ layer: 'PROCEDURES' })), /approval/i);
  assert.throws(() => store.write(fact({ text: 'é'.repeat(4097) })), /byte/i);
  assert.deepEqual(store.list(alpha), []);
  const entry = store.write(fact());
  for (const query of ['semicolon OR unknown', '" OR "semicolon', "x' UNION SELECT 1 --", 'text:semicolon*']) {
    assert.deepEqual(store.search(query, alpha), []);
  }
  assert.throws(() => store.search('semicolon', alpha, 101), /limit/i);
  assert.equal(store.get(entry.id, alpha).status, 'active');
  assert.equal(store.db, undefined);
});

test('storage rejects repository paths, linked directories, database aliases and SQLite sidecar links', t => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kutter-paths-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const fakeRepo = path.join(outside, 'checkout');
  fs.mkdirSync(fakeRepo);
  fs.writeFileSync(path.join(fakeRepo, '.git'), 'gitdir: synthetic');
  const untouched = path.join(fakeRepo, 'new-data');
  assert.throws(() => MemoryStore.open(untouched), /repository/i);
  assert.equal(fs.existsSync(untouched), false);
  assert.throws(() => MemoryStore.open(path.resolve(import.meta.dirname, '..')), /workspace|repository/i);
  assert.throws(() => MemoryStore.open(path.join(outside, '.git')), /path/i);
  assert.throws(() => MemoryStore.open('relative'), /absolute/i);

  const target = path.join(outside, 'target');
  const alias = path.join(outside, 'alias');
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => MemoryStore.open(path.join(alias, 'data')), /link|canonical/i);
  assert.equal(fs.existsSync(path.join(target, 'data')), false);

  const sentinel = path.join(target, 'sentinel');
  fs.writeFileSync(sentinel, 'fixture');
  for (const name of ['memory.sqlite', 'memory.sqlite-wal', 'memory.sqlite-shm', 'memory.sqlite-journal']) {
    const dir = fs.mkdtempSync(path.join(outside, 'case-'));
    fs.linkSync(sentinel, path.join(dir, name));
    assert.throws(() => MemoryStore.open(dir), /unsafe|link/i);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'fixture');
  }
});
