import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redact } from '../../inspector/src/index.mjs';
import { MODES, READ_ONLY_MODES } from './execution-policy.mjs';
import { isPathContained } from './native-tools.mjs';

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_MODES = new Set(MODES);
const MAX_SKILL_BYTES = 64 * 1024;
const MAX_REF_BYTES = 48 * 1024;
const MAX_AGENTS_MD_BYTES = 24 * 1024;
const MAX_FILES_PER_SUBDIR = 40;
const BLOCKED_SEGMENTS_RE = /(^|[\\/])(?:\.git|node_modules|secrets|credentials|backups|\.ssh)(?:[\\/]|$)/i;

const sha256Bytes = buf => createHash('sha256').update(buf).digest('hex');
const normText = value =>
  String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

const tokenize = value =>
  new Set(normText(value).match(/[\p{L}\p{N}_-]{3,}/gu) || []);

function unquoteScalar(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseListValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  if (s.startsWith('[') && s.endsWith(']')) {
    return s
      .slice(1, -1)
      .split(',')
      .map(item => unquoteScalar(item))
      .filter(Boolean);
  }
  // Support Agent Skills spec space-delimited or comma-delimited scalar lists (e.g., allowed-tools: read_file search_text)
  return s
    .split(/[\s,]+/)
    .map(item => unquoteScalar(item))
    .filter(Boolean);
}

/**
 * Strict Agent Skills SKILL.md YAML frontmatter parser.
 * Extracts metadata without loading or executing any external resources.
 */
export function parseSkillMarkdown(rawContent, { expectedDirName = null } = {}) {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new Error('Empty SKILL.md');
  }
  if (redact(rawContent) !== rawContent) {
    throw new Error('Credential-shaped content rejected in SKILL.md');
  }
  const normalized = rawContent.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) {
    throw new Error('SKILL.md requires YAML frontmatter delimited by ---');
  }

  const frontmatterRaw = match[1];
  const body = match[2].trim();
  const fields = {};
  const lines = frontmatterRaw.split('\n');
  let activeKey = null;
  let activeKind = null; // 'list' | 'map'

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;

    // Indented list item: "  - value"
    const listItem = /^\s+-\s+(.*)$/.exec(rawLine);
    if (listItem && activeKey) {
      if (!Array.isArray(fields[activeKey])) fields[activeKey] = [];
      const val = unquoteScalar(listItem[1]);
      if (val) fields[activeKey].push(val);
      activeKind = 'list';
      continue;
    }

    // Indented map entry: "  subkey: value"
    const nestedMap = /^\s{2,}([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (nestedMap && activeKey && activeKind !== 'list') {
      if (!fields[activeKey] || typeof fields[activeKey] !== 'object' || Array.isArray(fields[activeKey])) {
        fields[activeKey] = {};
      }
      fields[activeKey][nestedMap[1]] = unquoteScalar(nestedMap[2]);
      activeKind = 'map';
      continue;
    }

    // Top-level key: value
    const top = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (!top) continue;
    const key = top[1].trim();
    const valRaw = top[2].trim();
    activeKey = key;
    if (!valRaw) {
      fields[key] = null;
      activeKind = null;
    } else if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
      fields[key] = parseListValue(valRaw);
      activeKind = 'list';
    } else {
      fields[key] = unquoteScalar(valRaw);
      activeKind = 'scalar';
    }
  }

  const name = typeof fields.name === 'string' ? fields.name.trim() : '';
  if (!SKILL_NAME_RE.test(name)) {
    throw new Error(`Invalid SKILL.md frontmatter name: "${name}"`);
  }
  if (expectedDirName && expectedDirName.toLowerCase() !== name.toLowerCase()) {
    // Allow matching directory name check as a warning/metadata note while staying strict on valid name
  }

  const description = typeof fields.description === 'string' ? fields.description.trim() : '';
  if (!description || description.length > 1024) {
    throw new Error(`SKILL.md "${name}" requires a non-empty description (<= 1024 chars)`);
  }

  const version =
    typeof fields.version === 'string' && fields.version.trim()
      ? fields.version.trim().slice(0, 40)
      : typeof fields.metadata?.version === 'string' && fields.metadata.version.trim()
        ? fields.metadata.version.trim().slice(0, 40)
        : '1';

  const rawModes = Array.isArray(fields.modes)
    ? fields.modes
    : typeof fields.modes === 'string'
      ? parseListValue(fields.modes)
      : [];
  const modes = rawModes.length > 0 ? [...new Set(rawModes.map(m => String(m).trim().toLowerCase()))] : [...MODES];
  if (modes.some(m => !VALID_MODES.has(m))) {
    throw new Error(`SKILL.md "${name}" declares invalid V08.1 mode in modes: ${modes.join(', ')}`);
  }

  const rawTriggers = Array.isArray(fields.triggers)
    ? fields.triggers
    : typeof fields.triggers === 'string'
      ? parseListValue(fields.triggers)
      : [];
  const triggers = [...new Set(rawTriggers.map(t => String(t).trim()).filter(Boolean))].slice(0, 16);

  const rawTools = fields['allowed-tools'] ?? fields.tools ?? [];
  const declaredTools = [
    ...new Set(
      (Array.isArray(rawTools) ? rawTools : typeof rawTools === 'string' ? parseListValue(rawTools) : [])
        .map(t => String(t).trim())
        .filter(Boolean)
    )
  ].slice(0, 32);

  return {
    name,
    description,
    version,
    license: typeof fields.license === 'string' ? fields.license.slice(0, 120) : null,
    compatibility: typeof fields.compatibility === 'string' ? fields.compatibility.slice(0, 500) : null,
    modes,
    triggers,
    declaredTools,
    grantsPermission: false, // Host invariant: declared tools NEVER grant permission
    metadata: fields.metadata && typeof fields.metadata === 'object' && !Array.isArray(fields.metadata) ? fields.metadata : {},
    body
  };
}

