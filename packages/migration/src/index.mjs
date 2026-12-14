import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { inheritedDecision } from "@kutter/policy";

const CATEGORIES = new Set(["skills", "agents", "rules", "mcp"]);
const DENIED_NAME = /backup|recupera[cç][aã]o|history|session|credential|secret|token|password|private.?key|cookie|^auth(?:\.|$)|\.env/i;
const SECRET_TEXT = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+\/-]+=*|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|credentials?)\s*["']?\s*[:=])/i;
const MAX_BYTES = 1024 * 1024;
const HARNESS_ROOT = resolve(import.meta.dirname, "../../..");
const STAGING_ROOT = resolve(HARNESS_ROOT, ".cache", "migration-exports");

function relativeSelection(value) {
  if (typeof value !== "string" || !value || isAbsolute(value)) throw new Error("Selected paths must be non-empty relative paths");
  const parts = value.split(/[\\/]+/);
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  if (parts.some(part => !part || part.startsWith(".") || /[. ]$|[:*?"<>|\x00-\x1f]/.test(part) || DENIED_NAME.test(part) || reserved.test(part))) throw new Error("Selected path is excluded by migration policy");
  return parts.join(sep);
}

function assertNoSymlinkAncestors(path) {
  let current = resolve(path);
  while (true) {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error("Symlink or junction path is not allowed");
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function destinationFor(category, path) {
  const extension = category === "rules" || category === "mcp" ? ".json" : ".md";
  const base = path.slice(0, path.length - extname(path).length).replace(/[\\/]+/g, "-");
  const suffix = createHash("sha256").update(`${category}:${path.toLowerCase()}`).digest("hex").slice(0, 10);
  return `${category}/${base}-${suffix}${extension}`;
}

function convert(category, sourceText, name) {
  if (sourceText.includes("\0") || SECRET_TEXT.test(sourceText)) return null;
  if (category === "skills") return { kind: "skill-preview", enabled: false, name, content: sourceText };
  if (category === "agents") return { kind: "agent-preview", enabled: false, name, content: sourceText };
  if (category === "rules") {
    let rule;
    try { rule = JSON.parse(sourceText); } catch {
      return { kind: "permission-rule-preview", enabled: false, name, decision: "ask", effectiveDecision: "ask", unknownDecision: "ask", sourceText };
    }
    const decisionFor = (value) => ["allow", "deny"].includes(value) ? value : "ask";
    if (!rule || typeof rule !== "object" || Array.isArray(rule) || Object.keys(rule).some((key) => !["name", "parent", "decision", "tool", "path"].includes(key))) return null;
    if ((rule.name !== undefined && typeof rule.name !== "string") ||
        (rule.tool !== undefined && typeof rule.tool !== "string") || (rule.path !== undefined && typeof rule.path !== "string")) return null;
    return { kind: "permission-rule-preview", enabled: false, name: rule.name ?? name,
      parent: decisionFor(rule.parent), decision: decisionFor(rule.decision),
      effectiveDecision: inheritedDecision(decisionFor(rule.parent), decisionFor(rule.decision)), unknownDecision: "ask",
      ...(rule.tool ? { tool: rule.tool } : {}), ...(rule.path ? { path: rule.path } : {}) };
  }
  let value;
  try { value = JSON.parse(sourceText); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (typeof value.name !== "string" || !/^[a-zA-Z0-9._-]{1,80}$/.test(value.name)) return null;
  if (Object.hasOwn(value, "url")) {
    if (keys.some(key => !["name", "url"].includes(key)) || typeof value.url !== "string") return null;
    let url;
    try { url = new URL(value.url); } catch { return null; }
    if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash) return null;
    return { kind: "mcp-preview", enabled: false, name: value.name, transport: "http", url: url.href };
  }
  if (keys.some((key) => !["name", "command", "args"].includes(key))) return null;
  if (typeof value.command !== "string" || !value.command.trim() ||
      (value.args !== undefined && (!Array.isArray(value.args) || value.args.some((arg) => typeof arg !== "string")))) return null;
  if ((value.args ?? []).some(arg => /(?:--?|\/)(?:[\w-]*(?:token|secret|password|api[-_]?key)|authorization|cookie|header)(?:[=: \t]|$)/i.test(arg))) return null;
  if (/https?:\/\//i.test(value.command) || (value.args ?? []).some((arg) => /https?:\/\//i.test(arg))) return null;
  return { kind: "mcp-preview", enabled: false, name: value.name, transport: "stdio", command: value.command, args: value.args ?? [] };
}

/** Preview only selected export files under the caller's fixed, trusted export root. Never enumerates directories or writes files. */
export function planMigration({ exportRoot, selections, allowlist, denylist = [], expectedCategories = [] }) {
  if (typeof exportRoot !== "string" || !Array.isArray(selections) || !Array.isArray(allowlist) || allowlist.length === 0) {
    throw new Error("An explicit export root, file selections, and non-empty allowlist are required");
  }
  if (allowlist.some((category) => !CATEGORIES.has(category)) || expectedCategories.some((category) => !CATEGORIES.has(category))) throw new Error("Unsupported migration category");
  const root = resolve(exportRoot);
  const staging = STAGING_ROOT;
  if (root !== staging && !root.startsWith(`${staging}${sep}`)) throw new Error("Export root must be inside harness/.cache/migration-exports");
  if (root !== staging) relativeSelection(relative(staging, root));
  const denied = denylist.map(path => relativeSelection(path).toLowerCase());
  const allowed = new Set(allowlist);
  const seen = new Set();
  const records = [];
  for (const selection of selections) {
    if (!selection || !CATEGORIES.has(selection.category) || typeof selection.path !== "string") throw new Error("Each selection needs a supported category and relative file path");
    if (!allowed.has(selection.category)) continue;
    const rel = relativeSelection(selection.path);
    const sourceLabel = rel.split(sep).join("/");
    if (denied.some(prefix => rel.toLowerCase() === prefix || rel.toLowerCase().startsWith(prefix + sep))) {
      records.push({ category: selection.category, source: sourceLabel, status: "excluded", reason: "denylist" });
      continue;
    }
    if (rel.split(sep)[0].toLowerCase() !== selection.category) throw new Error("Selected file must be under its category folder");
    const ext = extname(rel).toLowerCase();
    const expectedExts = selection.category === "mcp" ? [".json"] : selection.category === "rules" ? [".md", ".txt", ".json"] : [".md", ".txt"];
    if (!expectedExts.includes(ext)) throw new Error(`Unsupported ${selection.category} export format`);
    const key = `${selection.category}:${rel.toLowerCase()}`;
    if (seen.has(key)) throw new Error("Duplicate migration selection");
    seen.add(key);
    const source = resolve(root, rel);
    if (source !== root && !source.startsWith(`${root}${sep}`)) throw new Error("Selected file escapes export root");
    let stat;
    try {
      assertNoSymlinkAncestors(source);
      stat = lstatSync(source);
    } catch (error) {
      if (error.code === "ENOENT") { records.push({ category: selection.category, source: rel.split(sep).join("/"), status: "missing" }); continue; }
      if (/Symlink or junction/.test(error.message)) { records.push({ category: selection.category, source: rel.split(sep).join("/"), status: "excluded", reason: "symlink-ancestor" }); continue; }
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
      records.push({ category: selection.category, source: rel.split(sep).join("/"), status: "excluded", reason: stat.nlink > 1 ? "hardlink" : "not-regular-file" });
      continue;
    }
    if (stat.size > MAX_BYTES) { records.push({ category: selection.category, source: rel.split(sep).join("/"), status: "excluded", reason: "size-limit" }); continue; }
    const fd = openSync(source, "r");
    let bytes;
    try {
      const openedStat = fstatSync(fd);
      const current = lstatSync(source);
      const canonical = realpathSync(source);
      if (!openedStat.isFile() || openedStat.nlink > 1 || current.isSymbolicLink() ||
          openedStat.dev !== stat.dev || openedStat.ino !== stat.ino ||
          openedStat.dev !== current.dev || openedStat.ino !== current.ino ||
          relative(canonical, source) !== "" || openedStat.size > MAX_BYTES) {
        records.push({ category: selection.category, source: rel.split(sep).join("/"), status: "excluded", reason: "file-changed-during-validation" });
        continue;
      }
      bytes = Buffer.alloc(openedStat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) break;
        offset += count;
      }
      const finalStat = fstatSync(fd);
      if (offset !== bytes.length || finalStat.size !== bytes.length || finalStat.mtimeMs !== openedStat.mtimeMs) {
        records.push({ category: selection.category, source: sourceLabel, status: "excluded", reason: "file-changed-during-read" });
        continue;
      }
    } finally {
      closeSync(fd);
    }
    let content;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch {
      records.push({ category: selection.category, source: sourceLabel, status: "excluded", reason: "invalid-utf8" });
      continue;
    }
    const converted = convert(selection.category, content, rel.split(sep).pop());
    if (!converted) { records.push({ category: selection.category, source: rel.split(sep).join("/"), status: "excluded", reason: SECRET_TEXT.test(content) ? "sensitive-or-unsafe-content" : "invalid-format" }); continue; }
    records.push({ category: selection.category, source: sourceLabel, destination: destinationFor(selection.category, rel), status: "preview", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), converted });
  }
  for (const category of expectedCategories) {
    if (!allowed.has(category) || selections.some((selection) => selection.category === category)) continue;
    records.push({ category, status: "missing-selection" });
  }
  return { mode: "dry-run", readOnly: true, scope: [...allowed], records };
}

export const inventoryMigration = planMigration;
