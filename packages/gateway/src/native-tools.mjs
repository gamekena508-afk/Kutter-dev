import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { inflateSync } from 'node:zlib';
import { findInstalledBrowser, launchRestrictedBrowser } from '../../browser/src/benchmark.mjs';
import { projectKey, redact } from '../../inspector/src/index.mjs';
import { inspectScriptContentSafety } from './execution-policy.mjs';

export const MAX_READ_BYTES = 1024 * 1024; // 1 MB
export const MAX_WRITE_BYTES = 1024 * 1024; // 1 MB
export const MAX_PDF_BYTES = 8 * 1024 * 1024; // 8 MB
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB
export const MAX_EXEC_OUTPUT_CHARS = 50000;
export const MAX_WEB_FETCH_BYTES = 512 * 1024;

const BLOCKED_NAMES = new Set(['.env', '.npmrc', '.pypirc', 'id_rsa', 'id_ed25519']);
const BLOCKED_ENV_PREFIX_RE = /^\.env(?:\..+)?$/i;
const BLOCKED_PATH_RE = /(^|[\\/])(?:\.git|node_modules|backups|secrets|credentials|sessions|\.kutter-quarantine)(?:[\\/]|$)/i;
const BLOCKED_PATH_NO_QUARANTINE_RE = /(^|[\\/])(?:\.git|node_modules|backups|secrets|credentials|sessions)(?:[\\/]|$)/i;
const BLOCKED_EXT_RE = /\.(?:pem|p12|pfx|key|sqlite|sqlite-wal|sqlite-shm|db|db-wal|db-shm)$/i;
const IMAGE_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp']
]);
const SAFE_GIT_REF_RE = /^[A-Za-z0-9_./^~@-]{1,120}$/;
const SAFE_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PATHEXT',
  'COMSPEC',
  'ComSpec',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'NODE_ENV'
]);

const fileLocks = new Map();

export function sha256Buffer(input) {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Containment check that is case-insensitive ONLY on Windows (win32)
 * and strictly case-sensitive on POSIX platforms (D11 fix).
 */
export function isPathContained(root, candidate, platform = process.platform) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const normRoot = platform === 'win32' ? root.toLowerCase() : root;
  const normCand = platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = pathApi.relative(normRoot, normCand);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + pathApi.sep) && !pathApi.isAbsolute(rel));
}

function isSensitiveRelative(rel, { allowQuarantine = false } = {}) {
  if (!rel) return false;
  const pathRe = allowQuarantine ? BLOCKED_PATH_NO_QUARANTINE_RE : BLOCKED_PATH_RE;
  if (pathRe.test(rel)) return true;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (BLOCKED_NAMES.has(lower) || BLOCKED_ENV_PREFIX_RE.test(lower)) return true;
  }
  const leaf = parts.at(-1) || '';
  if (BLOCKED_EXT_RE.test(leaf)) return true;
  return false;
}

function hasWindowsAds(rel) {
  // Reject alternate data streams like file.txt:stream
  return rel.includes(':');
}

async function assertNoSymlinkSegments(rootReal, fullPath) {
  const rel = relative(rootReal, fullPath);
  if (!rel) return;
  const parts = rel.split(sep).filter(Boolean);
  let cursor = rootReal;
  for (const part of parts) {
    cursor = join(cursor, part);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        throw new Error('Symlink/junction escapes workspace');
      }
    } catch (err) {
      if (err?.code === 'ENOENT') break;
      throw err;
    }
  }
}

export async function resolveWorkspaceFile(
  workspace,
  input,
  { allowNew = false, allowQuarantineRead = false, createParentDirs = false } = {}
) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    throw new Error('Invalid file path');
  }
  const root = await realpath(resolve(workspace));
  const supplied = resolve(root, input);
  if (!isPathContained(root, supplied)) {
    throw new Error('Out of workspace');
  }
  const rawRelative = relative(root, supplied);
  if (hasWindowsAds(rawRelative)) {
    throw new Error('Invalid file path');
  }
  if (isSensitiveRelative(rawRelative, { allowQuarantine: allowQuarantineRead })) {
    throw new Error('Sensitive path forbidden');
  }

  let target;
  if (allowNew) {
    const parentDir = dirname(supplied);
    // Walk up until an existing ancestor is found, verifying no symlink escapes
    let ancestor = parentDir;
    const missingSegments = [];
    while (true) {
      try {
        await lstat(ancestor);
        break;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
        const next = dirname(ancestor);
        if (next === ancestor) throw new Error('Out of workspace');
        missingSegments.unshift(basename(ancestor));
        ancestor = next;
      }
    }
    const ancestorReal = await realpath(ancestor);
    if (!isPathContained(root, ancestorReal)) {
      throw new Error('Symlink/junction escapes workspace');
    }
    await assertNoSymlinkSegments(root, ancestorReal);
    const resolvedParent = missingSegments.length ? join(ancestorReal, ...missingSegments) : ancestorReal;
    if (missingSegments.length && !createParentDirs) {
      // Throw ENOENT for nonexistent parent unless createParentDirs is explicitly enabled
      await realpath(parentDir);
    }
    target = join(resolvedParent, basename(supplied));
    // If leaf already exists as symlink, reject immediately
    try {
      const leafStat = await lstat(target);
      if (leafStat.isSymbolicLink()) {
        throw new Error('Symlink/junction escapes workspace');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  } else {
    target = await realpath(supplied);
    if (!isPathContained(root, target)) {
      throw new Error('Symlink/junction escapes workspace');
    }
    await assertNoSymlinkSegments(root, supplied);
  }

  const rel = relative(root, target);
  if (hasWindowsAds(rel)) {
    throw new Error('Invalid file path');
  }
  if (isSensitiveRelative(rel, { allowQuarantine: allowQuarantineRead })) {
    throw new Error('Sensitive path forbidden');
  }
  return target;
}

export async function resolveWorkspaceDir(workspace, input = '.') {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new Error('Invalid directory path');
  }
  const root = await realpath(resolve(workspace));
  const clean = input.trim() || '.';
  const supplied = resolve(root, clean);
  if (!isPathContained(root, supplied)) {
    throw new Error('Out of workspace');
  }
  const rawRelative = relative(root, supplied);
  if (rawRelative && (hasWindowsAds(rawRelative) || isSensitiveRelative(rawRelative))) {
    throw new Error('Sensitive path forbidden');
  }
  const target = await realpath(supplied);
  if (!isPathContained(root, target)) {
    throw new Error('Symlink/junction escapes workspace');
  }
  await assertNoSymlinkSegments(root, supplied);
  const rel = relative(root, target);
  if (rel && isSensitiveRelative(rel)) {
    throw new Error('Sensitive path forbidden');
  }
  const info = await stat(target);
  if (!info.isDirectory()) {
    throw new Error('Target path is not a directory');
  }
  return target;
}

export async function withFileLock(canonicalPath, fn) {
  const key = process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
  const previous = fileLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolveLock => {
    release = resolveLock;
  });
  const chained = previous.then(() => current);
  fileLocks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(key) === chained) {
      fileLocks.delete(key);
    }
  }
}

async function atomicWriteFile(targetPath, content) {
  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.kutter-tmp-${process.pid}-${randomUUID()}`);
  let handle = null;
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync().catch(() => {});
    await handle.close();
    handle = null;
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function backupToQuarantine(rootReal, targetPath) {
  const rel = relative(rootReal, targetPath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantineRoot = join(rootReal, '.kutter-quarantine');
  await mkdir(quarantineRoot, { recursive: true });
  if ((await realpath(quarantineRoot)) !== quarantineRoot) {
    throw new Error('Unsafe quarantine root');
  }
  const backupPath = join(quarantineRoot, `tool-backup-${stamp}-${randomUUID().slice(0, 6)}`, rel);
  await mkdir(dirname(backupPath), { recursive: true });
  await copyFile(targetPath, backupPath);
  return relative(rootReal, backupPath).replaceAll('\\', '/');
}

// ============================================================================
// Diff & Patch utilities (Family 2 & 9)
// ============================================================================

function splitLines(text) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines;
}

export function computeUnifiedDiff(beforeText, afterText, { fromLabel = 'a/file', toLabel = 'b/file', contextLines = 3, maxDiffChars = 16000 } = {}) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  if (a.length === b.length && a.every((v, i) => v === b[i])) {
    return { diff: '', addedLines: 0, removedLines: 0, identical: true };
  }

  // Fast bounded LCS diff for normal files; fallback to prefix/suffix hunk for very large files
  const ops = [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    ops.push({ type: ' ', line: a[start] });
    start++;
  }
  let endA = a.length - 1;
  let endB = b.length - 1;
  const suffix = [];
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    suffix.unshift({ type: ' ', line: a[endA] });
    endA--;
    endB--;
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  if (midA.length * midB.length <= 250000) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: ' ', line: midA[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: '-', line: midA[i] });
        i++;
      } else {
        ops.push({ type: '+', line: midB[j] });
        j++;
      }
    }
    while (i < m) ops.push({ type: '-', line: midA[i++] });
    while (j < n) ops.push({ type: '+', line: midB[j++] });
  } else {
    for (const line of midA) ops.push({ type: '-', line });
    for (const line of midB) ops.push({ type: '+', line });
  }
  ops.push(...suffix);

  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === '+') addedLines++;
    else if (op.type === '-') removedLines++;
  }

  // Group changed ranges with surrounding context lines
  const changedIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== ' ') changedIndices.push(idx);
  }
  const hunks = [];
  let idx = 0;
  while (idx < changedIndices.length) {
    const hunkStart = Math.max(0, changedIndices[idx] - contextLines);
    let hunkEnd = Math.min(ops.length - 1, changedIndices[idx] + contextLines);
    while (idx + 1 < changedIndices.length && changedIndices[idx + 1] - contextLines <= hunkEnd + 1) {
      idx++;
      hunkEnd = Math.min(ops.length - 1, changedIndices[idx] + contextLines);
    }
    hunks.push([hunkStart, hunkEnd]);
    idx++;
  }

  const out = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const [hStart, hEnd] of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < hStart; k++) {
      if (ops[k].type !== '+') oldStart++;
      if (ops[k].type !== '-') newStart++;
    }
    let oldCount = 0;
    let newCount = 0;
    const body = [];
    for (let k = hStart; k <= hEnd; k++) {
      const op = ops[k];
      if (op.type !== '+') oldCount++;
      if (op.type !== '-') newCount++;
      body.push(`${op.type}${op.line}`);
    }
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }

  let diff = out.join('\n');
  if (diff.length > maxDiffChars) {
    diff = diff.slice(0, maxDiffChars) + '\n... [diff truncated]';
  }
  return { diff, addedLines, removedLines, identical: false };
}

export function applyUnifiedPatch(originalText, patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) {
    throw new Error('Patch text must be a non-empty unified diff string');
  }
  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = originalText.endsWith('\n') || originalText.endsWith('\r\n');
  const origLines = splitLines(originalText);
  const rawPatchLines = patchText.replace(/\r\n/g, '\n').split('\n');

  const hunks = [];
  let i = 0;
  while (i < rawPatchLines.length) {
    const line = rawPatchLines[i];
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff ') || line.startsWith('index ')) {
      i++;
      continue;
    }
    const header = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (header) {
      const oldStart = Number(header[1]);
      const oldCount = header[2] !== undefined ? Number(header[2]) : 1;
      const newStart = Number(header[3]);
      const newCount = header[4] !== undefined ? Number(header[4]) : 1;
      i++;
      const lines = [];
      while (i < rawPatchLines.length && !rawPatchLines[i].startsWith('@@ ')) {
        const pl = rawPatchLines[i];
        if (pl.startsWith('--- ') || pl.startsWith('+++ ')) break;
        if (pl === '\\ No newline at end of file') {
          i++;
          continue;
        }
        if (pl === '' && i === rawPatchLines.length - 1) {
          i++;
          continue;
        }
        const prefix = pl[0];
        if (prefix !== ' ' && prefix !== '+' && prefix !== '-') {
          throw new Error(`Invalid patch line prefix at line ${i + 1}: "${pl.slice(0, 40)}"`);
        }
        lines.push({ type: prefix, text: pl.slice(1) });
        i++;
      }
      hunks.push({ oldStart, oldCount, newStart, newCount, lines });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    throw new Error(`Unexpected line outside hunk at patch line ${i + 1}: "${line.slice(0, 40)}"`);
  }

  if (!hunks.length) {
    throw new Error('No valid unified diff hunks (@@ -a,b +c,d @@) found in patch');
  }

  const result = [];
  let cursor = 0;
  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx];
    const targetStart = Math.max(0, hunk.oldStart - 1);
    if (targetStart < cursor) {
      throw new Error(`CONFLICT: Overlapping patch hunk #${hIdx + 1}`);
    }
    while (cursor < targetStart && cursor < origLines.length) {
      result.push(origLines[cursor++]);
    }
    for (const pl of hunk.lines) {
      if (pl.type === ' ' || pl.type === '-') {
        if (cursor >= origLines.length || origLines[cursor] !== pl.text) {
          const actual = cursor < origLines.length ? origLines[cursor] : '<EOF>';
          throw new Error(
            `CONFLICT: Patch hunk #${hIdx + 1} mismatch at line ${cursor + 1}: expected "${pl.text}", found "${actual}"`
          );
        }
        if (pl.type === ' ') result.push(origLines[cursor]);
        cursor++;
      } else if (pl.type === '+') {
        result.push(pl.text);
      }
    }
  }
  while (cursor < origLines.length) {
    result.push(origLines[cursor++]);
  }

  let nextText = result.join(eol);
  if ((hadTrailingNewline || (result.length > 0 && originalText === '')) && !nextText.endsWith(eol)) {
    nextText += eol;
  }
  return { text: nextText, hunksApplied: hunks.length };
}