function assertNoSymlinkChain(rootReal, targetPath) {
  const rel = relative(rootReal, targetPath);
  if (!rel) return;
  const parts = rel.split(sep).filter(Boolean);
  let cursor = rootReal;
  for (const part of parts) {
    cursor = join(cursor, part);
    const info = lstatSync(cursor);
    if (info.isSymbolicLink()) {
      throw new Error(`Symlink rejected in skill path: ${rel}`);
    }
  }
}

function inventorySubdir(skillDirReal, subdirName) {
  const dirPath = join(skillDirReal, subdirName);
  if (!existsSync(dirPath)) return [];
  const dirLstat = lstatSync(dirPath);
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) return [];
  const dirReal = realpathSync(dirPath);
  if (!isPathContained(skillDirReal, dirReal)) return [];

  const entries = [];
  const walk = (current, depth = 0) => {
    if (depth > 3 || entries.length >= MAX_FILES_PER_SUBDIR) return;
    for (const item of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entries.length >= MAX_FILES_PER_SUBDIR) break;
      if (item.isSymbolicLink() || item.name.startsWith('.')) continue;
      const full = join(current, item.name);
      if (item.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!item.isFile()) continue;
      const info = statSync(full);
      const rel = relative(skillDirReal, full).replaceAll('\\', '/');
      entries.push({
        path: rel,
        name: item.name,
        bytes: info.size
      });
    }
  };
  walk(dirReal);
  return entries;
}

