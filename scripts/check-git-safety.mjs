import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

const root = resolve(import.meta.dirname, "..");
function gitPaths(args) {
  return execFileSync("git", ["-C", root, ...args, "-z"], { encoding: "utf8" })
    .split("\0").filter(Boolean).map(p => p.replaceAll("\\", "/"));
}
const files = new Set([...gitPaths(["ls-files"]), ...gitPaths(["ls-files","--others","--exclude-standard"])]);
const forbidden = [
  /(^|\/)(?:backups|recuperacao[^/]*|sessions|secrets|credentials|data|artifacts)(\/|$)/i,
  /(^|\/)\.env(?:$|\.)/i,
  /(^|\/)(?:id_rsa|id_ed25519)(?:$|\.)/i,
  /\.(?:sqlite(?:-wal|-shm)?|db|db-wal|db-shm|log|pem|key|p12|pfx|token)$/i,
  /(^|\/)(?:node_modules|dist|target|coverage)(\/|$)/i
];
const unsafe = [...files].filter(file => forbidden.some(rule => rule.test(file)));
if (unsafe.length) {
  console.error("Forbidden files in Git or staging area:\n" + unsafe.join("\n"));
  process.exitCode = 1;
} else {
  const ignores = readFileSync(resolve(root, ".gitignore"), "utf8");
  for (const name of ["node_modules/", "data/", "backups/", "secrets/", "credentials/", "sessions/"]) {
    if (!ignores.split(/\r?\n/).includes(name)) {
      console.error("Required .gitignore entry missing: " + name);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) console.log("Git safety check passed: " + files.size + " project files; private artifacts excluded.");
}