// ============================================================================
// Family 1: read_file (lines/ranges, hash, pagination, PDF parser)
// ============================================================================

function unescapePdfLiteral(raw) {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, ' ');
}

function extractTextOperatorsFromStream(latin) {
  const parts = [];
  // Match simple (text) Tj operators
  const tjRe = /\(((?:\\.|[^()\\]){1,1000})\)\s*Tj/g;
  let m;
  while ((m = tjRe.exec(latin)) !== null && parts.length < 4000) {
    const cleaned = unescapePdfLiteral(m[1]).trim();
    if (cleaned) parts.push(cleaned);
  }
  // Match [(text) -10 (more)] TJ array operators
  const tjArrRe = /\[([^\]]{1,4000})\]\s*TJ/g;
  while ((m = tjArrRe.exec(latin)) !== null && parts.length < 4000) {
    const inner = m[1];
    const segRe = /\(((?:\\.|[^()\\]){1,500})\)/g;
    const segs = [];
    let s;
    while ((s = segRe.exec(inner)) !== null) {
      segs.push(unescapePdfLiteral(s[1]));
    }
    const joined = segs.join('').trim();
    if (joined) parts.push(joined);
  }
  return parts;
}

export function extractPdfText(buffer, { maxChars = 64000 } = {}) {
  const latin = buffer.toString('latin1');
  if (!latin.startsWith('%PDF-')) {
    throw new Error('File does not start with valid %PDF- header');
  }
  const pageMatches = latin.match(/\/Type\s*\/Page\b/g);
  const pageCount = pageMatches ? pageMatches.length : null;
  const segments = [];

  // 1. Extract from direct uncompressed streams
  segments.push(...extractTextOperatorsFromStream(latin));

  // 2. Inflate FlateDecode streams using Node's native zlib
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  let inflatedStreams = 0;
  while ((match = streamRe.exec(latin)) !== null && inflatedStreams < 80 && segments.length < 4000) {
    const before = latin.slice(Math.max(0, match.index - 220), match.index);
    if (!/\/FlateDecode\b/.test(before)) continue;
    const rawStream = Buffer.from(match[1], 'latin1');
    try {
      const inflated = inflateSync(rawStream);
      inflatedStreams++;
      segments.push(...extractTextOperatorsFromStream(inflated.toString('latin1')));
    } catch {
      // Ignore non-deflate or encrypted stream chunks
    }
  }

  const deduped = [...new Set(segments)];
  const fullText = deduped.join('\n');
  const truncated = fullText.length > maxChars;
  const content = truncated ? fullText.slice(0, maxChars) : fullText;
  const extractionNote = content
    ? `Texto extraído localmente do PDF (${inflatedStreams} stream(s) FlateDecode descomprimido(s)).`
    : 'PDF válido, mas sem texto legível extraível localmente (pode ser digitalizado/imagem ou usar codificação/criptografia não suportada sem OCR).';

  return { pageCount, content, truncated, inflatedStreams, extractionNote };
}

export async function readFileTool(workspace, args) {
  const target = await resolveWorkspaceFile(workspace, args.path);
  const root = await realpath(resolve(workspace));
  const relPath = relative(root, target).replaceAll('\\', '/');
  const info = await stat(target);
  if (!info.isFile()) {
    throw new Error('Not a bounded regular file');
  }

  const ext = extname(target).toLowerCase();
  const isPdf = ext === '.pdf';
  const limitBytes = isPdf ? MAX_PDF_BYTES : MAX_READ_BYTES;
  if (info.size > limitBytes) {
    throw new Error('Not a bounded regular file');
  }

  const buffer = await readFile(target);
  const sha256 = sha256Buffer(buffer);

  if (isPdf) {
    const parsed = extractPdfText(buffer);
    const lines = parsed.content ? parsed.content.split(/\r?\n/) : [];
    const totalLines = lines.length;
    const startLine = Number.isSafeInteger(args.startLine) && args.startLine >= 1 ? args.startLine : 1;
    const maxLines = Number.isSafeInteger(args.maxLines) && args.maxLines >= 1 ? Math.min(2000, args.maxLines) : 500;
    const endLine = Number.isSafeInteger(args.endLine) && args.endLine >= startLine
      ? Math.min(totalLines || 1, args.endLine)
      : Math.min(totalLines, startLine + maxLines - 1);
    const sliced = totalLines ? lines.slice(startLine - 1, endLine).join('\n') : '';
    const hasMore = endLine < totalLines;
    return {
      path: relPath,
      kind: 'pdf',
      content: sliced,
      sha256,
      bytes: info.size,
      pageCount: parsed.pageCount,
      totalLines,
      startLine,
      endLine,
      hasMore,
      nextLine: hasMore ? endLine + 1 : null,
      extractionNote: parsed.extractionNote,
      untrustedData: true
    };
  }

  const fullText = buffer.toString('utf8').slice(0, MAX_READ_BYTES);
  const hasRangeOrMeta =
    args.startLine !== undefined ||
    args.endLine !== undefined ||
    args.maxLines !== undefined ||
    args.includeMetadata === true;

  if (!hasRangeOrMeta) {
    // Preserve exact string return contract for simple { path } reads
    return fullText;
  }

  const allLines = fullText.length === 0 ? [] : fullText.replace(/\r\n/g, '\n').split('\n');
  const totalLines = allLines.length;
  const startLine = Number.isSafeInteger(args.startLine) && args.startLine >= 1 ? args.startLine : 1;
  const maxLines = Number.isSafeInteger(args.maxLines) && args.maxLines >= 1 ? Math.min(2000, args.maxLines) : 400;
  const requestedEnd =
    Number.isSafeInteger(args.endLine) && args.endLine >= startLine
      ? Math.min(startLine + 2000 - 1, args.endLine)
      : startLine + maxLines - 1;
  const endLine = Math.min(totalLines, requestedEnd);
  const slicedLines = totalLines > 0 && startLine <= totalLines ? allLines.slice(startLine - 1, endLine) : [];
  const hasMore = endLine < totalLines;

  return {
    path: relPath,
    kind: 'text',
    content: slicedLines.join('\n'),
    sha256,
    bytes: info.size,
    totalLines,
    startLine,
    endLine,
    hasMore,
    nextLine: hasMore ? endLine + 1 : null,
    untrustedData: true
  };
}

// ============================================================================
// Family 2: write_file / edit_file / apply_patch
// ============================================================================

