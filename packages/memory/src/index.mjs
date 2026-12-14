import { randomUUID } from 'node:crypto';
import { identifier, openDatabase, safeText } from './storage.mjs';

const layers = new Set(['SOUL', 'USER', 'PROJECT', 'LESSONS', 'SESSION']);
const contentFields = ['text', 'source', 'confidence', 'expiresAt', 'status'];
const draftFields = [...contentFields, 'layer', 'scope', 'key', 'projectId', 'sessionId'];
const maxEntries = 10_000;
const maxBytes = 32 * 1024 * 1024;

// Every revision keeps its original bytes. A unique successor prevents branching.
const current = 'NOT EXISTS (SELECT 1 FROM entries next WHERE next.supersedes=e.id)';
const scoped = "e.projectId=? AND (e.scope='project' OR e.sessionId=?)";
const active = "e.status='active' AND (e.expiresAt IS NULL OR e.expiresAt>?)";
const fields = 'e.id,e.layer,e.scope,e.projectId,e.sessionId,e.key,e.text,e.source,e.confidence,e.status,e.expiresAt,e.createdAt,e.revision,e.supersedes';

function checkKeys(input, allowed) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !allowed.includes(key))) throw new TypeError('Unknown or invalid memory fields');
}

function scope(context) {
  if (!context?.projectId) throw new TypeError('projectId is required');
  return [identifier(context.projectId), context.sessionId == null ? null : identifier(context.sessionId)];
}

function limit(value) {
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new RangeError('Result limit must be 1..100');
  return value;
}

function validateContent(input) {
  const { confidence, status = 'active', expiresAt = null } = input;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('Invalid confidence');
  if (!['active', 'hypothesis', 'invalid'].includes(status)) throw new Error('Invalid memory status');
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) {
    throw new Error('Expiry must be a future timestamp');
  }
  return { text: safeText(input.text, 8192), source: safeText(input.source, 512), confidence, status, expiresAt };
}

export class MemoryStore {
  #db;

  static open(dataDir) { return new MemoryStore(dataDir); }

