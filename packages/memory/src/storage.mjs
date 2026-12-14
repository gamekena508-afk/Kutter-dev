import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const workspace = realpathSync(resolve(import.meta.dirname, '../../..'));
const databaseIds = new Map([['memory.sqlite', 0x4b4d3136], ['evolution.sqlite', 0x4b453137]]);
const credential = /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:Bearer|Basic)\s+[\w.+/=~-]+|\b(?:sk-(?:proj-|ant-)?[\w-]{10,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{8,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]{5,}\.[\w-]+\.[\w-]+)|(?:password|passwd|senha|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|token|secret|authorization|cookie|credentials?)["'\s]*[:=]|:\/\/[^/\s]+:[^/\s]+@/i;

// For explicitly supplied, already sanitized user data. Never echo a rejected value.
export function safeText(value, maxBytes = 4096) {
  if (typeof value !== 'string' || value.length > maxBytes || Buffer.byteLength(value) > maxBytes || !value.trim() ||
      !value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new Error('Invalid text or byte limit exceeded');
  }
  const normalized = value.normalize('NFKC');
  const credentialFlag = /--(?:[\w-]*[-_])?(?:password|passwd|token|secret|api[-_]?key)(?:\s+|=)\S/i;
  if (credential.test(normalized) || credentialFlag.test(normalized)) {
    throw new Error('Possible secret or credential rejected');
  }
  return value;
}

export function identifier(value) {
  safeText(value, 96);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) throw new Error('Invalid identifier');
  return value;
}

function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function pathParts(path) {
  if (typeof path !== 'string' || !isAbsolute(path) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) {
    throw new Error('An absolute local data path is required');
  }
  const { root } = parse(path);
  const parts = path.slice(root.length).split(process.platform === 'win32' ? /[\\/]/ : '/').filter(Boolean);
  if (!parts.length || parts.some(part => /^(?:\.{1,2}|\.git)$/i.test(part) ||
      /[. ]$|[<>:"|?*\x00-\x1f]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('Unsafe data path');
  }
  return { root, parts };
}

function within(parent, child) {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function directory(path, create) {
  const { root, parts } = pathParts(path);
  if (within(workspace, resolve(path)) || within(resolve(path), workspace)) {
    throw new Error('Data directory must be outside the project workspace');
  }
  let current = root;
  for (const part of parts) {
    if (stat(join(current, '.git'))) throw new Error('Repository data path rejected');
    current = join(current, part);
    if (create && !stat(current)) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const info = lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('Linked or non-canonical data directory rejected');
    }
  }
  if (relative(current, realpathSync.native(current)) !== '') throw new Error('Non-canonical data path');
  if (stat(join(current, '.git'))) throw new Error('Repository data path rejected');
  return current;
}

export function safeDirectory(path) {
  return directory(path, true);
}

export function safeFile(path) {
  pathParts(path);
  directory(dirname(path), false);
  const info = stat(path);
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
      relative(path, realpathSync.native(path)) !== '')) throw new Error('Unsafe data file or link');
  return path;
}

// Package-internal bootstrap. DB filenames and pragmas never come from service requests.
export function openDatabase(dataDir, filename) {
  const applicationId = databaseIds.get(filename);
  if (!applicationId) throw new Error('Unknown database');
  const root = safeDirectory(dataDir);
  const path = safeFile(join(root, filename));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = safeFile(path + suffix);
    if (stat(sidecar) && !stat(path)) throw new Error('Orphaned SQLite sidecar');
  }
  const db = new DatabaseSync(path, { allowExtension: false, timeout: 3000 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    const id = db.prepare('PRAGMA application_id').get().application_id;
    if (id !== applicationId) {
      if (id || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw new Error('Unrecognized database');
      db.exec(`PRAGMA application_id=${applicationId}`);
    }
    db.exec('COMMIT');
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') throw new Error('WAL unavailable');
    db.exec('PRAGMA synchronous=FULL; PRAGMA max_page_count=16384; PRAGMA wal_autocheckpoint=128; PRAGMA journal_size_limit=2097152');
    return { db, root };
  } catch (error) {
    db.close();
    throw error;
  }
}