function scanSkillsDirectory(dirPath, provenance, workspaceReal = null) {
  const found = [];
  const rejected = [];
  if (!dirPath || typeof dirPath !== 'string' || !existsSync(dirPath)) {
    return { found, rejected };
  }
  let dirReal;
  try {
    const ls = lstatSync(dirPath);
    if (ls.isSymbolicLink() || !ls.isDirectory()) {
      rejected.push({ path: dirPath, reason: 'Skills directory is a symlink or not a directory' });
      return { found, rejected };
    }
    dirReal = realpathSync(dirPath);
  } catch (err) {
    rejected.push({ path: dirPath, reason: String(err?.message || err) });
    return { found, rejected };
  }

  for (const entry of readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue;
    const skillDir = join(dirReal, entry.name);
    const skillFile = join(skillDir, 'SKILL.md');
    if (!existsSync(skillFile)) continue;

    try {
      const skillDirReal = realpathSync(skillDir);
      if (!isPathContained(dirReal, skillDirReal)) {
        throw new Error('Skill directory escapes skills root');
      }
      assertNoSymlinkChain(dirReal, skillFile);
      const fileStat = statSync(skillFile);
      if (!fileStat.isFile() || fileStat.size > MAX_SKILL_BYTES) {
        throw new Error(`SKILL.md exceeds ${MAX_SKILL_BYTES} byte limit or is not a regular file`);
      }
      const rawBytes = readFileSync(skillFile);
      const sha256 = sha256Bytes(rawBytes);
      const parsed = parseSkillMarkdown(rawBytes.toString('utf8'), { expectedDirName: entry.name });
      const references = inventorySubdir(skillDirReal, 'references');
      const scripts = inventorySubdir(skillDirReal, 'scripts');
      const assets = inventorySubdir(skillDirReal, 'assets');

      const workspaceRelDir =
        workspaceReal && isPathContained(workspaceReal, skillDirReal)
          ? relative(workspaceReal, skillDirReal).replaceAll('\\', '/')
          : null;

      found.push({
        id: parsed.name,
        name: parsed.name,
        description: parsed.description,
        version: parsed.version,
        license: parsed.license,
        compatibility: parsed.compatibility,
        modes: parsed.modes,
        triggers: parsed.triggers,
        declaredTools: parsed.declaredTools,
        grantsPermission: false,
        metadata: parsed.metadata,
        sha256,
        provenance,
        source: provenance,
        skillDir: skillDirReal,
        skillFile: realpathSync(skillFile),
        workspaceRelativeDir: workspaceRelDir,
        references,
        scripts: scripts.map(s => ({
          ...s,
          workspacePath: workspaceRelDir ? `${workspaceRelDir}/${s.path}` : null
        })),
        assets,
        hasReferences: references.length > 0,
        hasScripts: scripts.length > 0,
        hasAssets: assets.length > 0,
        bodyBytes: Buffer.byteLength(parsed.body, 'utf8')
      });
    } catch (err) {
      rejected.push({ path: skillFile, reason: String(err?.message || err) });
    }
  }
  return { found, rejected };
}

export function parseConfiguredSkillDirs(config = null, envValue = process.env.KUTTER_SKILLS_DIRS || '') {
  const dirs = [];
  if (typeof envValue === 'string' && envValue.trim()) {
    for (const part of envValue.split(delimiter).map(x => x.trim()).filter(Boolean)) {
      dirs.push(resolve(part));
    }
  }
  const cfgDirs = config?.skills?.directories;
  if (Array.isArray(cfgDirs)) {
    for (const d of cfgDirs) {
      if (typeof d === 'string' && d.trim() && isAbsolute(d.trim())) {
        dirs.push(resolve(d.trim()));
      }
    }
  }
  return [...new Set(dirs)];
}

/**
 * Tier 1 — Progressive discovery: returns metadata-only catalog across:
 * 1) Approved Evolution skills
 * 2) Active SkillStudio authorial skills
 * 3) Workspace .agents/skills/<name>/SKILL.md
 * 4) Explicitly configured skills directories
 * Never injects SKILL.md bodies or reference file contents during discovery.
 */
