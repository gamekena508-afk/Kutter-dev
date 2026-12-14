#!/usr/bin/env node
import { resolve } from "node:path";
import { planMigration } from "./index.mjs";

const categories = ["skills", "agents", "rules", "mcp"];
const args = process.argv.slice(2);
const selections = [];
let exportRoot = resolve(import.meta.dirname, "../../..", ".cache", "migration-exports");
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--export-root" && args[index + 1]) exportRoot = resolve(args[++index]);
  else if (args[index] === "--select" && args[index + 1]) {
    const value = args[++index];
    const split = value.indexOf("=");
    if (split < 1) throw new Error("--select format: category=relative-file");
    selections.push({ category: value.slice(0, split), path: value.slice(split + 1) });
  } else throw new Error(`Unknown or incomplete argument: ${args[index]}`);
}

// Empty selection is intentionally handled without touching or probing the staging path.
const report = selections.length
  ? planMigration({ exportRoot, selections, allowlist: categories, expectedCategories: categories })
  : { mode: "dry-run", readOnly: true, scope: categories, records: categories.map((category) => ({ category, status: "missing-selection" })) };
const metadata = { ...report, records: report.records.map((record) => {
  if (!record.converted) return record;
  const { kind, enabled, transport, effectiveDecision } = record.converted;
  return { ...record, converted: { kind, enabled, transport, effectiveDecision }, previewBytes: record.bytes };
}) };
process.stdout.write(`${JSON.stringify(metadata, null, 2)}\n`);