export async function writeFileTool(workspace, args, runtimeCtx = {}) {
  if (typeof args.content !== 'string' || Buffer.byteLength(args.content, 'utf8') > MAX_WRITE_BYTES) {
    throw new Error('Invalid content');
  }
  const root = await realpath(resolve(workspace));
  const createDirs = args.createDirs === true;
  const target = await resolveWorkspaceFile(workspace, args.path, { allowNew: true, createParentDirs: createDirs });
  const relPath = relative(root, target).replaceAll('\\', '/');

  return await withFileLock(target, async () => {
    await runtimeCtx.beforeEffect?.();
    if (createDirs) {
      await mkdir(dirname(target), { recursive: true });
    }
    let exists = false;
    let previousContent = null;
    let previousSha256 = null;
    try {
      const st = await stat(target);
      if (!st.isFile()) throw new Error('Target exists and is not a regular file');
      exists = true;
      const prevBuf = await readFile(target);
      previousContent = prevBuf.toString('utf8');
      previousSha256 = sha256Buffer(prevBuf);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    if (exists) {
      // Never blindly overwrite an existing file: require matching expectedSha256
      if (typeof args.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(args.expectedSha256)) {
        const err = new Error(`EEXIST: file already exists, provide expectedSha256 or use edit_file/apply_patch (${relPath})`);
        err.code = 'EEXIST';
        throw err;
      }
      if (args.expectedSha256.toLowerCase() !== previousSha256) {
        const err = new Error(
          `CONFLICT: expectedSha256 mismatch for "${relPath}" (expected ${args.expectedSha256}, actual ${previousSha256})`
        );
        err.code = 'CONFLICT';
        throw err;
      }
      await runtimeCtx.beforeEffect?.();
      const backup = await backupToQuarantine(root, target);
      await runtimeCtx.beforeEffect?.();
      await atomicWriteFile(target, args.content);
      const nextSha = sha256Buffer(Buffer.from(args.content, 'utf8'));
      const diffInfo = computeUnifiedDiff(previousContent, args.content, { fromLabel: `a/${relPath}`, toLabel: `b/${relPath}` });
      return {
        path: target,
        relativePath: relPath,
        created: false,
        bytes: Buffer.byteLength(args.content, 'utf8'),
        previousSha256,
        sha256: nextSha,
        backup,
        changed: previousSha256 !== nextSha,
        diff: diffInfo.diff,
        addedLines: diffInfo.addedLines,
        removedLines: diffInfo.removedLines
      };
    }

    // Create new file atomically (fails with EEXIST on concurrent creation race)
    await runtimeCtx.beforeEffect?.();
    await writeFile(target, args.content, { flag: 'wx' });
    const nextSha = sha256Buffer(Buffer.from(args.content, 'utf8'));
    const diffInfo = computeUnifiedDiff('', args.content, { fromLabel: '/dev/null', toLabel: `b/${relPath}` });
    return {
      path: target,
      relativePath: relPath,
      created: true,
      bytes: Buffer.byteLength(args.content, 'utf8'),
      sha256: nextSha,
      diff: diffInfo.diff,
      addedLines: diffInfo.addedLines,
      removedLines: diffInfo.removedLines
    };
  });
}

export async function editFileTool(workspace, args, runtimeCtx = {}) {
  if (typeof args.oldText !== 'string' || !args.oldText.length) {
    throw new Error('edit_file requires non-empty oldText');
  }
  if (typeof args.newText !== 'string') {
    throw new Error('edit_file requires string newText');
  }
  const root = await realpath(resolve(workspace));
  const target = await resolveWorkspaceFile(workspace, args.path);
  const relPath = relative(root, target).replaceAll('\\', '/');

  return await withFileLock(target, async () => {
    const st = await stat(target);
    if (!st.isFile() || st.size > MAX_WRITE_BYTES) {
      throw new Error('Not a bounded regular file');
    }
    const prevBuf = await readFile(target);
    const previousContent = prevBuf.toString('utf8');
    const previousSha256 = sha256Buffer(prevBuf);

    if (args.expectedSha256 !== undefined) {
      if (typeof args.expectedSha256 !== 'string' || args.expectedSha256.toLowerCase() !== previousSha256) {
        const err = new Error(
          `CONFLICT: expectedSha256 mismatch for "${relPath}" (expected ${args.expectedSha256}, actual ${previousSha256})`
        );
        err.code = 'CONFLICT';
        throw err;
      }
    }

    // Count occurrences strictly
    let count = 0;
    let searchPos = 0;
    while (true) {
      const idx = previousContent.indexOf(args.oldText, searchPos);
      if (idx < 0) break;
      count++;
      searchPos = idx + args.oldText.length;
    }

    if (count === 0) {
      const err = new Error(`CONFLICT: oldText not found in "${relPath}"`);
      err.code = 'CONFLICT';
      throw err;
    }
    if (count > 1 && args.replaceAll !== true) {
      const err = new Error(`CONFLICT: oldText matched ${count} times in "${relPath}"; provide more context or set replaceAll: true`);
      err.code = 'CONFLICT';
      throw err;
    }

    const nextContent =
      args.replaceAll === true
        ? previousContent.split(args.oldText).join(args.newText)
        : previousContent.replace(args.oldText, () => args.newText);

    if (Buffer.byteLength(nextContent, 'utf8') > MAX_WRITE_BYTES) {
      throw new Error('Edited content exceeds write size limit');
    }

    await runtimeCtx.beforeEffect?.();
    const backup = await backupToQuarantine(root, target);
    await runtimeCtx.beforeEffect?.();
    await atomicWriteFile(target, nextContent);
    const nextSha = sha256Buffer(Buffer.from(nextContent, 'utf8'));
    const diffInfo = computeUnifiedDiff(previousContent, nextContent, { fromLabel: `a/${relPath}`, toLabel: `b/${relPath}` });

    return {
      path: target,
      relativePath: relPath,
      replacements: args.replaceAll === true ? count : 1,
      bytes: Buffer.byteLength(nextContent, 'utf8'),
      previousSha256,
      sha256: nextSha,
      backup,
      changed: previousSha256 !== nextSha,
      diff: diffInfo.diff,
      addedLines: diffInfo.addedLines,
      removedLines: diffInfo.removedLines
    };
  });
}

export async function applyPatchTool(workspace, args, runtimeCtx = {}) {
  const root = await realpath(resolve(workspace));
  const target = await resolveWorkspaceFile(workspace, args.path);
  const relPath = relative(root, target).replaceAll('\\', '/');

  return await withFileLock(target, async () => {
    const st = await stat(target);
    if (!st.isFile() || st.size > MAX_WRITE_BYTES) {
      throw new Error('Not a bounded regular file');
    }
    const prevBuf = await readFile(target);
    const previousContent = prevBuf.toString('utf8');
    const previousSha256 = sha256Buffer(prevBuf);

    if (args.expectedSha256 !== undefined) {
      if (typeof args.expectedSha256 !== 'string' || args.expectedSha256.toLowerCase() !== previousSha256) {
        const err = new Error(
          `CONFLICT: expectedSha256 mismatch for "${relPath}" (expected ${args.expectedSha256}, actual ${previousSha256})`
        );
        err.code = 'CONFLICT';
        throw err;
      }
    }

    const applied = applyUnifiedPatch(previousContent, args.patch);
    if (Buffer.byteLength(applied.text, 'utf8') > MAX_WRITE_BYTES) {
      throw new Error('Patched content exceeds write size limit');
    }

    await runtimeCtx.beforeEffect?.();
    const backup = await backupToQuarantine(root, target);
    await runtimeCtx.beforeEffect?.();
    await atomicWriteFile(target, applied.text);
    const nextSha = sha256Buffer(Buffer.from(applied.text, 'utf8'));
    const diffInfo = computeUnifiedDiff(previousContent, applied.text, { fromLabel: `a/${relPath}`, toLabel: `b/${relPath}` });

    return {
      path: target,
      relativePath: relPath,
      hunksApplied: applied.hunksApplied,
      bytes: Buffer.byteLength(applied.text, 'utf8'),
      previousSha256,
      sha256: nextSha,
      backup,
      changed: previousSha256 !== nextSha,
      diff: diffInfo.diff,
      addedLines: diffInfo.addedLines,
      removedLines: diffInfo.removedLines
    };
  });
}

// ============================================================================
// Family 3 & 10: Isolated Process Runner (Node/Python/Git/npm) & ExecutionLogStore
// ============================================================================

let cachedNpmCliPath;
let cachedPythonCmd;
let cachedRgAvailable;

export function resolveNpmCliPath() {
  if (cachedNpmCliPath !== undefined) return cachedNpmCliPath;
  const nodeDir = dirname(process.execPath);
  const candidates = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedNpmCliPath = candidate;
      return cachedNpmCliPath;
    }
  }
  cachedNpmCliPath = null;
  return null;
}

export function resolvePythonExecutable() {
  if (cachedPythonCmd !== undefined) return cachedPythonCmd;
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['--version'], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000 });
    const out = `${res.stdout || ''} ${res.stderr || ''}`;
    if (!res.error && res.status === 0 && /Python\s+\d+/i.test(out)) {
      cachedPythonCmd = cmd;
      return cachedPythonCmd;
    }
  }
  cachedPythonCmd = null;
  return null;
}

function isRipgrepAvailable() {
  if (cachedRgAvailable !== undefined) return cachedRgAvailable;
  const res = spawnSync('rg', ['--version'], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 2500 });
  cachedRgAvailable = !res.error && res.status === 0;
  return cachedRgAvailable;
}

export function resolveAllowedCommand(executable, args = []) {
  if (!Array.isArray(args) || args.length > 64) {
    throw new Error('Command args must be an array of at most 64 strings');
  }
  const cleanArgs = args.map(a => {
    if (typeof a !== 'string' || a.includes('\0') || a.length > 2000) {
      throw new Error('Invalid command argument');
    }
    return a;
  });

  if (executable === 'node') {
    return { command: process.execPath, args: cleanArgs, display: 'node' };
  }
  if (executable === 'npm') {
    const npmCli = resolveNpmCliPath();
    if (npmCli) {
      return { command: process.execPath, args: [npmCli, ...cleanArgs], display: 'npm' };
    }
    if (process.platform === 'win32') {
      throw new Error('Trusted npm-cli.js not found relative to Node.js installation');
    }
    return { command: 'npm', args: cleanArgs, display: 'npm' };
  }
  if (executable === 'python' || executable === 'python3') {
    const py = resolvePythonExecutable();
    if (!py) {
      const err = new Error('Python executable not available on this host');
      err.code = 'executable_unavailable';
      throw err;
    }
    return { command: py, args: cleanArgs, display: py };
  }
  if (executable === 'git') {
    return { command: 'git', args: cleanArgs, display: 'git' };
  }
  throw new Error(`Executable "${String(executable)}" is not in the allowlist (node, python, python3, git, npm)`);
}

function buildSanitizedEnv() {
  const env = { CI: 'true', NO_COLOR: '1', PYTHONUTF8: '1' };
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (proc.exitCode === null) {
          try { proc.kill('SIGKILL'); } catch {}
        }
      }, 1500).unref();
    }
  } catch {
    try { proc.kill(); } catch {}
  }
}

export class ExecutionLogStore {
  constructor({ maxRuns = 50, maxCharsPerStream = 120000 } = {}) {
    this.maxRuns = maxRuns;
    this.maxCharsPerStream = maxCharsPerStream;
    this.runs = new Map();
  }