export function discoverSkillsCatalog({
  workspace,
  extraDirs = [],
  config = null,
  skillStudio = null,
  evolution = null,
  projectId = null
} = {}) {
  const workspaceReal = workspace && existsSync(workspace) ? realpathSync(resolve(workspace)) : null;
  const catalogMap = new Map();
  const conflicts = [];
  const rejected = [];

  const registerItem = item => {
    if (catalogMap.has(item.id)) {
      const existing = catalogMap.get(item.id);
      conflicts.push({
        id: item.id,
        keptProvenance: existing.provenance,
        skippedProvenance: item.provenance,
        reason: `Duplicate skill identifier "${item.id}" (kept ${existing.provenance}, skipped ${item.provenance})`
      });
      return;
    }
    catalogMap.set(item.id, item);
  };

  // 1. Approved Evolution skills (highest precedence — independently verified & operator approved)
  if (evolution && projectId) {
    try {
      for (const item of evolution.listSkills(projectId)) {
        if (item.state !== 'active' || item.error) continue;
        if (skillStudio && !skillStudio.evolutionEnabled(projectId, item.id)) continue;
        registerItem({
          id: item.id,
          name: item.id,
          description: item.title || `Approved Evolution skill ${item.id}`,
          version: String(item.version),
          modes: [...MODES],
          triggers: [],
          declaredTools: [],
          grantsPermission: false,
          sha256: item.sha256,
          provenance: 'evolution',
          source: 'evolution',
          skillFile: null,
          skillDir: null,
          references: [],
          scripts: [],
          assets: [],
          hasReferences: false,
          hasScripts: false,
          hasAssets: false
        });
      }
    } catch {}
  }

  // 2. Active SkillStudio authorial skills
  if (skillStudio && projectId) {
    try {
      for (const item of skillStudio.list(projectId)) {
        if (!item.enabled || !item.active) continue;
        const active = item.active;
        const meta = active.metadata || {};
        registerItem({
          id: active.id,
          name: active.id,
          description: `Authorial skill ${active.id} (triggers: ${(meta.triggers || []).join(', ')})`,
          version: String(active.version),
          modes: [...MODES],
          triggers: Array.isArray(meta.triggers) ? meta.triggers : [],
          declaredTools: Array.isArray(meta.tools) ? meta.tools : [],
          grantsPermission: false,
          sha256: active.sha256,
          provenance: 'user-authorial',
          source: 'user-authorial',
          skillFile: active.path,
          skillDir: dirname(active.path),
          references: (meta.references || []).map(r => ({ path: r, name: basename(r), bytes: null })),
          scripts: [],
          assets: [],
          hasReferences: Array.isArray(meta.references) && meta.references.length > 0,
          hasScripts: false,
          hasAssets: false
        });
      }
    } catch {}
  }

  // 3. Workspace .agents/skills/
  if (workspaceReal) {
    const wsSkillsDir = join(workspaceReal, '.agents', 'skills');
    const scanned = scanSkillsDirectory(wsSkillsDir, 'workspace-agents-skills', workspaceReal);
    for (const s of scanned.found) registerItem(s);
    rejected.push(...scanned.rejected);
  }

  // 4. Configured external skill directories (opt-in via config or env/extraDirs)
  const configuredDirs = [...new Set([...parseConfiguredSkillDirs(config), ...(Array.isArray(extraDirs) ? extraDirs : []).map(d => resolve(d))])];
  for (const dir of configuredDirs) {
    const scanned = scanSkillsDirectory(dir, 'configured-dir', workspaceReal);
    for (const s of scanned.found) registerItem(s);
    rejected.push(...scanned.rejected);
  }

  const skills = [...catalogMap.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  return { skills, conflicts, rejected };
}

/**
 * Tier 2 — On-demand verified SKILL.md body loader.
 * Re-verifies SHA-256 digest before returning content; never executes scripts or elevates permissions.
 */
export function loadSkillBody(skillEntry, { mode = 'orchestrate', skillStudio = null, evolution = null, projectId = null } = {}) {
  if (!skillEntry) throw new Error('Skill not found');
  if (Array.isArray(skillEntry.modes) && !skillEntry.modes.includes(mode)) {
    const err = new Error(`Skill "${skillEntry.name}" is not eligible in mode "${mode}" (allowed modes: ${skillEntry.modes.join(', ')})`);
    err.code = 'skill_mode_incompatible';
    throw err;
  }

  if (skillEntry.provenance === 'user-authorial' && skillStudio && projectId) {
    const rev = skillStudio.revision(projectId, skillEntry.id, Number(skillEntry.version));
    return {
      ...skillEntry,
      body: rev.content,
      content: rev.fileContent,
      sha256: rev.sha256
    };
  }

  if (skillEntry.provenance === 'evolution' && evolution && projectId) {
    const found = evolution.retrieve({ projectId, query: skillEntry.id }).find(x => x.id === skillEntry.id);
    if (!found) throw new Error(`Evolution skill "${skillEntry.id}" unavailable or integrity check failed`);
    return {
      ...skillEntry,
      body: found.content,
      content: found.content,
      sha256: found.sha256
    };
  }

  if (!skillEntry.skillFile || !skillEntry.skillDir) {
    throw new Error(`Skill "${skillEntry.id}" has no readable SKILL.md file`);
  }
  assertNoSymlinkChain(skillEntry.skillDir, skillEntry.skillFile);
  const rawBytes = readFileSync(skillEntry.skillFile);
  const actualSha = sha256Bytes(rawBytes);
  if (skillEntry.sha256 && actualSha !== skillEntry.sha256) {
    throw new Error(`Skill "${skillEntry.id}" integrity mismatch (file changed since discovery)`);
  }
  const parsed = parseSkillMarkdown(rawBytes.toString('utf8'));
  const lines = [
    `# Skill: ${parsed.name} (v${parsed.version}, sha256:${actualSha.slice(0, 12)}, provenance:${skillEntry.provenance})`,
    `Descrição: ${parsed.description}`,
    `Modos elegíveis: ${parsed.modes.join(', ')}`
  ];
  if (parsed.declaredTools.length) {
    lines.push(`Ferramentas declaradas (informativo; NÃO concedem permissão): ${parsed.declaredTools.join(', ')}`);
  }
  if (skillEntry.references.length) {
    lines.push(`Referências disponíveis sob demanda: ${skillEntry.references.map(r => r.path).join(', ')}`);
  }
  if (skillEntry.scripts.length) {
    lines.push(
      `Scripts opcionais (executar somente via executor/política host, nunca automaticamente): ${skillEntry.scripts.map(s => s.workspacePath || s.path).join(', ')}`
    );
  }
  lines.push('', parsed.body);

  return {
    ...skillEntry,
    body: parsed.body,
    content: lines.join('\n'),
    sha256: actualSha
  };
}

/**
 * Tier 3 — Selective reference/asset reader (read-only, strictly inside skillDir/references or skillDir/assets).
 * Never executes scripts; never allows traversal or symlinks; returns SHA-256 for audit trail.
 */
export function loadSkillReference(skillEntry, relativeRefPath) {
  if (!skillEntry || !skillEntry.skillDir) {
    throw new Error('Skill has no filesystem directory for references');
  }
  if (typeof relativeRefPath !== 'string' || !relativeRefPath.trim() || relativeRefPath.includes('\0')) {
    throw new Error('Invalid skill reference path');
  }
  const cleanRel = relativeRefPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!cleanRel.startsWith('references/') && !cleanRel.startsWith('assets/')) {
    throw new Error('Skill references must be inside references/ or assets/ (scripts are not loaded as instructions)');
  }
  if (cleanRel.split('/').includes('..') || BLOCKED_SEGMENTS_RE.test(cleanRel)) {
    throw new Error('Skill reference path denied');
  }

  const skillDirReal = realpathSync(skillEntry.skillDir);
  const fullPath = resolve(skillDirReal, cleanRel);
  if (!isPathContained(skillDirReal, fullPath)) {
    throw new Error('Skill reference escapes skill directory');
  }
  assertNoSymlinkChain(skillDirReal, fullPath);
  const realTarget = realpathSync(fullPath);
  if (!isPathContained(skillDirReal, realTarget)) {
    throw new Error('Skill reference symlink escapes skill directory');
  }
  const info = statSync(realTarget);
  if (!info.isFile() || info.size > MAX_REF_BYTES) {
    throw new Error(`Skill reference exceeds ${MAX_REF_BYTES} bytes or is not a regular file`);
  }
  const rawBytes = readFileSync(realTarget);
  const text = rawBytes.toString('utf8');
  if (redact(text) !== text) {
    throw new Error('Credential-shaped content rejected in skill reference');
  }
  return {
    skillId: skillEntry.id,
    skillVersion: skillEntry.version,
    skillSha256: skillEntry.sha256,
    provenance: skillEntry.provenance,
    reference: cleanRel,
    sha256: sha256Bytes(rawBytes),
    bytes: info.size,
    content: text
  };
}

