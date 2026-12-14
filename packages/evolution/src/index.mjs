import { randomUUID } from 'node:crypto';
import { openDatabase, identifier, safeText } from '../../memory/src/storage.mjs';
import { checkedArtifacts, digest, paths, publish } from './artifacts.mjs';

function shape(input, allowed) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
      Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown or invalid fields');
}

function skillKey(title) {
  const key = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return identifier(key);
}

function checkedEvent(event) {
  shape(event, ['type','name','message']);
  const type = identifier(event.type);
  if (!/(?:^|[._-])(?:error|failure|failed)(?:$|[._-])/i.test(type)) throw new Error('A failure event is required');
  const value = { type };
  if (event.name !== undefined) value.name = safeText(event.name, 256);
  if (event.message !== undefined) value.message = safeText(event.message, 1024);
  return JSON.stringify(value);
}

function evidenceList(result, proposal) {
  if (result?.verified !== true || result.proposalHash !== proposal.hash) throw new Error('Verification failed');
  const verifierId = identifier(result.verifierId);
  if (verifierId.toLowerCase() === proposal.author_id.toLowerCase()) throw new Error('Independent verifier required');
  if (!Array.isArray(result.evidence) || !result.evidence.length || result.evidence.length > 8) throw new Error('Missing or oversized evidence');
  const evidence = Array.from(result.evidence, item => {
    shape(item, ['test','sha256']);
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('Evidence digest required');
    return { test: safeText(item.test, 128), sha256: item.sha256 };
  });
  return { verifierId, evidence };
}

/** Trusted host service. Give model sessions the read-only facade in session.mjs. */
export class Evolution {
  #db;
  #root;
  #verifier;
  #approveOperator;