  record(entry) {
    const runId = entry.runId || `run_${randomUUID()}`;
    const stored = {
      runId,
      tool: String(entry.tool || 'exec'),
      command: String(entry.command || ''),
      cwd: String(entry.cwd || ''),
      startedAt: entry.startedAt || new Date().toISOString(),
      finishedAt: entry.finishedAt || new Date().toISOString(),
      durationMs: Number.isSafeInteger(entry.durationMs) ? entry.durationMs : 0,
      code: entry.code ?? null,
      timedOut: Boolean(entry.timedOut),
      cancelled: Boolean(entry.cancelled),
      stdout: redact(String(entry.stdout || '')).slice(0, this.maxCharsPerStream),
      stderr: redact(String(entry.stderr || '')).slice(0, this.maxCharsPerStream)
    };
    this.runs.set(runId, stored);
    if (this.runs.size > this.maxRuns) {
      const oldest = this.runs.keys().next().value;
      if (oldest) this.runs.delete(oldest);
    }
    return stored;
  }

  get(runId) {
    return this.runs.get(runId) || null;
  }

  list() {
    return [...this.runs.values()].map(({ runId, tool, command, startedAt, durationMs, code }) => ({
      runId,
      tool,
      command,
      startedAt,
      durationMs,
      code
    }));
  }
}

export async function runIsolatedProcess({
  executable,
  args = [],
  workspace,
  cwd = '.',
  stdin = undefined,
  timeoutMs = 30000,
  signal = null,
  maxOutputChars = MAX_EXEC_OUTPUT_CHARS,
  logStore = null,
  toolLabel = 'run_command',
  onStdout = null,
  onStderr = null,
  maxProgressEvents = 64
}) {
  const effectiveTimeout = Math.max(500, Math.min(120000, Number(timeoutMs) || 30000));
  const resolvedCwd = await resolveWorkspaceDir(workspace, cwd);
  const { command, args: resolvedArgs, display } = resolveAllowedCommand(executable, args);

  if (stdin !== undefined && (typeof stdin !== 'string' || Buffer.byteLength(stdin, 'utf8') > 65536)) {
    throw new Error('stdin must be a string up to 64 KB');
  }

  const runId = `run_${randomUUID().slice(0, 12)}`;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();

  if (signal?.aborted) {
    const err = new Error('Process execution cancelled');
    err.code = 'CANCELLED';
    throw err;
  }

  return await new Promise((resolveRun, rejectRun) => {
    let stdout = '';
    let stderr = '';
    let combined = '';
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const proc = spawn(command, resolvedArgs, {
      cwd: resolvedCwd,
      shell: false,
      windowsHide: true,
      env: buildSanitizedEnv(),
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });

    let progressCount = 0;
    const append = (target, chunk) => {
      const text = chunk.toString('utf8');
      if (combined.length < maxOutputChars) {
        const take = maxOutputChars - combined.length;
        combined += text.slice(0, take);
        if (text.length > take) truncated = true;
      } else {
        truncated = true;
      }
      if (target === 'stdout') {
        if (stdout.length < maxOutputChars) {
          const piece = text.slice(0, maxOutputChars - stdout.length);
          stdout += piece;
          if (typeof onStdout === 'function' && piece && progressCount < maxProgressEvents) {
            progressCount++;
            try { onStdout({ runId, stream: 'stdout', chunk: redact(piece).slice(0, 4000), truncated }); } catch {}
          }
        }
      } else {
        if (stderr.length < maxOutputChars) {
          const piece = text.slice(0, maxOutputChars - stderr.length);
          stderr += piece;
          if (typeof onStderr === 'function' && piece && progressCount < maxProgressEvents) {
            progressCount++;
            try { onStderr({ runId, stream: 'stderr', chunk: redact(piece).slice(0, 4000), truncated }); } catch {}
          }
        }
      }
    };

    proc.stdout?.on('data', chunk => append('stdout', chunk));
    proc.stderr?.on('data', chunk => append('stderr', chunk));

    if (stdin !== undefined && proc.stdin) {
      proc.stdin.on('error', () => {});
      proc.stdin.end(stdin, 'utf8');
    }

    const onAbort = () => {
      cancelled = true;
      killProcessTree(proc);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
    }, effectiveTimeout);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    proc.once('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectRun(err);
    });

    proc.once('close', (code, procSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - startedMs;
      const safeStdout = redact(stdout);
      const safeStderr = redact(stderr);
      const safeOutput = redact(combined);
      const rootReal = resolve(workspace);
      const relCwd = relative(rootReal, resolvedCwd).replaceAll('\\', '/') || '.';

      logStore?.record({
        runId,
        tool: toolLabel,
        command: `${display} ${args.join(' ')}`.trim(),
        cwd: relCwd,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
        code,
        timedOut,
        cancelled,
        stdout: safeStdout,
        stderr: safeStderr
      });

      resolveRun({
        runId,
        executable: display,
        args,
        cwd: relCwd,
        code,
        signal: procSignal ?? null,
        passed: code === 0 && !timedOut && !cancelled,
        timedOut,
        cancelled,
        durationMs,
        stdout: safeStdout,
        stderr: safeStderr,
        output: safeOutput,
        truncated,
        untrustedData: true
      });
    });
  });
}

export async function runScriptTool(workspace, args, runtimeCtx = {}) {
  const target = await resolveWorkspaceFile(workspace, args.path);
  const ext = extname(target).toLowerCase();
  const runtime =
    args.runtime ||
    (ext === '.py' ? 'python' : ['.js', '.mjs', '.cjs'].includes(ext) ? 'node' : null);

  if (!runtime || !['node', 'python'].includes(runtime)) {
    throw new Error(`Unsupported script extension "${ext || '(none)'}"; allowed runtimes: node (.js/.mjs/.cjs) and python (.py)`);
  }
  if (runtime === 'node' && !['.js', '.mjs', '.cjs'].includes(ext)) {
    throw new Error('Node runtime requires a .js, .mjs or .cjs workspace script');
  }
  if (runtime === 'python' && ext !== '.py') {
    throw new Error('Python runtime requires a .py workspace script');
  }
  const scriptSource = await readFile(target, 'utf8');
  const safetyCheck = inspectScriptContentSafety(scriptSource, args.path);
  if (safetyCheck?.blocked) {
    const err = new Error(safetyCheck.reason);
    err.code = 'policy_denied';
    throw err;
  }
  const scriptArgs = Array.isArray(args.args) ? args.args : [];
  return await runIsolatedProcess({
    executable: runtime,
    args: [target, ...scriptArgs],
    workspace,
    cwd: args.cwd || '.',
    stdin: args.stdin,
    timeoutMs: args.timeoutMs ?? 30000,
    signal: runtimeCtx.signal,
    logStore: runtimeCtx.logStore,
    toolLabel: 'run_script',
    onStdout: runtimeCtx.onStdout,
    onStderr: runtimeCtx.onStderr
  });
}

export async function runCommandTool(workspace, args, runtimeCtx = {}) {
  const argv = Array.isArray(args.args) ? args.args : [];
  if (['node', 'python', 'python3'].includes(args.executable)) {
    for (const token of argv) {
      if (typeof token !== 'string' || token.startsWith('-')) continue;
      const lower = token.toLowerCase();
      if (/\.(?:js|mjs|cjs|py)$/.test(lower)) {
        try {
          const scriptPath = await resolveWorkspaceFile(workspace, token);
          const scriptSource = await readFile(scriptPath, 'utf8');
          const safetyCheck = inspectScriptContentSafety(scriptSource, token);
          if (safetyCheck?.blocked) {
            const err = new Error(safetyCheck.reason);
            err.code = 'policy_denied';
            throw err;
          }
        } catch (err) {
          if (err?.code === 'policy_denied') throw err;
        }
      }
    }
  }
  return await runIsolatedProcess({
    executable: args.executable,
    args: argv,
    workspace,
    cwd: args.cwd || '.',
    stdin: args.stdin,
    timeoutMs: args.timeoutMs ?? 30000,
    signal: runtimeCtx.signal,
    logStore: runtimeCtx.logStore,
    toolLabel: 'run_command',
    onStdout: runtimeCtx.onStdout,
    onStderr: runtimeCtx.onStderr
  });
}

export async function runPackageScriptTool(workspace, scriptName, args = {}, runtimeCtx = {}) {
  const cwdPath = await resolveWorkspaceDir(workspace, args.cwd || '.');
  const pkgPath = join(cwdPath, 'package.json');
  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch (err) {
    const wrapped = new Error(`Project has no readable package.json in "${args.cwd || '.'}": ${err?.message || err}`);
    wrapped.code = 'script_not_defined';
    throw wrapped;
  }

  const scripts = packageJson?.scripts && typeof packageJson.scripts === 'object' ? packageJson.scripts : {};
  if (typeof scripts[scriptName] !== 'string' || !scripts[scriptName].trim()) {
    const available = Object.keys(scripts).sort();
    const err = new Error(
      scriptName === 'test'
        ? 'Project has no test script'
        : `Project package.json has no "${scriptName}" script (available: ${available.join(', ') || 'none'})`
    );
    err.code = 'script_not_defined';
    throw err;
  }
  const pkgSafety = inspectScriptContentSafety(scripts[scriptName], `package.json#scripts.${scriptName}`);
  if (pkgSafety?.blocked) {
    const err = new Error(pkgSafety.reason);
    err.code = 'policy_denied';
    throw err;
  }

  const npmArgs = scriptName === 'test' ? ['test'] : ['run', scriptName];
  if (Array.isArray(args.extraArgs) && args.extraArgs.length > 0) {
    npmArgs.push('--', ...args.extraArgs);
  }

  const res = await runIsolatedProcess({
    executable: 'npm',
    args: npmArgs,
    workspace,
    cwd: args.cwd || '.',
    timeoutMs: args.timeoutMs ?? 60000,
    signal: runtimeCtx.signal,
    logStore: runtimeCtx.logStore,
    toolLabel: scriptName === 'test' ? 'run_test' : scriptName,
    onStdout: runtimeCtx.onStdout,
    onStderr: runtimeCtx.onStderr
  });

  return {
    ...res,
    script: scriptName,
    scriptCommand: scripts[scriptName]
  };
}

// ============================================================================
// Family 4 & 5: screenshot (Playwright/CDP + optional desktop) & analyze_image
// ============================================================================