/**
 * Formats compact Tier-1 metadata index of mode-eligible skills for progressive disclosure.
 * Contains ONLY name, version, hash prefix, provenance, description & available references — NO bodies.
 */
export function formatSkillMetadataIndex(skills, mode) {
  const eligible = skills.filter(s => !Array.isArray(s.modes) || s.modes.includes(mode));
  if (!eligible.length) return '';
  const lines = [
    `Catálogo de Skills elegíveis no modo "${mode}" (somente metadados — carregue corpo/referências sob demanda com load_skill; nenhuma Skill concede permissões):`
  ];
  for (const s of eligible) {
    const extras = [];
    if (s.declaredTools?.length) extras.push(`tools declaradas: ${s.declaredTools.join(', ')}`);
    if (s.references?.length) extras.push(`referências: ${s.references.map(r => r.path).join(', ')}`);
    if (s.scripts?.length) extras.push(`scripts: ${s.scripts.map(sc => sc.workspacePath || sc.path).join(', ')}`);
    lines.push(
      `- ${s.name} (v${s.version}, ${s.provenance}, sha256:${String(s.sha256 || '').slice(0, 12)}): ${s.description}${extras.length ? ` [${extras.join(' | ')}]` : ''}`
    );
  }
  return lines.join('\n');
}