  constructor(dataDir) {
    const { db } = openDatabase(dataDir, 'memory.sqlite');
    this.#db = db;
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version !== 0 && version !== 1) throw new Error('Unsupported memory schema version');
      if (!version) this.#transaction(() => db.exec(`
        CREATE TABLE IF NOT EXISTS entries (
          id TEXT PRIMARY KEY, layer TEXT NOT NULL, scope TEXT NOT NULL, projectId TEXT NOT NULL,
          sessionId TEXT, key TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL,
          confidence REAL NOT NULL, status TEXT NOT NULL, expiresAt INTEGER, createdAt INTEGER NOT NULL,
          revision INTEGER NOT NULL, supersedes TEXT UNIQUE REFERENCES entries(id), bytes INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS entry_scope ON entries(projectId,layer,key);
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(text,content='entries',content_rowid='rowid');
        PRAGMA user_version=1;
      `));
    } catch (error) {
      db.close();
      throw error;
    }
  }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #append(entry) {
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    const usage = this.#db.prepare('SELECT count(*) AS count, coalesce(sum(bytes),0) AS bytes FROM entries').get();
    if (usage.count >= maxEntries || usage.bytes + bytes > maxBytes) throw new Error('Memory volume limit exceeded');
    const result = this.#db.prepare(`INSERT INTO entries
      (id,layer,scope,projectId,sessionId,key,text,source,confidence,status,expiresAt,createdAt,revision,supersedes,bytes)
      VALUES ($id,$layer,$scope,$projectId,$sessionId,$key,$text,$source,$confidence,$status,$expiresAt,$createdAt,$revision,$supersedes,$bytes)
    `).run({ ...entry, bytes });
    this.#db.prepare('INSERT INTO memory_fts(rowid,text) VALUES(?,?)').run(result.lastInsertRowid, entry.text);
    return entry;
  }

  write(input) {
    checkKeys(input, draftFields);
    if (input.layer === 'PROCEDURES') throw new Error('PROCEDURES require Evolution approval');
    if (!layers.has(input.layer)) throw new Error('Unknown layer');
    const [projectId, sessionId] = scope(input);
    const visibility = input.layer === 'SESSION' ? 'session' : 'project';
    if (input.scope !== undefined && input.scope !== visibility) throw new Error('Scope does not match layer');
    if (visibility === 'session' && !sessionId) throw new Error('SESSION requires sessionId');
    const key = identifier(input.key);
    const entry = { ...validateContent(input), id: randomUUID(), layer: input.layer, scope: visibility,
      projectId, sessionId, key, revision: 1, supersedes: null, createdAt: Date.now() };
    return this.#transaction(() => {
      const existing = this.#db.prepare(`SELECT e.text FROM entries e WHERE ${scoped} AND e.layer=? AND e.key=?
        AND e.status!='archived' AND ${current} LIMIT 1`).get(projectId, sessionId, entry.layer, key);
      if (existing) throw new Error(existing.text === entry.text ? 'Duplicate memory key' : 'Conflicting memory key');
      return this.#append(entry);
    });
  }

  // Audit API for the host. Includes inactive revisions and declared original status.
  inspectRevision(id, context) {
    return this.#db.prepare(`SELECT ${fields}, ${current} AS isCurrent FROM entries e
      WHERE e.id=? AND ${scoped}`).get(identifier(id), ...scope(context));
  }

  get(id, context) {
    return this.#db.prepare(`SELECT ${fields} FROM entries e WHERE e.id=? AND ${scoped}
      AND ${active} AND ${current}`).get(identifier(id), ...scope(context), Date.now());
  }

  #replace(id, context, change) {
    return this.#transaction(() => {
      const previous = this.inspectRevision(id, context);
      if (!previous?.isCurrent || previous.status === 'archived') throw new Error('Current scoped revision required');
      const { isCurrent, ...data } = previous;
      return this.#append({ ...data, ...change(data), id: randomUUID(), createdAt: Date.now(),
        supersedes: previous.id, revision: previous.revision + 1 });
    });
  }

  revise(id, patch, context) {
    checkKeys(patch, contentFields);
    if (!Object.keys(patch).length) throw new Error('Empty revision');
    return this.#replace(id, context, previous => {
      if (previous.status !== 'active' && patch.status === 'active') throw new Error('Hypothesis promotion denied');
      return validateContent({ ...previous, ...patch });
    });
  }

  archive(id, context) {
    return this.#replace(id, context, () => ({ status: 'archived' }));
  }

  #list(context, count, forOnboarding) {
    const layerFilter = forOnboarding ? "AND e.layer IN ('SOUL','USER','PROJECT')" : '';
    return this.#db.prepare(`SELECT ${fields} FROM entries e WHERE ${scoped} AND ${active} AND ${current}
      ${layerFilter} ORDER BY e.createdAt DESC,e.rowid DESC LIMIT ?`).all(...scope(context), Date.now(), limit(count));
  }

  list(context, count = 25) { return this.#list(context, count, false); }
  onboard(context, count = 12) { return this.#list(context, count, true); }

  search(query, context, count = 25) {
    const literal = '"' + safeText(query, 512).trim().replaceAll('"', '""') + '"';
    return this.#db.prepare(`SELECT ${fields} FROM memory_fts JOIN entries e ON e.rowid=memory_fts.rowid
      WHERE memory_fts MATCH ? AND ${scoped} AND ${active} AND ${current}
      ORDER BY bm25(memory_fts),e.rowid DESC LIMIT ?`).all(literal, ...scope(context), Date.now(), limit(count));
  }

  getJournalMode() { return this.#db.prepare('PRAGMA journal_mode').get().journal_mode; }
  close() { this.#db.close(); }
}