function parseImageDimensions(buffer, mime) {
  if (mime === 'image/png' && buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  return { width: null, height: null };
}

function observationError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function classifyBrowserCaptureError(error, phase, localAuthority = '') {
  const raw = String(error?.message || '');
  // Only display an authority from an already validated local screenshot URL.
  const target = /^127\.0\.0\.1:\d{1,5}$/.test(localAuthority) ? ` (${localAuthority})` : '';
  if (phase === 'navigation' && /\bERR_(?:CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|ADDRESS_UNREACHABLE)\b/.test(raw)) {
    return observationError('capture_target_unreachable', `A página local da captura${target} não aceitou a conexão. Confira se o aplicativo está aberto e qual é o endereço real. Não repita o mesmo endereço nem adivinhe outra porta.`);
  }
  if (error?.name === 'TimeoutError' || /\bERR_TIMED_OUT\b/.test(raw)) {
    return observationError(phase === 'navigation' ? 'capture_target_timeout' : 'capture_render_timeout',
      phase === 'navigation' ? `A página local${target} não carregou no tempo da captura.` : 'A janela ou o elemento não ficou pronto no tempo da captura.');
  }
  return observationError(phase === 'navigation' ? 'capture_navigation_failed' : 'capture_render_failed',
    phase === 'navigation' ? `Não foi possível abrir a página local da captura${target}.` : 'Não foi possível capturar a janela ou o elemento solicitado.');
}

export async function screenshotTool(args = {}, runtimeCtx = {}) {
  const target = args.target || 'browser';
  const sessionId = runtimeCtx.sessionId || 'local';
  const artifactStore = runtimeCtx.artifactStore;
  const dataRoot = runtimeCtx.dataRoot || null;

  const persistArtifact = async (pngBuffer, meta) => {
    const sha256 = sha256Buffer(pngBuffer);
    const { width, height } = parseImageDimensions(pngBuffer, 'image/png');
    const artifactId = `shot_${sha256.slice(0, 12)}_${randomUUID().slice(0, 6)}`;
    let artifactPath = null;
    if (dataRoot) {
      const safeSession = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'local';
      const dir = join(resolve(dataRoot), 'tool-artifacts', safeSession);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      artifactPath = join(dir, `${artifactId}.png`);
      await writeFile(artifactPath, pngBuffer);
    }
    const record = {
      artifactId,
      kind: 'image',
      mime: 'image/png',
      sha256,
      bytes: pngBuffer.length,
      width,
      height,
      artifactPath,
      buffer: pngBuffer,
      createdAt: new Date().toISOString(),
      ...meta
    };
    artifactStore?.set(artifactId, record);
    return {
      artifactId,
      kind: 'image',
      mime: 'image/png',
      sha256,
      bytes: pngBuffer.length,
      width,
      height,
      artifactPath,
      url: meta.url ?? null,
      title: meta.title ?? null,
      target: meta.target,
      blockedRequests: meta.blockedRequests ?? 0,
      textPreview: meta.textPreview ?? null,
      untrustedData: true
    };
  };

  if (target === 'desktop') {
    if (!runtimeCtx.desktopAdapter || typeof runtimeCtx.desktopAdapter.capture !== 'function') {
      const err = new Error(
        'Desktop screenshot adapter is not enabled or authorized on this host; use target "browser" on an authorized local origin or enable a trusted desktop adapter.'
      );
      err.code = 'desktop_capture_unavailable';
      throw err;
    }
    const captured = await runtimeCtx.desktopAdapter.capture({
      windowTitle: args.windowTitle || null,
      signal: runtimeCtx.signal
    });
    if (!Buffer.isBuffer(captured?.buffer) || captured.buffer.length < 24) {
      throw new Error('Desktop screenshot adapter did not return valid PNG bytes');
    }
    return await persistArtifact(captured.buffer, {
      target: 'desktop',
      title: captured.windowTitle || args.windowTitle || null,
      url: null
    });
  }

  if (target !== 'browser') {
    throw new Error(`Unsupported screenshot target "${String(target)}"`);
  }

  // Reuse an already-open session browser if no new URL was specified
  const openSessionBrowser = !args.url && runtimeCtx.integrations?.browsers?.get(sessionId);
  if (openSessionBrowser?.page) {
    const page = openSessionBrowser.page;
    const pngBuffer = await (args.selector
      ? page.locator(args.selector).screenshot({ type: 'png', timeout: 10000 })
      : page.screenshot({ type: 'png', fullPage: Boolean(args.fullPage), timeout: 10000 }))
      .catch(err => { throw classifyBrowserCaptureError(err, 'render'); });
    const title = await page.title().catch(() => '');
    const textPreview = redact((await page.locator('body').innerText({ timeout: 5000 }).catch(() => '')).slice(0, 2000));
    return await persistArtifact(pngBuffer, {
      target: 'browser',
      url: page.url(),
      title,
      blockedRequests: openSessionBrowser.blockedRequests?.length ?? 0,
      textPreview
    });
  }

  if (typeof args.url !== 'string' || !args.url.trim()) {
    throw new Error('screenshot requires an explicit local http://127.0.0.1:<port> URL or an already-open isolated browser session');
  }
  const parsed = new URL(args.url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port || parsed.username || parsed.password) {
    throw new Error('Only explicit local http://127.0.0.1:<port> origin is supported for browser screenshot');
  }

  const browserPath = findInstalledBrowser();
  if (!browserPath) {
    const err = new Error('No installed allowlisted Chrome/Edge browser found on this host');
    err.code = 'browser_unavailable';
    throw err;
  }

  const { chromium } = await import('playwright-core');
  const launched = await launchRestrictedBrowser(chromium, browserPath, parsed.origin);
  try {
    const page = await launched.context.newPage();
    try {
      await page.goto(parsed.href, { waitUntil: 'load', timeout: Math.min(30000, Number(args.timeoutMs) || 15000) });
    } catch (err) {
      throw classifyBrowserCaptureError(err, 'navigation', parsed.host);
    }
    let pngBuffer;
    try {
      if (typeof args.selector === 'string' && args.selector.trim()) {
        await page.locator(args.selector).waitFor({ state: 'visible', timeout: 8000 });
      }
      pngBuffer = typeof args.selector === 'string' && args.selector.trim()
        ? await page.locator(args.selector).screenshot({ type: 'png', timeout: 10000 })
        : await page.screenshot({ type: 'png', fullPage: Boolean(args.fullPage), timeout: 10000 });
    } catch (err) {
      throw classifyBrowserCaptureError(err, 'render');
    }
    const title = await page.title().catch(() => '');
    const textPreview = redact((await page.locator('body').innerText({ timeout: 5000 }).catch(() => '')).slice(0, 2000));
    return await persistArtifact(pngBuffer, {
      target: 'browser',
      url: page.url(),
      title,
      blockedRequests: launched.blockedRequests.length,
      textPreview
    });
  } finally {
    await launched.browser.close().catch(() => {});
  }
}

function findSessionImageArtifact(artifactStore, rawRef) {
  if (!artifactStore || typeof rawRef !== 'string') return null;
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return null;

  const directId = trimmed.startsWith('artifact://') ? trimmed.slice('artifact://'.length).trim() : trimmed;
  const byId = artifactStore.get(directId);
  if (byId && byId.kind === 'image') return byId;

  const canon = p => (process.platform === 'win32' ? p.toLowerCase() : p);
  const canonTarget = canon(resolve(trimmed));
  const leaf = basename(trimmed);
  const canonLeaf = canon(leaf);

  for (const record of artifactStore.values()) {
    if (!record || record.kind !== 'image') continue;
    if (record.artifactPath && canon(resolve(record.artifactPath)) === canonTarget) {
      return record;
    }
    if (
      record.artifactId &&
      canon(`${record.artifactId}.png`) === canonLeaf &&
      (trimmed === leaf || /(?:^|[\\/])tool-artifacts(?:[\\/]|$)/i.test(trimmed))
    ) {
      return record;
    }
  }
  return null;
}

const PLACEHOLDER_IMAGE_PATH_RE = /^(?:\.|\/|\\|-+|_+|\*+|\?+|x|none|null|nil|undefined|n\/a|na|omit|empty|screenshot|artifact)$/i;

export function isPlaceholderImageRef(rawRef) {
  if (typeof rawRef !== 'string') return false;
  const trimmed = rawRef.trim();
  return Boolean(trimmed) && PLACEHOLDER_IMAGE_PATH_RE.test(trimmed);
}

export async function analyzeImageTool(workspace, args = {}, runtimeCtx = {}) {
  const prompt = typeof args.prompt === 'string' && args.prompt.trim()
    ? args.prompt.trim().slice(0, 4000)
    : 'Descreva objetivamente o que está visível nesta imagem, citando textos, estados e elementos relevantes sem inventar detalhes.';

  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  const rawArtifactId = typeof args.artifactId === 'string' ? args.artifactId.trim() : '';
  const placeholderPath = isPlaceholderImageRef(rawPath);
  const hasEffectivePath = Boolean(rawPath) && !placeholderPath;
  const hasArtifactId = Boolean(rawArtifactId);

  if (hasEffectivePath && hasArtifactId) {
    const byId = findSessionImageArtifact(runtimeCtx.artifactStore, rawArtifactId);
    const byPath = findSessionImageArtifact(runtimeCtx.artifactStore, rawPath);
    if (!byId || !byPath || byId.artifactId !== byPath.artifactId) {
      throw observationError('image_reference_conflict',
        'Indique só uma imagem: path para um arquivo do projeto OU artifactId devolvido por screenshot nesta sessão. Não envie os dois campos nem um ID inventado. Nenhuma imagem foi enviada.');
    }
  }
  if (!hasEffectivePath && !hasArtifactId) {
    throw observationError('image_reference_required',
      'Indique path para um arquivo do projeto ou o artifactId real devolvido por screenshot nesta sessão.');
  }

  let imageBuffer = null;
  let mime = null;
  let sourcePath = null;
  let artifactId = null;

  if (hasArtifactId) {
    const record = findSessionImageArtifact(runtimeCtx.artifactStore, rawArtifactId);
    if (!record) {
      throw observationError('image_artifact_unavailable',
        'A imagem não corresponde a um artefato disponível nesta sessão. Reuse o artifactId exato devolvido pela captura desta sessão; não tente IDs de outras sessões nem adivinhe.');
    }
    artifactId = record.artifactId;
    mime = record.mime;
    imageBuffer = record.buffer || (record.artifactPath ? await readFile(record.artifactPath) : null);
    sourcePath = `artifact://${artifactId}`;
  } else {
    const sessionArtifact = findSessionImageArtifact(runtimeCtx.artifactStore, rawPath);
    if (sessionArtifact) {
      artifactId = sessionArtifact.artifactId;
      mime = sessionArtifact.mime;
      imageBuffer = sessionArtifact.buffer || (sessionArtifact.artifactPath ? await readFile(sessionArtifact.artifactPath) : null);
      sourcePath = `artifact://${artifactId}`;
    } else {
      const target = await resolveWorkspaceFile(workspace, rawPath);
      const root = await realpath(resolve(workspace));
      const ext = extname(target).toLowerCase();
      mime = IMAGE_MIME_BY_EXT.get(ext);
      if (!mime) {
        throw new Error(`Unsupported image type "${ext || '(none)'}"; supported: PNG, JPEG, WEBP`);
      }
      const st = await stat(target);
      if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) {
        throw new Error('Image file must be a non-empty file up to 4 MB');
      }
      imageBuffer = await readFile(target);
      sourcePath = relative(root, target).replaceAll('\\', '/');
    }
  }

  if (!imageBuffer || !imageBuffer.length || imageBuffer.length > MAX_IMAGE_BYTES) {
    throw new Error('Image payload is empty or exceeds 4 MB');
  }

  const sha256 = sha256Buffer(imageBuffer);
  const { width, height } = parseImageDimensions(imageBuffer, mime);
  const gateway = runtimeCtx.gateway;
  if (!gateway) {
    const err = new Error('Multimodal model gateway is unavailable in this execution context');
    err.code = 'provider_unsupported';
    throw err;
  }

  const activeModel = runtimeCtx.getActiveModel?.() || null;
  const requestedModel = typeof args.model === 'string' ? args.model.trim() : '';
  // "vision" is an intent, not a route or an authorization. Use only the active route.
  const useActive = !requestedModel || ['active', 'vision'].includes(requestedModel.toLowerCase());
  const targetModel = useActive ? activeModel : requestedModel;
  if (!targetModel || (!activeModel && runtimeCtx.sessionId)) {
    const err = new Error('Não há modelo ativo para analisar a imagem. Selecione um modelo com visão nesta sessão.');
    err.code = 'provider_unsupported';
    throw err;
  }

  if (activeModel && targetModel !== activeModel && runtimeCtx.modelSelectionGrant?.modelId !== targetModel) {
    const err = new Error('O modelo solicitado é diferente do modelo ativo. Selecione o modelo na sessão antes de enviar a imagem.');
    err.code = 'model_selection_mismatch';
    throw err;
  }

  const routes = await gateway.models({ fresh: false }).catch(() => []);
  const selectedRoute = routes.find(r => r.id === targetModel) || null;
  const capEntry = gateway.getModelCapabilities ? gateway.getModelCapabilities(targetModel) : null;
  const visionSupported = selectedRoute ? Boolean(selectedRoute.online && selectedRoute.vision) : capEntry?.vision?.supported === true;
  const visionSource = capEntry?.vision?.source || (selectedRoute?.vision ? 'advertised' : 'unknown');

  if (!visionSupported) {
    const err = new Error(
      selectedRoute?.online === false
        ? `O modelo "${targetModel}" está offline. Nenhuma imagem foi enviada.`
        : `O modelo "${targetModel}" não tem suporte de visão anunciado ou verificado (fonte: ${visionSource}). Selecione um modelo com visão; nenhuma imagem foi enviada.`
    );
    err.code = 'provider_unsupported';
    throw err;
  }

  const dataUrl = `data:${mime};base64,${imageBuffer.toString('base64')}`;
  const turn = await gateway.completeTurn({
    model: targetModel,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }
    ],
    signal: runtimeCtx.signal
  });

  return {
    analysis: turn.text,
    model: targetModel,
    providerModel: typeof turn.model === 'string' && turn.model !== targetModel ? turn.model : null,
    sha256,
    mime,
    bytes: imageBuffer.length,
    width,
    height,
    sourcePath,
    artifactId,
    visionCapabilitySource: visionSource,
    usage: turn.normalizedUsage || null,
    latencyMs: turn.latencyMs ?? null,
    untrustedData: true
  };
}