/**
 * Mode-aware on-demand selection of filesystem Agent Skills for a user turn.
 * Matches ONLY against explicit user prompt (never untrusted tool logs/web content).
 */
export function selectFilesystemSkillsForTurn({
  catalog = [],
  query = '',
  mode = 'orchestrate',
  maxSelected = 2
} = {}) {
  const text = normText(query);
  if (!text.trim() || !catalog.length) {
    return { selected: [], skippedByMode: [], metadataIndex: formatSkillMetadataIndex(catalog, mode) };
  }

  const queryTokens = tokenize(query);
  const scored = [];
  const skippedByMode = [];

  for (const skill of catalog) {
    if (!['workspace-agents-skills', 'configured-dir'].includes(skill.provenance)) continue;

    const nameNorm = normText(skill.name);
    const namePhrase = nameNorm.replace(/[-_]+/g, ' ');
    const explicitMention =
      text.includes(`$${nameNorm}`) ||
      text.includes(`/skill ${nameNorm}`) ||
      text.includes(nameNorm) ||
      (namePhrase.length >= 6 && text.includes(namePhrase));

    const matchedTriggers = (skill.triggers || []).filter(t => t && text.includes(normText(t)));
    const descTokens = tokenize(`${skill.name} ${skill.description}`);
    let overlapCount = 0;
    for (const tok of descTokens) {
      if (tok.length >= 5 && queryTokens.has(tok)) overlapCount++;
    }

    const score = (explicitMention ? 100 : 0) + matchedTriggers.length * 40 + (overlapCount >= 2 ? overlapCount * 10 : 0);
    if (score <= 0) continue;

    if (Array.isArray(skill.modes) && !skill.modes.includes(mode)) {
      skippedByMode.push({
        id: skill.id,
        name: skill.name,
        version: skill.version,
        sha256: skill.sha256,
        provenance: skill.provenance,
        allowedModes: skill.modes,
        currentMode: mode,
        reason: `Skill "${skill.name}" não elegível no modo "${mode}" (permitido em: ${skill.modes.join(', ')})`
      });
      continue;
    }

    const reason = explicitMention
      ? `Explicitly matched skill "${skill.name}" in mode "${mode}"`
      : matchedTriggers.length
        ? `Matched skill triggers (${matchedTriggers.join(', ')}) in mode "${mode}"`
        : `Matched skill description keywords (${overlapCount}) in mode "${mode}"`;

    scored.push({ skill, score, reason });
  }

  scored.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id, 'en'));
  const selected = [];
  for (const item of scored.slice(0, maxSelected)) {
    const loaded = loadSkillBody(item.skill, { mode });
    // Check if the user prompt explicitly named a specific reference file
    const loadedRefs = [];
    for (const ref of item.skill.references || []) {
      const refNameNorm = normText(ref.name);
      const refPathNorm = normText(ref.path);
      if (text.includes(refPathNorm) || (refNameNorm.length >= 6 && text.includes(refNameNorm))) {
        try {
          const refData = loadSkillReference(item.skill, ref.path);
          loadedRefs.push(refData);
        } catch {}
      }
    }
    let combinedContent = loaded.content;
    if (loadedRefs.length > 0) {
      combinedContent +=
        '\n\n' +
        loadedRefs
          .map(r => `[Referência seletiva: ${r.reference} (sha256:${r.sha256.slice(0, 12)})]\n${r.content}`)
          .join('\n\n');
    }
    selected.push({
      ...loaded,
      content: combinedContent,
      reason: item.reason,
      loadedReferences: loadedRefs.map(r => ({ path: r.reference, sha256: r.sha256, bytes: r.bytes }))
    });
  }

  return {
    selected,
    skippedByMode,
    metadataIndex: formatSkillMetadataIndex(catalog, mode)
  };
}