  constructor(dataDir, { verifier, approveOperator } = {}) {
    const { db, root } = openDatabase(dataDir, 'evolution.sqlite');
    this.#db = db;
    this.#root = root;
    this.#verifier = verifier;
    this.#approveOperator = approveOperator;
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version !== 0 && version !== 1) throw new Error('Unsupported evolution schema version');
      if (!version) this.#tx(() => db.exec(`
        CREATE TABLE IF NOT EXISTS proposals (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL, author_id TEXT NOT NULL, error_id TEXT NOT NULL,
          event TEXT NOT NULL, skill TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
          hash TEXT NOT NULL, base INTEGER NOT NULL, state TEXT NOT NULL, conflict TEXT,
          review TEXT, verified_at INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS candidates ON proposals(project_id,skill,state);
        CREATE TABLE IF NOT EXISTS releases (
          project_id TEXT NOT NULL, skill TEXT NOT NULL, version INTEGER NOT NULL,
          proposal TEXT UNIQUE NOT NULL REFERENCES proposals(id), manifest TEXT NOT NULL,
          state TEXT NOT NULL, approved_at INTEGER NOT NULL, archived_at INTEGER,
          PRIMARY KEY(project_id,skill,version)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS active_skill ON releases(project_id,skill) WHERE state='active';
        PRAGMA user_version=1;
      `));
    } catch (error) { db.close(); throw error; }
  }

  #tx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #proposal(id) {
    const p = this.#db.prepare('SELECT * FROM proposals WHERE id=?').get(identifier(id));
    if (!p) throw new Error('Unknown proposal');
    return p;
  }

  #head(projectId, skill) {
    return this.#db.prepare("SELECT * FROM releases WHERE project_id=? AND skill=? AND state='active'").get(projectId, skill);
  }

  propose(input) {
    shape(input, ['projectId','authorId','errorId','errorEvent','title','procedure','hypothesis','expectedBase']);
    const { hypothesis = false, expectedBase = 0 } = input;
    if (typeof hypothesis !== 'boolean' || !Number.isSafeInteger(expectedBase) || expectedBase < 0) {
      throw new Error('Invalid proposal status or expected base');
    }
    const project = identifier(input.projectId);
    const author = identifier(input.authorId);
    const errorId = identifier(input.errorId);
    const event = checkedEvent(input.errorEvent);
    const title = safeText(input.title, 256);
    if (/[\r\n]/.test(title)) throw new Error('Single-line title required');
    const skill = skillKey(title);
    const body = safeText(input.procedure, 8192);
    const hash = digest(JSON.stringify([project, author, errorId, event, title, body, expectedBase, hypothesis]));
    return this.#tx(() => {
      const duplicate = this.#db.prepare(`SELECT id,state,hash FROM proposals WHERE project_id=? AND
        (hash=? OR (skill=? AND body=? AND state IN ('pending','verified','promoted'))) LIMIT 1`).get(project, hash, skill, body);
      if (duplicate) return { id: duplicate.id, state: duplicate.state, proposalHash: duplicate.hash, duplicate: true };
      if (this.#db.prepare('SELECT count(*) n FROM proposals').get().n >= 2000) throw new Error('Proposal volume limit');
      const head = this.#head(project, skill);
      const competing = this.#db.prepare("SELECT id FROM proposals WHERE project_id=? AND skill=? AND state IN ('pending','verified')").get(project,skill);
      const conflict = competing?.id ?? ((head?.version ?? 0) !== expectedBase ? 'stale-base' : null);
      const state = hypothesis || conflict ? 'blocked' : 'pending';
      const id = randomUUID();
      this.#db.prepare(`INSERT INTO proposals(id,project_id,author_id,error_id,event,skill,title,body,hash,base,state,conflict)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, project, author, errorId, event, skill, title, body, hash, expectedBase, state, conflict);
      return { id, state, conflict, proposalHash: hash, duplicate: false };
    });
  }

  async verify(id, evidence) {
    const p = this.#proposal(id);
    if (p.state !== 'pending' || typeof this.#verifier !== 'function') throw new Error('Pending proposal and independent verifier required');
    const result = await this.#verifier(Object.freeze({ projectId: p.project_id, authorId: p.author_id,
      proposalHash: p.hash, errorId: p.error_id, errorEvent: JSON.parse(p.event), title: p.title, procedure: p.body, evidence }));
    let review;
    try { review = evidenceList(result, p); }
    catch {
      const blocked = this.#db.prepare("UPDATE proposals SET state='blocked' WHERE id=? AND state='pending'").run(id);
      if (!blocked.changes) throw new Error('Stale verification');
      return { id, state: 'blocked' };
    }
    const updated = this.#db.prepare(`UPDATE proposals SET state='verified',review=?,verified_at=?
      WHERE id=? AND state='pending'`).run(JSON.stringify(review), Date.now(), id);
    if (!updated.changes) throw new Error('Stale verification');
    return { id, state: 'verified', ...review };
  }

  archiveProposal(projectId, proposalId) {
    const result = this.#db.prepare(`UPDATE proposals SET state='archived'
      WHERE id=? AND project_id=? AND state IN ('pending','blocked','verified')`)
      .run(identifier(proposalId), identifier(projectId));
    if (!result.changes) throw new Error('No matching candidate to archive');
  }

  async approve(id, options = {}) {
    shape(options, ['operatorId','expectedVersion','scripts','executable']);
    const { expectedVersion = 0, scripts = [], executable = false } = options;
    if (!Array.isArray(scripts) || scripts.length || executable !== false) throw new Error('Executable promotion refused');
    const p = this.#proposal(id);
    if (p.state !== 'verified') throw new Error('Verified proposal required');
    if (p.base !== expectedVersion) throw new Error('Expected version conflict');
    if (typeof this.#approveOperator !== 'function' || !options.operatorId) throw new Error('Explicit operator approval required');
    const operatorId = identifier(options.operatorId);
    const request = { operatorId, proposalId: id, projectId: p.project_id, proposalHash: p.hash, title: p.title,
      procedure: p.body, errorEvent: JSON.parse(p.event), review: JSON.parse(p.review), expectedVersion };
    if (await this.#approveOperator(Object.freeze(request)) !== true) throw new Error('Operator approval denied');

    return this.#tx(() => {
      const head = this.#head(p.project_id, p.skill);
      if (this.#proposal(id).state !== 'verified' || (head?.version ?? 0) !== expectedVersion) throw new Error('Stale approval');
      const { version } = this.#db.prepare('SELECT coalesce(max(version),0)+1 AS version FROM releases WHERE project_id=? AND skill=?').get(p.project_id,p.skill);
      const location = paths(this.#root, p, version);
      const markdown = `---\nname: ${p.skill}\nversion: ${version}\n---\n\n# ${p.title}\n\n${p.body}\n`;
      const review = JSON.parse(p.review);
      const manifest = { schemaVersion: 1, id: p.skill, projectId: p.project_id, version, previousVersion: p.base,
        proposalId: id, proposalHash: p.hash, authorId: p.author_id, errorId: p.error_id, errorEvent: JSON.parse(p.event),
        sha256: digest(markdown), ...review, verifiedAt: p.verified_at, operatorId, scripts: [], executable: false };
      const bytes = JSON.stringify(manifest, null, 2) + '\n';
      publish(location, markdown, bytes);
      if (head) this.#db.prepare("UPDATE releases SET state='superseded' WHERE proposal=?").run(head.proposal);
      this.#db.prepare(`INSERT INTO releases(project_id,skill,version,proposal,manifest,state,approved_at)
        VALUES(?,?,?,?,?,'active',?)`).run(p.project_id, p.skill, version, id, bytes, Date.now());
      this.#db.prepare("UPDATE proposals SET state='promoted' WHERE id=?").run(id);
      return { ...manifest, skillPath: location.skillPath, manifestPath: location.manifestPath };
    });
  }

  retrieve({ projectId, query }) {
    const project = identifier(projectId);
    const needle = safeText(query,256);
    const rows = this.#db.prepare(`SELECT p.id,p.project_id,r.version,r.manifest
      FROM releases r JOIN proposals p ON p.id=r.proposal
      WHERE r.project_id=? AND r.state='active' AND p.state='promoted' AND
        (instr(lower(p.body),lower(?))>0 OR instr(lower(p.title),lower(?))>0)
      ORDER BY r.approved_at DESC,r.rowid DESC LIMIT 25`).all(project, needle, needle);
    return rows.map(row => {
      const location = paths(this.#root,row,row.version);
      const content = checkedArtifacts(location,row.manifest);
      const manifest = JSON.parse(row.manifest);
      return { id: manifest.id, version: row.version, sha256: manifest.sha256, manifest, content };
    });
  }

  rollback(projectId, skillId, version) {
    const project = identifier(projectId);
    const skill = identifier(skillId);
    return this.#tx(() => {
      const head = this.#head(project, skill);
      if (!head || head.version !== version) throw new Error('Rollback requires the current active version');
      const p = this.#proposal(head.proposal);
      const location = paths(this.#root,p,version);
      // The operator may need to withdraw a damaged release. Only the release
      // being restored must pass integrity checks before becoming visible again.
      const previous = this.#db.prepare(`SELECT * FROM releases WHERE project_id=? AND skill=? AND version=?
        AND state='superseded'`).get(project,skill,p.base);
      if (p.base && !previous) throw new Error('Missing rollback target');
      if (previous) checkedArtifacts(paths(this.#root,this.#proposal(previous.proposal),p.base),previous.manifest);
      this.#db.prepare("UPDATE releases SET state='archived',archived_at=? WHERE proposal=?").run(Date.now(),p.id);
      if (previous) this.#db.prepare("UPDATE releases SET state='active' WHERE proposal=?").run(previous.proposal);
      this.#db.prepare("UPDATE proposals SET state='archived' WHERE id=?").run(p.id);
      return { archived: location.skillPath, sha256: JSON.parse(head.manifest).sha256, activeVersion: previous?.version ?? null };
    });
  }

  listSkills(projectId){
    const project=identifier(projectId);
    return this.#db.prepare('SELECT p.id,p.project_id,r.version,r.manifest,r.state FROM releases r JOIN proposals p ON p.id=r.proposal WHERE r.project_id=? ORDER BY r.skill,r.version DESC').all(project).map(row=>{
      const manifest=JSON.parse(row.manifest),location=paths(this.#root,row,row.version);
      let content=null,error=null;try{content=checkedArtifacts(location,row.manifest)}catch(e){error=String(e.message)}
      return {id:manifest.id,version:row.version,state:row.state,manifest,content,sha256:manifest.sha256,path:location.skillPath,error,source:'evolution'};
    });
  }
  listProposals(projectId) {
    const project=identifier(projectId);
    return this.#db.prepare('SELECT id,skill,title,state,conflict,hash,base,verified_at AS verifiedAt,error_id AS errorId,event,body AS procedure,author_id AS authorId,review FROM proposals WHERE project_id=? ORDER BY rowid DESC LIMIT 100').all(project)
      .map(row=>({...row,event:JSON.parse(row.event),review:row.review?JSON.parse(row.review):null}));
  }
  close() { this.#db.close(); }
}
