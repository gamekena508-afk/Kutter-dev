import { closeSync, fstatSync, fsyncSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { safeDirectory, safeFile } from '../../memory/src/storage.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function paths(root, proposal, version) {
  // Only generated UUIDs, integers and digests become path components.
  const directory = join(root, 'skills', digest(proposal.project_id), `v${version}-${proposal.id}`);
  return { directory, skillPath: join(directory, 'SKILL.md'), manifestPath: join(directory, 'manifest.json') };
}

function readBytes(file) {
  const fd = openSync(safeFile(file), 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32768) throw new Error('Unsafe skill artifact');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('Truncated skill artifact');
      offset += count;
    }
    if (fstatSync(fd).size !== bytes.length) throw new Error('Changed skill artifact');
    return bytes;
  } finally { closeSync(fd); }
}

export function checkedArtifacts(location, manifestBytes) {
  const manifest = JSON.parse(manifestBytes);
  if (!readBytes(location.manifestPath).equals(Buffer.from(manifestBytes))) throw new Error('Manifest integrity failure');
  const bytes = readBytes(location.skillPath);
  if (digest(bytes) !== manifest.sha256) throw new Error('Skill integrity failure');
  return bytes.toString('utf8');
}

function place(file, content) {
  const destination = safeFile(file);
  try { writeFileSync(destination, content, { flag: 'wx', mode: 0o600, flush: true }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // The SQLite writer lock serializes publishers. Finish an interrupted prefix
    // only when it matches the exact bytes this operator has approved.
    const existing = readBytes(file);
    const expected = Buffer.from(content);
    if (!existing.equals(expected.subarray(0, existing.length))) throw new Error('Conflicting skill artifact');
    if (existing.length === expected.length) return;
    const fd = openSync(safeFile(file), 'a');
    try {
      if (fstatSync(fd).size !== existing.length) throw new Error('Changed skill artifact');
      writeFileSync(fd, expected.subarray(existing.length));
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
}

export function publish(location, markdown, manifestBytes) {
  safeDirectory(location.directory);
  place(location.skillPath, markdown);
  place(location.manifestPath, manifestBytes);
  checkedArtifacts(location, manifestBytes);
}