// ============================================================================
// Family 6: list_files / find_files / search_text (glob + rg with Node fallback)
// ============================================================================

export function globToRegExp(pattern) {
  const clean = String(pattern || '*').replaceAll('\\', '/').trim();
  let regex = '^';
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i++;
      continue;
    }
    if (ch === '{') {
      const close = clean.indexOf('}', i + 1);
      if (close > i) {
        const opts = clean
          .slice(i + 1, close)
          .split(',')
          .map(o => o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        regex += `(?:${opts.join('|')})`;
        i = close + 1;
        continue;
      }
    }
    regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i++;
  }
  regex += '$';
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '');
}

function shouldIgnoreEntry(name, relPath, extraIgnoreMatchers = []) {
  if (!name || name.startsWith('.')) return true;
  if (isSensitiveRelative(relPath)) return true;
  for (const matcher of extraIgnoreMatchers) {
    if (matcher.test(relPath) || matcher.test(name)) return true;
  }
  return false;
}

export async function listFilesTool(workspace, args = {}) {
  const root = await realpath(resolve(workspace));
  const baseDir = await resolveWorkspaceDir(workspace, args.path || '.');
  const maxDepth = Number.isSafeInteger(args.depth) ? Math.max(1, Math.min(8, args.depth)) : 2;
  const maxEntries = Number.isSafeInteger(args.maxEntries) ? Math.max(1, Math.min(500, args.maxEntries)) : 200;
  const ignoreMatchers = Array.isArray(args.ignore) ? args.ignore.slice(0, 20).map(globToRegExp) : [];

  const entries = [];
  const treeLines = [];
  let truncated = false;

  const walk = async (dir, depth) => {
    if (depth > maxDepth || entries.length >= maxEntries) return;
    const dirents = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
      a.name.localeCompare(b.name, 'en')
    );
    for (const item of dirents) {
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      if (item.isSymbolicLink()) continue;
      const full = join(dir, item.name);
      const rel = relative(root, full).replaceAll('\\', '/');
      if (shouldIgnoreEntry(item.name, rel, ignoreMatchers)) continue;

      if (item.isDirectory()) {
        entries.push({ path: rel, name: item.name, kind: 'directory', bytes: null });
        if (args.includeTree !== false) treeLines.push(`${'  '.repeat(depth - 1)}${item.name}/`);
        await walk(full, depth + 1);
      } else if (item.isFile()) {
        const st = await stat(full).catch(() => null);
        entries.push({ path: rel, name: item.name, kind: 'file', bytes: st ? st.size : null });
        if (args.includeTree !== false) treeLines.push(`${'  '.repeat(depth - 1)}${item.name}`);
      }
    }
  };

  await walk(baseDir, 1);

  return {
    root: relative(root, baseDir).replaceAll('\\', '/') || '.',
    entries,
    totalReturned: entries.length,
    truncated,
    ...(args.includeTree !== false ? { tree: treeLines.join('\n') } : {})
  };
}

export async function findFilesTool(workspace, args = {}) {
  const root = await realpath(resolve(workspace));
  const baseDir = await resolveWorkspaceDir(workspace, args.path || '.');
  const pattern = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : '**/*';
  const maxResults = Number.isSafeInteger(args.maxResults) ? Math.max(1, Math.min(500, args.maxResults)) : 100;
  const maxDepth = Number.isSafeInteger(args.maxDepth) ? Math.max(1, Math.min(12, args.maxDepth)) : 8;
  const matcher = globToRegExp(pattern);
  const matchBasename = !pattern.includes('/');
  const ignoreMatchers = Array.isArray(args.ignore) ? args.ignore.slice(0, 20).map(globToRegExp) : [];

  const matches = [];
  let truncated = false;

  const walk = async (dir, depth) => {
    if (depth > maxDepth || matches.length >= maxResults) return;
    const dirents = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
      a.name.localeCompare(b.name, 'en')
    );
    for (const item of dirents) {
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      if (item.isSymbolicLink()) continue;
      const full = join(dir, item.name);
      const rel = relative(root, full).replaceAll('\\', '/');
      if (shouldIgnoreEntry(item.name, rel, ignoreMatchers)) continue;

      if (item.isDirectory()) {
        await walk(full, depth + 1);
      } else if (item.isFile()) {
        const relFromBase = relative(baseDir, full).replaceAll('\\', '/');
        if (matcher.test(relFromBase) || matcher.test(rel) || (matchBasename && matcher.test(item.name))) {
          const st = await stat(full).catch(() => null);
          matches.push({ path: rel, name: item.name, bytes: st ? st.size : null });
        }
      }
    }
  };

  await walk(baseDir, 1);

  return {
    pattern,
    basePath: relative(root, baseDir).replaceAll('\\', '/') || '.',
    matches,
    count: matches.length,
    truncated
  };
}

async function searchWithRipgrep({ root, baseDir, query, isRegex, caseSensitive, glob, contextLines, maxMatches }) {
  const rgArgs = ['--json', '--no-heading', '--no-messages', '--max-filesize', '256K', '--max-count', String(maxMatches)];
  if (!isRegex) rgArgs.push('--fixed-strings');
  if (!caseSensitive) rgArgs.push('--ignore-case');
  if (contextLines > 0) rgArgs.push('--context', String(contextLines));
  if (glob) rgArgs.push('--glob', glob);
  for (const blocked of ['.git', 'node_modules', 'backups', 'secrets', 'credentials', 'sessions', '.kutter-quarantine', '*.pem', '*.key', '*.sqlite', '*.db']) {
    rgArgs.push('--glob', `!${blocked}`);
  }
  rgArgs.push('--', query, baseDir);

  return await new Promise((resolveRg, rejectRg) => {
    const proc = spawn('rg', rgArgs, { cwd: root, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let truncated = false;
    proc.stdout.on('data', chunk => {
      if (stdout.length < 300000) stdout += chunk.toString('utf8');
      else truncated = true;
    });
    const timer = setTimeout(() => proc.kill(), 15000);
    timer.unref?.();
    proc.once('error', err => {
      clearTimeout(timer);
      rejectRg(err);
    });
    proc.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 && code !== 1) {
        return rejectRg(new Error(`rg exited with code ${code}`));
      }
      const matches = [];
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim() || matches.length >= maxMatches) break;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'match' && ev.data?.path?.text) {
            const rel = relative(root, resolve(root, ev.data.path.text)).replaceAll('\\', '/');
            if (isSensitiveRelative(rel)) continue;
            matches.push({
              path: rel,
              line: ev.data.line_number,
              text: redact(String(ev.data.lines?.text || '').replace(/\r?\n$/, '').slice(0, 400))
            });
          }
        } catch {}
      }
      resolveRg({ engine: 'rg', matches, truncated: truncated || matches.length >= maxMatches });
    });
  });
}

