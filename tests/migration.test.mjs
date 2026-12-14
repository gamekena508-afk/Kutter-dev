import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planMigration } from "../packages/migration/src/index.mjs";

const fixture = () => {
  const stage = join(import.meta.dirname, "..", ".cache", "migration-exports");
  mkdirSync(stage, { recursive: true });
  return mkdtempSync(join(stage, "test-"));
};

test("M08 converts all four explicitly selected export types to inert previews", () => {
  const root = fixture();
  mkdirSync(join(root, "skills"));
  mkdirSync(join(root, "agents"));
  mkdirSync(join(root, "rules"));
  mkdirSync(join(root, "mcp"));
  const files = {
    "skills/review.md": "# Review skill\nKeep the work local.\n",
    "agents/reviewer.md": "# Reviewer\nInspect artifacts.\n",
    "rules/workspace.json": JSON.stringify({ parent: "deny", decision: "allow", tool: "read" }),
    "mcp/local.json": JSON.stringify({ name: "fixture", command: "node", args: ["server.mjs"] })
  };
  for (const [path, body] of Object.entries(files)) writeFileSync(join(root, path), body);
  const before = Object.fromEntries(Object.keys(files).map((path) => [path, readFileSync(join(root, path), "utf8")]));
  const plan = planMigration({
    exportRoot: root,
    selections: Object.keys(files).map((path) => ({ category: path.split("/")[0], path })),
    allowlist: ["skills", "agents", "rules", "mcp"]
  });
  assert.equal(plan.mode, "dry-run");
  assert.equal(plan.readOnly, true);
  assert.equal(plan.records.length, 4);
  for (const record of plan.records) {
    assert.equal(record.status, "preview");
    assert.match(record.sha256, /^[a-f0-9]{64}$/);
    assert.ok(record.destination);
    assert.equal(record.converted.enabled, false);
    assert.equal(readFileSync(join(root, record.source), "utf8"), before[record.source]);
  }
  const rule = plan.records.find((record) => record.category === "rules").converted;
  assert.equal(rule.decision, "allow");
  assert.equal(rule.unknownDecision, "ask");
  assert.equal(rule.effectiveDecision, "deny");
  const mcp = plan.records.find((record) => record.category === "mcp").converted;
  assert.equal(mcp.transport, "stdio");
  assert.equal(mcp.enabled, false);
});

test("M08 excludes sensitive and hidden filenames before opening them", () => {
  const root = fixture();
  mkdirSync(join(root, "mcp"));
  mkdirSync(join(root, "skills"));
  writeFileSync(join(root, "mcp", "credentials.json"), '{"api_key":"must-never-appear"}');
  writeFileSync(join(root, "mcp", "public.md"), "safe");
  writeFileSync(join(root, "skills", ".private.md"), "private text");
  assert.throws(() => planMigration({ exportRoot: root, selections: [{ category: "mcp", path: "mcp/credentials.json" }], allowlist: ["mcp"] }), /excluded/);
  assert.throws(() => planMigration({ exportRoot: root, selections: [{ category: "skills", path: "skills/.private.md" }], allowlist: ["skills"] }), /excluded/);
  assert.throws(() => planMigration({ exportRoot: root, selections: [{ category: "skills", path: "mcp/public.md" }], allowlist: ["skills"] }), /category folder/);
});

test("M08 rejects symlink ancestors and hardlinks without exposing file content", () => {
  const root = fixture();
  const skillDir = join(root, "skills");
  mkdirSync(skillDir);
  const outside = join(fixture(), "outside.md");
  writeFileSync(outside, "do not expose");
  let linked;
  try {
    symlinkSync(outside, join(skillDir, "linked.md"));
    linked = planMigration({ exportRoot: root, selections: [{ category: "skills", path: "skills/linked.md" }], allowlist: ["skills"] });
    assert.equal(linked.records[0].status, "excluded");
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    linked = { records: [] };
  }
  const hardlinkPath = join(skillDir, "hardlink.md");
  try {
    linkSync(outside, hardlinkPath);
    const hardlink = planMigration({ exportRoot: root, selections: [{ category: "skills", path: "skills/hardlink.md" }], allowlist: ["skills"] });
    assert.equal(hardlink.records[0].reason, "hardlink");
    assert.equal(lstatSync(hardlinkPath).nlink, 2);
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
  }
  assert.equal(JSON.stringify(linked).includes("do not expose"), false);
});

