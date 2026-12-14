import { join, resolve } from "node:path";
import { defaultConfig, validateConfig } from "@kutter/config";
import type { KutterConfig } from "@kutter/config";
import { EventStore } from "@kutter/event-store";
import { SCHEMA_VERSION } from "@kutter/contracts";

/** Foundation only. Does not execute tools, contact models or serve a network port. */
export class HarnessFoundation {
  private constructor(
    readonly config: KutterConfig,
    readonly store: EventStore
  ) {}

  static open(repositoryRoot: string, input: unknown = defaultConfig()): HarnessFoundation {
    const config = validateConfig(input, resolve(repositoryRoot));
    const store = EventStore.open(join(config.storage.dataDir, "state.sqlite"));
    return new HarnessFoundation(config, store);
  }

  status(): {
    schemaVersion: number;
    databaseVersion: number;
    journal: string;
    engine: "unconnected";
    models: "unconnected";
    policy: "foundation-only";
    reviewer: "foundation-only";
  } {
    return {
      schemaVersion: SCHEMA_VERSION,
      databaseVersion: this.store.getSchemaVersion(),
      journal: this.store.getJournalMode(),
      engine: "unconnected",
      models: "unconnected",
      policy: "foundation-only",
      reviewer: "foundation-only"
    };
  }

  close(): void { this.store.close(); }
}