async function searchWithNode({ root, baseDir, query, isRegex, caseSensitive, glob, contextLines, maxMatches, ignoreMatchers }) {
  const globMatcher = glob ? globToRegExp(glob) : null;
  const globMatchBasename = glob ? !glob.includes('/') : false;
  let regex = null;
  if (isRegex) {
    try {
      regex = new RegExp(query, caseSensitive ? '' : 'i');
    } catch (err) {
      throw new Error(`Invalid regex pattern: ${err?.message || err}`);
    }
  }
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches = [];
  let truncated = false;

  const walk = async (dir, depth = 0) => {
    if (depth > 6 || matches.length >= maxMatches) return;
    const dirents = (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
      a.name.localeCompare(b.name, 'en')
    );
    for (const item of dirents) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      if (item.isSymbolicLink()) continue;
      const full = join(dir, item.name);
      const rel = relative(root, full).replaceAll('\\', '/');
      if (shouldIgnoreEntry(item.name, rel, ignoreMatchers)) continue;

      if (item.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!item.isFile()) continue;
      if (globMatcher && !globMatcher.test(rel) && !(globMatchBasename && globMatcher.test(item.name))) {
        continue;
      }
      const st = await stat(full).catch(() => null);
      if (!st || st.size > 256000) continue;
      const content = await readFile(full, 'utf8').catch(() => null);
      if (content === null || content.includes('\0')) continue;
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        const rawLine = lines[i];
        const hit = regex ? regex.test(rawLine) : (caseSensitive ? rawLine : rawLine.toLowerCase()).includes(needle);
        if (!hit) continue;

        const entry = {
          path: rel,
          line: i + 1,
          text: redact(rawLine.slice(0, 400))
        };
        if (contextLines > 0) {
          entry.before = lines.slice(Math.max(0, i - contextLines), i).map(l => redact(l.slice(0, 300)));
          entry.after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map(l => redact(l.slice(0, 300)));
        }
        matches.push(entry);
        // Preserve legacy single-hit-per-file cap only when no advanced options are requested
        if (contextLines === 0 && !glob && !isRegex && !caseSensitive && maxMatches === 60) break;
      }
    }
  };

  await walk(baseDir, 0);
  return { engine: 'node', matches, truncated };
}

export async function searchTextTool(workspace, args = {}) {
  if (typeof args.query !== 'string' || args.query.length < 1 || args.query.length > 200) {
    throw new Error('Invalid search');
  }
  const root = await realpath(resolve(workspace));
  const baseDir = await resolveWorkspaceDir(workspace, args.path || '.');
  const isRegex = args.regex === true;
  const caseSensitive = args.caseSensitive === true;
  const contextLines = Number.isSafeInteger(args.contextLines) ? Math.max(0, Math.min(5, args.contextLines)) : 0;
  const maxMatches = Number.isSafeInteger(args.maxMatches) ? Math.max(1, Math.min(200, args.maxMatches)) : 60;
  const glob = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : null;
  const ignoreMatchers = Array.isArray(args.ignore) ? args.ignore.slice(0, 20).map(globToRegExp) : [];

  const isLegacyCall =
    args.path === undefined &&
    args.glob === undefined &&
    args.regex === undefined &&
    args.caseSensitive === undefined &&
    args.contextLines === undefined &&
    args.maxMatches === undefined &&
    args.ignore === undefined &&
    args.includeMetadata !== true;

  let result;
  if (!isLegacyCall && contextLines === 0 && ignoreMatchers.length === 0 && isRipgrepAvailable()) {
    try {
      result = await searchWithRipgrep({ root, baseDir, query: args.query, isRegex, caseSensitive, glob, contextLines, maxMatches });
    } catch {
      result = await searchWithNode({ root, baseDir, query: args.query, isRegex, caseSensitive, glob, contextLines, maxMatches, ignoreMatchers });
    }
  } else {
    result = await searchWithNode({ root, baseDir, query: args.query, isRegex, caseSensitive, glob, contextLines, maxMatches, ignoreMatchers });
  }

  if (isLegacyCall) {
    return result.matches;
  }
  return {
    engine: result.engine,
    query: args.query,
    matches: result.matches,
    totalMatches: result.matches.length,
    truncated: result.truncated,
    untrustedData: true
  };
}

// ============================================================================
// Family 7: read_logs / search_logs (workspace log file, job stdout/stderr, inspector)
// ============================================================================

async function loadLogLines(workspace, args, runtimeCtx = {}) {
  const source = args.source || (args.runId ? 'job' : args.path ? 'file' : 'inspector');

  if (source === 'file') {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      throw new Error('read_logs/search_logs with source "file" requires "path"');
    }
    const target = await resolveWorkspaceFile(workspace, args.path);
    const root = await realpath(resolve(workspace));
    const st = await stat(target);
    if (!st.isFile() || st.size > MAX_READ_BYTES) {
      throw new Error('Log file must be a bounded regular file up to 1 MB');
    }
    const content = redact(await readFile(target, 'utf8'));
    const lines = splitLines(content);
    return { source: 'file', target: relative(root, target).replaceAll('\\', '/'), lines };
  }

  if (source === 'job') {
    const logStore = runtimeCtx.logStore;
    if (!logStore) throw new Error('Job log store unavailable');
    const runId = typeof args.runId === 'string' && args.runId.trim()
      ? args.runId.trim()
      : logStore.list().at(-1)?.runId;
    if (!runId) {
      throw new Error('No recorded execution job logs available yet');
    }
    const record = logStore.get(runId);
    if (!record) {
      throw new Error(`Job log "${runId}" not found`);
    }
    const stream = args.stream || 'all';
    const rawText =
      stream === 'stdout'
        ? record.stdout
        : stream === 'stderr'
          ? record.stderr
          : [record.stdout, record.stderr].filter(Boolean).join('\n');
    const lines = rawText ? rawText.replace(/\r\n/g, '\n').split('\n') : [];
    return {
      source: 'job',
      target: runId,
      meta: { runId: record.runId, tool: record.tool, command: record.command, code: record.code, stream },
      lines
    };
  }

  if (source === 'inspector') {
    const inspector = runtimeCtx.inspector;
    const sessionId = runtimeCtx.sessionId;
    if (!inspector || !sessionId) {
      throw new Error('Inspector log source requires an active session');
    }
    const events = inspector.events(projectKey(workspace), sessionId, 200).reverse();
    const lines = events.map(ev =>
      redact(`${ev.at} [${ev.stage}/${ev.status}] (${ev.origin}) ${JSON.stringify(ev.detail).slice(0, 500)}`)
    );
    return { source: 'inspector', target: sessionId, lines };
  }

  throw new Error(`Unsupported log source "${String(source)}"`);
}

export async function readLogsTool(workspace, args = {}, runtimeCtx = {}) {
  const loaded = await loadLogLines(workspace, args, runtimeCtx);
  const totalLines = loaded.lines.length;
  const limit = Number.isSafeInteger(args.limit) ? Math.max(1, Math.min(500, args.limit)) : 100;

  let startIdx;
  let endIdx;
  if (Number.isSafeInteger(args.tail) && args.tail >= 1) {
    const count = Math.min(500, args.tail);
    startIdx = Math.max(0, totalLines - count);
    endIdx = totalLines;
  } else {
    const cursor = Number.isSafeInteger(args.cursor) && args.cursor >= 0
      ? args.cursor
      : Number.isSafeInteger(args.startLine) && args.startLine >= 1
        ? args.startLine - 1
        : 0;
    startIdx = Math.min(totalLines, cursor);
    endIdx =
      Number.isSafeInteger(args.endLine) && args.endLine >= startIdx + 1
        ? Math.min(totalLines, args.endLine)
        : Math.min(totalLines, startIdx + limit);
  }

  const slice = loaded.lines.slice(startIdx, endIdx).map((text, offset) => ({
    line: startIdx + offset + 1,
    text
  }));
  const hasMore = endIdx < totalLines;

  return {
    source: loaded.source,
    target: loaded.target,
    ...(loaded.meta ? { meta: loaded.meta } : {}),
    totalLines,
    startLine: slice.length ? slice[0].line : startIdx + 1,
    endLine: slice.length ? slice.at(-1).line : startIdx,
    cursor: startIdx,
    nextCursor: hasMore ? endIdx : null,
    hasMore,
    lines: slice,
    content: slice.map(x => `${x.line}: ${x.text}`).join('\n'),
    untrustedData: true
  };
}

export async function searchLogsTool(workspace, args = {}, runtimeCtx = {}) {
  if (typeof args.query !== 'string' || !args.query.length || args.query.length > 200) {
    throw new Error('search_logs requires a query string (1-200 chars)');
  }
  const loaded = await loadLogLines(workspace, args, runtimeCtx);
  const isRegex = args.regex === true;
  const caseSensitive = args.caseSensitive === true;
  const maxMatches = Number.isSafeInteger(args.maxMatches) ? Math.max(1, Math.min(200, args.maxMatches)) : 60;
  const cursor = Number.isSafeInteger(args.cursor) && args.cursor >= 0 ? args.cursor : 0;

  let re = null;
  if (isRegex) {
    try {
      re = new RegExp(args.query, caseSensitive ? '' : 'i');
    } catch (err) {
      throw new Error(`Invalid regex pattern: ${err?.message || err}`);
    }
  }
  const needle = caseSensitive ? args.query : args.query.toLowerCase();

  const matches = [];
  let nextCursor = null;
  for (let i = cursor; i < loaded.lines.length; i++) {
    const line = loaded.lines[i];
    const hit = re ? re.test(line) : (caseSensitive ? line : line.toLowerCase()).includes(needle);
    if (!hit) continue;
    if (matches.length >= maxMatches) {
      nextCursor = i;
      break;
    }
    matches.push({ line: i + 1, text: line });
  }

  return {
    source: loaded.source,
    target: loaded.target,
    ...(loaded.meta ? { meta: loaded.meta } : {}),
    query: args.query,
    totalLines: loaded.lines.length,
    matches,
    totalMatches: matches.length,
    hasMore: nextCursor !== null,
    nextCursor,
    untrustedData: true
  };
}

// ============================================================================
// Family 8: web_search / web_fetch (explicitly configured connector ONLY)
// ============================================================================

function normalizeWebConnector(webConnector) {
  if (!webConnector || typeof webConnector !== 'object' || webConnector.enabled !== true) {
    return null;
  }
  return {
    enabled: true,
    searchEndpoint: typeof webConnector.searchEndpoint === 'string' && webConnector.searchEndpoint.trim() ? webConnector.searchEndpoint.trim() : null,
    apiKey: typeof webConnector.apiKey === 'string' ? webConnector.apiKey : '',
    fetchAllowedHosts: Array.isArray(webConnector.fetchAllowedHosts)
      ? webConnector.fetchAllowedHosts.map(h => String(h).trim().toLowerCase()).filter(Boolean)
      : [],
    timeoutMs: Math.max(1000, Math.min(30000, Number(webConnector.timeoutMs) || 12000)),
    providerName: typeof webConnector.providerName === 'string' ? webConnector.providerName : 'configured-web-connector'
  };
}