test("M08 rejects a directory junction before reading any selected child", () => {
  const root = fixture();
  const outside = fixture();
  const categoryDir = join(root, "skills");
  mkdirSync(categoryDir);
  writeFileSync(join(outside, "payload.md"), "must not be read");
  try {
    symlinkSync(outside, join(categoryDir, "linked-dir"), "junction");
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    return;
  }
  const plan = planMigration({ exportRoot: root, selections: [{ category: "skills", path: "skills/linked-dir/payload.md" }], allowlist: ["skills"] });
  assert.equal(plan.records[0].status, "excluded");
  assert.equal(JSON.stringify(plan).includes("must not be read"), false);
});

test("M08 refuses arbitrary export roots outside the private staging area", () => {
  assert.throws(() => planMigration({ exportRoot: tmpdir(), selections: [], allowlist: ["skills"] }), /inside harness/);
});

test("M08 reports missing selected exports and categories without probing home paths", () => {
  const root = fixture();
  const plan = planMigration({ exportRoot: root, selections: [{ category: "agents", path: "agents/missing.md" }], allowlist: ["skills", "agents", "rules", "mcp"], expectedCategories: ["skills", "agents", "rules", "mcp"] });
  assert.ok(plan.records.some((record) => record.category === "agents" && record.status === "missing"));
  assert.deepEqual(plan.records.filter((record) => record.status === "missing-selection").map((record) => record.category), ["skills", "rules", "mcp"]);
});

test("M08 rejects MCP env, remote endpoints, credential fields and unknown fields", () => {
  const root = fixture();
  mkdirSync(join(root, "mcp"));
  const cases = [
    { name: "x", command: "node", env: { SECRET: "x" } },
    { name: "x", url: "https://example.invalid" },
    { name: "x", command: "node", password: "x" },
    { name: "x", command: "node", arbitrary: true }
  ];
  cases.forEach((value, index) => writeFileSync(join(root, "mcp", `case-${index}.json`), JSON.stringify(value)));
  const plan = planMigration({ exportRoot: root, selections: cases.map((_, index) => ({ category: "mcp", path: `mcp/case-${index}.json` })), allowlist: ["mcp"] });
  assert.ok(plan.records.every((record) => record.status === "excluded"));
});

test("M08 CLI emits metadata only for an explicitly selected staged file", () => {
  const root = fixture();
  mkdirSync(join(root, "skills"));
  writeFileSync(join(root, "skills", "cli.md"), "PRIVATE_PREVIEW_BODY_SENTINEL");
  const cli = join(import.meta.dirname, "..", "packages", "migration", "src", "cli.mjs");
  const output = execFileSync(process.execPath, [cli, "--export-root", root, "--select", "skills=skills/cli.md"], { encoding: "utf8" });
  const result = JSON.parse(output);
  assert.equal(result.records[0].status, "preview");
  assert.ok(result.records[0].previewBytes > 0);
  assert.equal(output.includes("PRIVATE_PREVIEW_BODY_SENTINEL"), false);
});

test("M08 path denial precedes a file read and unknown legacy decisions become ask", () => {
  const root = fixture();
  mkdirSync(join(root, "rules"));
  writeFileSync(join(root, "rules", "legacy.json"), JSON.stringify({ parent: "allow", decision: "manual-review" }));
  const plan = planMigration({ exportRoot: root, selections: [
    { category: "rules", path: "rules/absent.json" }, { category: "rules", path: "rules/legacy.json" },
  ], allowlist: ["rules"], denylist: ["rules/absent.json"] });
  assert.equal(plan.records[0].status, "excluded");
  assert.equal(plan.records[1].converted.effectiveDecision, "ask");
});

test("M08 previews a loopback HTTP endpoint and excludes credential-carrying arguments", () => {
  const root = fixture();
  mkdirSync(join(root, "mcp"));
  writeFileSync(join(root, "mcp", "local.json"), JSON.stringify({ name: "local", url: "http://127.0.0.1:4321/mcp" }));
  writeFileSync(join(root, "mcp", "unsafe.json"), JSON.stringify({ name: "bad", command: "node", args: ["--token", "fake"] }));
  const plan = planMigration({ exportRoot: root, selections: ["local", "unsafe"].map(name => ({
    category: "mcp", path: "mcp/" + name + ".json",
  })), allowlist: ["mcp"] });
  assert.equal(plan.records[0].converted.transport, "http");
  assert.equal(plan.records[0].converted.enabled, false);
  assert.equal(plan.records[1].status, "excluded");
});