/**
 * Discovers scoped AGENTS.md files (workspace root -> optional targetSubpath) plus
 * configured project & user instructions. Always subordinate to host execution policy.
 */
export function discoverScopedInstructions({ workspace, targetSubpath = '', config = null } = {}) {
  const instructions = [];
  const seenHashes = new Set();

  const pushUnique = entry => {
    const trimmed = String(entry.content || '').trim();
    if (!trimmed) return;
    if (redact(trimmed) !== trimmed) return; // Never inject credential-shaped instructions
    const digest = sha256Bytes(Buffer.from(trimmed, 'utf8'));
    if (seenHashes.has(digest)) return;
    seenHashes.add(digest);
    instructions.push({
      ...entry,
      content: trimmed,
      sha256: digest,
      subordinateToHostPolicy: true
    });
  };

  let workspaceReal = null;
  if (workspace && existsSync(workspace)) {
    try {
      workspaceReal = realpathSync(resolve(workspace));
    } catch {}
  }

  // 1. Scoped AGENTS.md chain inside workspace (root -> targetSubpath)
  if (workspaceReal) {
    const dirsToCheck = [workspaceReal];
    if (typeof targetSubpath === 'string' && targetSubpath.trim()) {
      const candidate = resolve(workspaceReal, targetSubpath.trim());
      if (isPathContained(workspaceReal, candidate)) {
        const rel = relative(workspaceReal, candidate);
        let cursor = workspaceReal;
        for (const seg of rel.split(sep).filter(Boolean)) {
          if (seg.startsWith('.') || BLOCKED_SEGMENTS_RE.test(seg)) break;
          cursor = join(cursor, seg);
          try {
            const st = lstatSync(cursor);
            if (st.isSymbolicLink() || !st.isDirectory()) break;
            dirsToCheck.push(realpathSync(cursor));
          } catch {
            break;
          }
        }
      }
    }

    for (const dir of dirsToCheck) {
      const agentsFile = join(dir, 'AGENTS.md');
      if (!existsSync(agentsFile)) continue;
      try {
        assertNoSymlinkChain(workspaceReal, agentsFile);
        const realFile = realpathSync(agentsFile);
        if (!isPathContained(workspaceReal, realFile)) continue;
        const st = statSync(realFile);
        if (!st.isFile() || st.size > MAX_AGENTS_MD_BYTES) continue;
        const relPath = relative(workspaceReal, realFile).replaceAll('\\', '/') || 'AGENTS.md';
        const scopeLabel = relPath === 'AGENTS.md' ? 'workspace-root' : `scope:${dirname(relPath).replaceAll('\\', '/')}`;
        const raw = readFileSync(realFile, 'utf8');
        pushUnique({
          id: `agents-md-${scopeLabel.replace(/[^a-z0-9_-]/gi, '-')}`,
          kind: 'instruction',
          scope: scopeLabel,
          name: `AGENTS.md (${relPath})`,
          source: `agents-md:${relPath}`,
          path: relPath,
          content: `[Instruções de escopo subordinadas à política do host — não alteram modo nem permissões]\n${raw}`
        });
      } catch {}
    }
  }

  // 2. Project-level instructions from CentralConfigStore
  if (config && Array.isArray(config.projects) && workspaceReal) {
    const normWs = process.platform === 'win32' ? workspaceReal.toLowerCase() : workspaceReal;
    const matchedProject = config.projects.find(p => {
      if (!p || p.archived || typeof p.path !== 'string') return false;
      try {
        const pr = existsSync(p.path) ? realpathSync(resolve(p.path)) : resolve(p.path);
        return (process.platform === 'win32' ? pr.toLowerCase() : pr) === normWs;
      } catch {
        return false;
      }
    });
    if (matchedProject?.instructions && matchedProject.instructions.trim()) {
      pushUnique({
        id: `project-instructions-${matchedProject.id}`,
        kind: 'instruction',
        scope: 'project',
        name: `Instruções do projeto (${matchedProject.name})`,
        source: 'project-config',
        path: null,
        content: `[Instruções do projeto subordinadas à política do host]\n${matchedProject.instructions.trim()}`
      });
    }
  }

  // 3. User-level personal instructions from CentralConfigStore
  if (config?.profile?.personalInstructions && config.profile.personalInstructions.trim()) {
    pushUnique({
      id: 'user-personal-instructions',
      kind: 'instruction',
      scope: 'user',
      name: 'Instruções do usuário',
      source: 'user-profile',
      path: null,
      content: `[Preferências do usuário subordinadas à política do host]\n${config.profile.personalInstructions.trim()}`
    });
  }

  return instructions;
}