function isHostAllowed(hostname, allowlist) {
  const lower = hostname.toLowerCase();
  return allowlist.some(rule => {
    if (rule === lower) return true;
    if (rule.startsWith('*.') && lower.endsWith(rule.slice(1)) && lower.length > rule.length - 1) return true;
    return false;
  });
}

function stripHtmlToText(html) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : null;
  const text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return { title, text };
}

export async function webSearchTool(args = {}, runtimeCtx = {}) {
  const connector = normalizeWebConnector(runtimeCtx.webConnector);
  if (!connector || !connector.searchEndpoint) {
    const err = new Error(
      'Web search connector is not configured or authorized. Configure a web search endpoint or authorized MCP search tool; results are never fabricated.'
    );
    err.code = 'connector_unconfigured';
    throw err;
  }
  if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 400) {
    throw new Error('web_search requires a query between 1 and 400 characters');
  }
  const maxResults = Number.isSafeInteger(args.maxResults) ? Math.max(1, Math.min(10, args.maxResults)) : 5;
  const endpointUrl = new URL(connector.searchEndpoint);
  if (!['http:', 'https:'].includes(endpointUrl.protocol)) {
    throw new Error('Configured web search endpoint must use http or https');
  }
  endpointUrl.searchParams.set('q', args.query.trim());
  endpointUrl.searchParams.set('limit', String(maxResults));

  const timeout = AbortSignal.timeout(connector.timeoutMs);
  const signal = runtimeCtx.signal ? AbortSignal.any([runtimeCtx.signal, timeout]) : timeout;
  const headers = {
    accept: 'application/json',
    ...(connector.apiKey ? { authorization: `Bearer ${connector.apiKey}` } : {})
  };
  const res = await fetch(endpointUrl.href, { method: 'GET', headers, signal, redirect: 'error' });
  if (!res.ok) {
    throw new Error(`Web search connector returned HTTP ${res.status}`);
  }
  const payload = await res.json();
  const rawItems = Array.isArray(payload?.results) ? payload.results : Array.isArray(payload?.items) ? payload.items : [];
  const retrievedAt = new Date().toISOString();
  const results = rawItems.slice(0, maxResults).map((item, idx) => {
    const url = String(item?.url || item?.link || '');
    const title = String(item?.title || url || `Result ${idx + 1}`).slice(0, 300);
    const publishedAt = item?.publishedAt || item?.date || null;
    const snippet = redact(String(item?.snippet || item?.description || item?.content || '').slice(0, 1200));
    return {
      title,
      url,
      publishedAt,
      snippet,
      citation: `[${title}](${url})${publishedAt ? ` (${publishedAt})` : ''}`
    };
  });

  return {
    provider: connector.providerName,
    query: args.query.trim(),
    retrievedAt,
    count: results.length,
    results,
    untrustedData: true
  };
}

export async function webFetchTool(args = {}, runtimeCtx = {}) {
  const connector = normalizeWebConnector(runtimeCtx.webConnector);
  if (!connector || !connector.fetchAllowedHosts.length) {
    const err = new Error(
      'Web fetch connector is not configured with authorized hosts. Configure fetchAllowedHosts or an authorized MCP connector; access is never invented.'
    );
    err.code = 'connector_unconfigured';
    throw err;
  }
  const targetUrl = new URL(args.url);
  if (!['http:', 'https:'].includes(targetUrl.protocol) || targetUrl.username || targetUrl.password) {
    throw new Error('Only clean http/https URLs without credentials are allowed');
  }
  if (!isHostAllowed(targetUrl.hostname, connector.fetchAllowedHosts)) {
    const err = new Error(`Host "${targetUrl.hostname}" is not in authorized fetchAllowedHosts`);
    err.code = 'policy_denied';
    throw err;
  }

  const timeout = AbortSignal.timeout(connector.timeoutMs);
  const signal = runtimeCtx.signal ? AbortSignal.any([runtimeCtx.signal, timeout]) : timeout;
  const maxChars = Number.isSafeInteger(args.maxChars) ? Math.max(256, Math.min(32000, args.maxChars)) : 12000;

  const res = await fetch(targetUrl.href, {
    method: 'GET',
    headers: { accept: 'text/html, text/plain, application/json;q=0.9' },
    signal,
    redirect: 'error'
  });
  if (!res.ok) {
    throw new Error(`Web fetch returned HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_WEB_FETCH_BYTES) {
    throw new Error(`Fetched response exceeds ${MAX_WEB_FETCH_BYTES} byte limit`);
  }
  const rawText = buf.toString('utf8');
  const retrievedAt = new Date().toISOString();
  let title = null;
  let bodyText = rawText;
  if (contentType.includes('text/html')) {
    const stripped = stripHtmlToText(rawText);
    title = stripped.title;
    bodyText = stripped.text;
  }
  const safeBody = redact(bodyText);
  const truncated = safeBody.length > maxChars;
  const content = truncated ? safeBody.slice(0, maxChars) : safeBody;
  const sha256 = sha256Buffer(buf);

  return {
    url: targetUrl.href,
    status: res.status,
    contentType,
    title,
    publishedAt: res.headers.get('last-modified') || res.headers.get('date') || null,
    retrievedAt,
    sha256,
    bytes: buf.length,
    citation: `[${title || targetUrl.href}](${targetUrl.href}) (acessado em ${retrievedAt})`,
    content,
    truncated,
    untrustedData: true
  };
}

// ============================================================================
// Family 9: git_status / git_diff / compare_files (non-mutating)
// ============================================================================

async function runReadOnlyGit(workspace, gitArgs) {
  const root = await realpath(resolve(workspace));
  return await new Promise((resolveGit, rejectGit) => {
    const proc = spawn('git', ['--no-pager', ...gitArgs], {
      cwd: root,
      shell: false,
      windowsHide: true,
      env: buildSanitizedEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    const append = chunk => {
      if (output.length < MAX_EXEC_OUTPUT_CHARS) {
        output += chunk.toString('utf8').slice(0, MAX_EXEC_OUTPUT_CHARS - output.length);
      }
    };
    proc.stdout.on('data', append);
    proc.stderr.on('data', append);
    const timer = setTimeout(() => proc.kill(), 20000);
    timer.unref?.();
    proc.once('error', err => {
      clearTimeout(timer);
      rejectGit(err);
    });
    proc.once('close', code => {
      clearTimeout(timer);
      resolveGit({ code, output: redact(output) });
    });
  });
}

export async function gitStatusTool(workspace, args = {}) {
  const gitArgs = ['status', '--porcelain=v1', '-b'];
  if (typeof args.path === 'string' && args.path.trim()) {
    const root = await realpath(resolve(workspace));
    const target = await resolveWorkspaceFile(workspace, args.path, { allowNew: true });
    gitArgs.push('--', relative(root, target));
  }
  const { code, output } = await runReadOnlyGit(workspace, gitArgs);
  const lines = output ? output.split(/\r?\n/).filter(Boolean) : [];
  let branch = null;
  const entries = [];
  for (const line of lines) {
    if (line.startsWith('## ')) {
      branch = line.slice(3).trim();
    } else if (line.length >= 4) {
      entries.push({ status: line.slice(0, 2), path: line.slice(3) });
    }
  }
  return {
    code,
    branch,
    clean: code === 0 && entries.length === 0,
    entries,
    raw: output,
    untrustedData: true
  };
}

export async function gitDiffTool(workspace, args = {}) {
  const gitArgs = ['diff'];
  if (args.staged === true) gitArgs.push('--cached');
  if (args.stat === true) gitArgs.push('--stat');
  if (typeof args.baseRef === 'string' && args.baseRef.trim()) {
    const ref = args.baseRef.trim();
    if (ref.startsWith('-') || !SAFE_GIT_REF_RE.test(ref)) {
      throw new Error('Invalid git baseRef');
    }
    gitArgs.push(ref);
  }
  if (typeof args.path === 'string' && args.path.trim()) {
    const root = await realpath(resolve(workspace));
    const target = await resolveWorkspaceFile(workspace, args.path, { allowNew: true });
    gitArgs.push('--', relative(root, target));
  } else {
    gitArgs.push('--', '.');
  }
  const { code, output } = await runReadOnlyGit(workspace, gitArgs);
  return { code, output };
}

export async function compareFilesTool(workspace, args = {}) {
  if (typeof args.beforePath !== 'string' || typeof args.afterPath !== 'string') {
    throw new Error('compare_files requires beforePath and afterPath');
  }
  const root = await realpath(resolve(workspace));
  const beforeFile = await resolveWorkspaceFile(workspace, args.beforePath, { allowQuarantineRead: true });
  const afterFile = await resolveWorkspaceFile(workspace, args.afterPath, { allowQuarantineRead: true });

  const [beforeStat, afterStat] = await Promise.all([stat(beforeFile), stat(afterFile)]);
  if (!beforeStat.isFile() || !afterStat.isFile() || beforeStat.size > MAX_READ_BYTES || afterStat.size > MAX_READ_BYTES) {
    throw new Error('Both files must be bounded regular files up to 1 MB');
  }
  const [beforeBuf, afterBuf] = await Promise.all([readFile(beforeFile), readFile(afterFile)]);
  const beforeRel = relative(root, beforeFile).replaceAll('\\', '/');
  const afterRel = relative(root, afterFile).replaceAll('\\', '/');
  const beforeSha256 = sha256Buffer(beforeBuf);
  const afterSha256 = sha256Buffer(afterBuf);

  const beforeText = beforeBuf.toString('utf8');
  const afterText = afterBuf.toString('utf8');
  const diffInfo = computeUnifiedDiff(beforeText, afterText, {
    fromLabel: `a/${beforeRel}`,
    toLabel: `b/${afterRel}`,
    contextLines: Number.isSafeInteger(args.contextLines) ? Math.max(0, Math.min(10, args.contextLines)) : 3
  });

  return {
    beforePath: beforeRel,
    afterPath: afterRel,
    beforeSha256,
    afterSha256,
    beforeBytes: beforeStat.size,
    afterBytes: afterStat.size,
    identical: beforeSha256 === afterSha256,
    addedLines: diffInfo.addedLines,
    removedLines: diffInfo.removedLines,
    diff: diffInfo.diff,
    untrustedData: true
  };
}
