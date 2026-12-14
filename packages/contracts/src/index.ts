/** Contracts are deliberately engine-neutral; implementing these ports belongs to later missions. */
export const SCHEMA_VERSION = 1 as const;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type MissionState = "intake" | "planning" | "ready" | "running" | "reviewing" |
  "acceptance" | "delivered" | "waiting_approval" | "blocked" | "cancelled" | "failed";
export type JobState = "pending" | "ready" | "running" | "reviewing" | "accepted" |
  "blocked" | "cancelled" | "failed";
export type AccessDecision = "allow" | "ask" | "deny";
export type ModelApproval = "candidate" | "approved" | "offline" | "stale";

export interface Scope {
  workspaceId: string;
  projectId?: string;
}

export interface EventDraft {
  type: string;
  origin: string;
  correlationId: string;
  scope: Scope;
  payload: JsonValue;
  missionId?: string;
  jobId?: string;
  idempotencyKey?: string;
}

export interface EventRecord extends EventDraft {
  schemaVersion: typeof SCHEMA_VERSION;
  sequence: number;
  id: string;
  timestamp: string;
}

export interface Mission {
  id: string;
  workspaceId: string;
  state: MissionState;
  objective: string;
  acceptedCriteria: readonly string[];
  createdAt: string;
}

export interface Job {
  id: string;
  missionId: string;
  workdir: string;
  state: JobState;
  dependsOn: readonly string[];
  criteria: readonly string[];
}

export interface Evidence {
  id: string;
  jobId: string;
  artifactPath: string;
  sha256: string;
  observedAt: string;
  verifiedBy: string;
}

export interface ReviewCriterion {
  id: string;
  required: boolean;
  description: string;
}
export interface ReviewFinding {
  criterionId: string;
  passed: boolean;
  evidenceIds: readonly string[];
  explanation: string;
}
export interface Review {
  id: string;
  jobId: string;
  reviewerId: string;
  reviewerIndependent: boolean;
  findings: readonly ReviewFinding[];
}
export interface Approval {
  id: string;
  scope: Scope;
  actorId: string;
  action: string;
  issuedByTrustedChannel: boolean;
  expiresAt: string;
}
export interface ModelRoute {
  provider: string;
  modelId: string;
  approval: ModelApproval;
  verifiedAt?: string;
  capabilities: readonly string[];
}
export interface MemoryEntry {
  id: string;
  scope: Scope;
  sourceEventId: string;
  status: "hypothesis" | "validated" | "deprecated";
  lastVerifiedAt?: string;
}
export interface AdapterCapabilities {
  start: boolean;
  status: boolean;
  events: boolean;
  cancel: boolean;
  result: boolean;
  health: boolean;
  resume: boolean;
}
export interface JobStartRequest {
  job: Job;
  permissions: readonly string[];
  model?: ModelRoute;
  effort?: string;
}
export interface EngineAdapter {
  readonly capabilities: AdapterCapabilities;
  start(request: JobStartRequest): Promise<{ handle: string }>;
  status(handle: string): Promise<JobState>;
  events(handle: string): AsyncIterable<EventRecord>;
  cancel(handle: string): Promise<boolean>;
  result(handle: string): Promise<{ evidence: Evidence[]; status: JobState }>;
  health(): Promise<{ available: boolean; details: string }>;
}
export interface ModelCatalogPort {
  list(): Promise<readonly ModelRoute[]>;
  health(): Promise<{ available: boolean; details: string }>;
}
export interface ReviewPacket {
  job: Job;
  criteria: readonly ReviewCriterion[];
  evidence: readonly Evidence[];
  references: readonly string[];
  /** The executor's self-review is intentionally absent. */
}

const forbiddenKey = /^(?:password|secret|secrets|credentials?|authorization|cookie|cookies|api[-_]?key|private[-_]?key|access[-_]?token|refresh[-_]?token|bearer|client[-_]?secret)$/i;
const safeIdentifier = /^[a-zA-Z0-9][\w.:-]{0,127}$/;
const eventName = /^[a-z][a-z0-9_.:-]{0,95}$/;

function assertJson(value: unknown, depth = 0, seen = new WeakSet<object>()): void {
  if (depth > 16) throw new Error("event payload exceeds depth limit");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object") throw new Error("non-JSON value in event payload");
  if (seen.has(value)) throw new Error("cyclic event payload");
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJson(item, depth + 1, seen);
  } else {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error("non-plain object in event payload");
    for (const [key, item] of Object.entries(value)) {
      if (forbiddenKey.test(key) || ["__proto__", "prototype", "constructor"].includes(key)) {
        throw new Error("event payload contains prohibited key: " + key);
      }
      assertJson(item, depth + 1, seen);
    }
  }
  seen.delete(value);
}
export function validateEventDraft(event: EventDraft): void {
  if (!event || typeof event !== "object" || !event.scope || typeof event.scope !== "object") throw new Error("invalid event scope");
  if (!eventName.test(event.type)) throw new Error("invalid event type");
  for (const [label, value] of [
    ["origin", event.origin], ["correlationId", event.correlationId],
    ["workspaceId", event.scope?.workspaceId],
  ] as const) {
    if (typeof value !== "string" || !safeIdentifier.test(value)) throw new Error("invalid " + label);
  }
  for (const optional of [event.missionId, event.jobId, event.scope.projectId, event.idempotencyKey]) {
    if (optional !== undefined && !safeIdentifier.test(optional)) throw new Error("invalid optional event identifier");
  }
  assertJson(event.payload);
  const bytes = Buffer.byteLength(JSON.stringify(event.payload), "utf8");
  if (bytes > 65536) throw new Error("event payload exceeds 64 KiB");
}