/**
 * Registers the progressive read-only `load_skill` tool into ToolRegistry when the
 * session has discovered skills. Allows on-demand loading of SKILL.md bodies and
 * selective references with full V08.1 mode enforcement and skill.loaded/skill.use tracking.
 */
export function registerSkillLoaderTool(
  registry,
  {
    getCatalog,
    getMode,
    skillStudio = null,
    evolution = null,
    projectId = null,
    onSkillLoaded = null,
    onSkillUse = null
  }
) {
  if (!registry || registry.has('load_skill')) return false;
  const currentCatalog = getCatalog();
  if (!Array.isArray(currentCatalog) || currentCatalog.length === 0) return false;

  registry.register({
    name: 'load_skill',
    description:
      'Load a discovered Agent Skill SKILL.md body or a selective reference file (references/*) on demand. Strictly read-only; never grants permissions or runs scripts.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 80, description: 'Skill name from the discovered catalog.' },
        reference: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'Optional relative path inside references/ or assets/ to load selectively.'
        }
      },
      required: ['name'],
      additionalProperties: false
    },
    risk: 'low',
    category: 'read',
    requiredScope: 'workspace',
    sideEffects: false,
    timeout: 10000,
    capabilities: ['skill.read'],
    source: 'native',
    executor: async (args, ctx) => {
      const catalog = getCatalog();
      const skill = catalog.find(s => s.id === args.name || s.name === args.name);
      if (!skill) {
        const err = new Error(`Skill "${args.name}" is not in the discovered catalog`);
        err.code = 'skill_not_found';
        throw err;
      }
      const activeMode = ctx?.execution?.mode || (typeof getMode === 'function' ? getMode() : 'orchestrate');
      if (Array.isArray(skill.modes) && !skill.modes.includes(activeMode)) {
        const err = new Error(
          `Skill "${skill.name}" is restricted to modes [${skill.modes.join(', ')}] and cannot be loaded in mode "${activeMode}"`
        );
        err.code = 'policy_denied';
        throw err;
      }

      if (args.reference) {
        const refData = loadSkillReference(skill, args.reference);
        onSkillUse?.({
          id: skill.id,
          name: skill.name,
          version: skill.version,
          sha256: skill.sha256,
          provenance: skill.provenance,
          action: 'load_reference',
          reference: refData.reference,
          referenceSha256: refData.sha256,
          callId: ctx?.callId || null,
          runId: ctx?.runId || null
        });
        return {
          skill: skill.name,
          version: skill.version,
          skillSha256: skill.sha256,
          provenance: skill.provenance,
          reference: refData.reference,
          referenceSha256: refData.sha256,
          bytes: refData.bytes,
          content: refData.content,
          grantsPermission: false
        };
      }

      const loaded = loadSkillBody(skill, { mode: activeMode, skillStudio, evolution, projectId });
      onSkillLoaded?.({
        id: loaded.id,
        name: loaded.name,
        version: loaded.version,
        sha256: loaded.sha256,
        provenance: loaded.provenance,
        declaredTools: loaded.declaredTools,
        references: loaded.references.map(r => r.path),
        scripts: loaded.scripts.map(s => s.workspacePath || s.path),
        mode: activeMode,
        reason: 'Loaded on demand via load_skill tool',
        callId: ctx?.callId || null,
        runId: ctx?.runId || null
      });
      return {
        skill: loaded.name,
        version: loaded.version,
        sha256: loaded.sha256,
        provenance: loaded.provenance,
        modes: loaded.modes,
        declaredTools: loaded.declaredTools,
        grantsPermission: false,
        references: loaded.references.map(r => r.path),
        scripts: loaded.scripts.map(s => s.workspacePath || s.path),
        content: loaded.content
      };
    }
  });
  return true;
}

export { READ_ONLY_MODES };
