import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION, validateEventDraft } from "@kutter/contracts";
import type { EventDraft, EventRecord, JsonValue } from "@kutter/contracts";

type Row = {
  sequence: number; id: string; timestamp: string; origin: string;
  correlation_id: string; workspace_id: string; project_id: string | null;
  mission_id: string | null; job_id: string | null;
  type: string; payload_json: string; idempotency_key: string | null;
};

function fromRow(row: Row): EventRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    sequence: row.sequence,
    id: row.id,
    timestamp: row.timestamp,
    origin: row.origin,
    correlationId: row.correlation_id,
    scope: {
      workspaceId: row.workspace_id,
      ...(row.project_id ? { projectId: row.project_id } : {})
    },
    type: row.type,
    payload: JSON.parse(row.payload_json) as JsonValue,
    ...(row.mission_id ? { missionId: row.mission_id } : {}),
    ...(row.job_id ? { jobId: row.job_id } : {}),
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {})
  };
}

function equivalent(a: EventDraft, b: EventRecord): boolean {
  return a.type === b.type && a.origin === b.origin &&
    a.correlationId === b.correlationId &&
    a.scope.workspaceId === b.scope.workspaceId &&
    (a.scope.projectId ?? null) === (b.scope.projectId ?? null) &&
    (a.missionId ?? null) === (b.missionId ?? null) &&
    (a.jobId ?? null) === (b.jobId ?? null) &&
    JSON.stringify(a.payload) === JSON.stringify(b.payload);
}

export class EventStore {
  private readonly db: DatabaseSync;

  private constructor(filePath: string) {
    this.db = new DatabaseSync(filePath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      // Refuse a newer database before changing its journal mode or schema.
      const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
      if (row.user_version > SCHEMA_VERSION) throw new Error("Database from a newer Kutter version");
      this.db.exec("PRAGMA foreign_keys = ON");
      // WAL allows concurrent readers; a single writer is enforced by SQLite.
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = FULL");
      this.migrate();
    } catch (cause) {
      this.db.close();
      throw cause;
    }
  }

  static open(filePath: string): EventStore {
    if (!isAbsolute(filePath)) throw new Error("SQLite path must be absolute");
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    return new EventStore(filePath);
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (row.user_version > SCHEMA_VERSION) throw new Error("Database from a newer Kutter version");
    if (row.user_version === SCHEMA_VERSION) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS events (" +
          "sequence INTEGER PRIMARY KEY AUTOINCREMENT," +
          "id TEXT NOT NULL UNIQUE," +
          "schema_version INTEGER NOT NULL," +
          "timestamp TEXT NOT NULL," +
          "origin TEXT NOT NULL," +
          "correlation_id TEXT NOT NULL," +
          "workspace_id TEXT NOT NULL," +
          "project_id TEXT," +
          "mission_id TEXT," +
          "job_id TEXT," +
          "type TEXT NOT NULL," +
          "payload_json TEXT NOT NULL CHECK (json_valid(payload_json))," +
          "idempotency_key TEXT UNIQUE" +
        ");" +
        "CREATE INDEX IF NOT EXISTS events_workspace_sequence ON events(workspace_id, sequence);" +
        "CREATE INDEX IF NOT EXISTS events_correlation ON events(correlation_id, sequence);" +
        "CREATE INDEX IF NOT EXISTS events_mission ON events(mission_id, sequence);" +
        // Empty until M16: no automatic indexing of sessions, backups or tool logs.
        "CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(" +
          "record_id UNINDEXED, scope UNINDEXED, content, tokenize='unicode61'" +
        ");" +
        "PRAGMA user_version = 1;"
      );
      this.db.exec("COMMIT");
    } catch (cause) {
      this.db.exec("ROLLBACK");
      throw cause;
    }
  }

  getSchemaVersion(): number {
    return (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  getJournalMode(): string {
    return (this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
  }

  hasFts5(): boolean {
    this.db.prepare("SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH ?").get("m01");
    return true;
  }

  private findByIdempotencyKey(key: string): EventRecord | undefined {
    const row = this.db.prepare("SELECT * FROM events WHERE idempotency_key = ?").get(key) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  private insert(draft: EventDraft): EventRecord {
    validateEventDraft(draft);
    if (draft.idempotencyKey) {
      const existing = this.findByIdempotencyKey(draft.idempotencyKey);
      if (existing) {
        if (!equivalent(draft, existing)) throw new Error("Idempotency key conflicts with a different event");
        return existing;
      }
    }
    const id = randomUUID();
    const timestamp = new Date().toISOString();
    const result = this.db.prepare(
      "INSERT INTO events (id,schema_version,timestamp,origin,correlation_id,workspace_id,project_id,mission_id,job_id,type,payload_json,idempotency_key)" +
      " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(
      id, SCHEMA_VERSION, timestamp, draft.origin, draft.correlationId,
      draft.scope.workspaceId, draft.scope.projectId ?? null, draft.missionId ?? null,
      draft.jobId ?? null, draft.type, JSON.stringify(draft.payload), draft.idempotencyKey ?? null
    );
    const row = this.db.prepare("SELECT * FROM events WHERE sequence = ?").get(result.lastInsertRowid) as Row;
    return fromRow(row);
  }

  append(event: EventDraft): EventRecord {
    const inserted = this.appendBatch([event])[0];
    if (!inserted) throw new Error("No event inserted");
    return inserted;
  }

  /** Atomic append. All validation/inserts succeed, or the whole batch rolls back. */
  appendBatch(events: readonly EventDraft[]): EventRecord[] {
    if (events.length === 0) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = events.map(event => this.insert(event));
      this.db.exec("COMMIT");
      return inserted;
    } catch (cause) {
      this.db.exec("ROLLBACK");
      throw cause;
    }
  }

  list(workspaceId: string, afterSequence = 0, limit = 100): EventRecord[] {
    if (!/^[a-zA-Z0-9][\w.:-]{0,127}$/.test(workspaceId)) throw new Error("invalid workspaceId");
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) throw new Error("invalid cursor");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("invalid limit");
    const rows = this.db.prepare(
      "SELECT * FROM events WHERE workspace_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT ?"
    ).all(workspaceId, afterSequence, limit) as Row[];
    return rows.map(fromRow);
  }

  close(): void { this.db.close(); }
}
