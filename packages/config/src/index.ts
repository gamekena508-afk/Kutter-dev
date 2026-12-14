import { Ajv } from "ajv";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

export interface KutterConfig {
  schemaVersion: 1;
  storage: { dataDir: string };
  transport: { kind: "private-ipc"; authenticated: true };
  engine: { primary: "opencode"; autoStart: false };
  models: { source: "noni"; baseUrl: string; autoConnect: false; paidInference: false };
  permissions: { default: "ask"; allowShell: false };
  memory: { indexLegacy: false; autoPromote: false };
  telemetry: { external: false };
  limits: { concurrentJobs: number };
}

/** JSON Schema is exported from compiled code for inspection by any UI/CLI client. */
export const KUTTER_CONFIG_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  $id: "https://kutter.local/schema/config/v1",
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "storage", "transport", "engine", "models", "permissions", "memory", "telemetry", "limits"],
  properties: {
    schemaVersion: { const: 1 },
    storage: {
      type: "object", additionalProperties: false, required: ["dataDir"],
      properties: { dataDir: { type: "string", minLength: 1 } }
    },
    transport: {
      type: "object", additionalProperties: false, required: ["kind", "authenticated"],
      properties: { kind: { const: "private-ipc" }, authenticated: { const: true } }
    },
    engine: {
      type: "object", additionalProperties: false, required: ["primary", "autoStart"],
      properties: { primary: { const: "opencode" }, autoStart: { const: false } }
    },
    models: {
      type: "object", additionalProperties: false,
      required: ["source", "baseUrl", "autoConnect", "paidInference"],
      properties: {
        source: { const: "noni" },
        baseUrl: { type: "string", pattern: "^http://127\\.0\\.0\\.1:[0-9]{1,5}$" },
        autoConnect: { const: false },
        paidInference: { const: false }
      }
    },
    permissions: {
      type: "object", additionalProperties: false, required: ["default", "allowShell"],
      properties: { default: { const: "ask" }, allowShell: { const: false } }
    },
    memory: {
      type: "object", additionalProperties: false, required: ["indexLegacy", "autoPromote"],
      properties: { indexLegacy: { const: false }, autoPromote: { const: false } }
    },
    telemetry: {
      type: "object", additionalProperties: false, required: ["external"],
      properties: { external: { const: false } }
    },
    limits: {
      type: "object", additionalProperties: false, required: ["concurrentJobs"],
      properties: { concurrentJobs: { type: "integer", minimum: 1, maximum: 4 } }
    }
  }
} as const;

const validator = new Ajv({ allErrors: true }).compile(KUTTER_CONFIG_SCHEMA);

export function defaultDataDir(): string {
  const parent = process.platform === "win32"
    ? (process.env.LOCALAPPDATA ?? resolve(homedir(), "AppData", "Local"))
    : (process.env.XDG_DATA_HOME ?? resolve(homedir(), ".local", "share"));
  return resolve(parent, "KutterDev");
}

export function defaultConfig(dataDir = defaultDataDir()): KutterConfig {
  return {
    schemaVersion: 1,
    storage: { dataDir },
    transport: { kind: "private-ipc", authenticated: true },
    engine: { primary: "opencode", autoStart: false },
    models: { source: "noni", baseUrl: "http://127.0.0.1:20127", autoConnect: false, paidInference: false },
    permissions: { default: "ask", allowShell: false },
    memory: { indexLegacy: false, autoPromote: false },
    telemetry: { external: false },
    limits: { concurrentJobs: 1 }
  };
}

/** Static path gate for M01. M06 will add realpath/junction checking and a full policy engine. */
export function validateConfig(input: unknown, repositoryRoot: string): KutterConfig {
  if (!validator(input)) {
    throw new Error("Invalid Kutter config: " + (validator.errors ?? []).map((e: { instancePath: string; message?: string }) => e.instancePath + " " + e.message).join("; "));
  }
  const config = input as KutterConfig;
  const dataDir = config.storage.dataDir;
  if (!isAbsolute(dataDir)) throw new Error("dataDir must be absolute");
  const repo = resolve(repositoryRoot);
  const data = resolve(dataDir);
  const canon = (value: string) => process.platform === "win32" ? value.toLocaleLowerCase("en-US") : value;
  const rel = relative(canon(repo), canon(data));
  if (rel === "" || (rel !== ".." && !rel.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) && !isAbsolute(rel))) {
    throw new Error("dataDir must not be inside the repository");
  }
  const port = new URL(config.models.baseUrl).port;
  if (Number(port) > 65535 || Number(port) < 1) throw new Error("invalid local model gateway port");
  return config;
}
