import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Evolution } from '../packages/evolution/src/index.mjs';
import { openLearningSession } from '../packages/evolution/src/session.mjs';

const fixture = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kutter-evolution-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const parseRows = (line, procedure) => line.split(procedure.includes('pipe delimiter') ? '|' : ',');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const error = (id, authorId, title, procedure, extra = {}) => ({
  projectId: 'project-a', authorId, errorId: id,
  errorEvent: { type: 'test.failed', name: 'delimiter-fixture' },
  title, procedure, ...extra,
});

test('a verified Markdown example stays inert and a denied operator decision creates no skill', async t => {
  const root = await fixture(t);
  const marker = join(root, 'should-not-exist.txt');
  const example = "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'fixture')";
  const instructions = 'Example only:\n```javascript\n' + example + '\n```';
  let decision = false;
  const host = new Evolution(root, {
    verifier: ({ proposalHash }) => ({ verified: true, verifierId: 'reviewer', proposalHash,
      evidence: [{ test: 'example-content-check', sha256: sha256(instructions) }] }),
    approveOperator: () => decision,
  });
  try {
    const p = host.propose(error('example-error', 'writer', 'Annotated example', instructions));
    await host.verify(p.id);
    await assert.rejects(host.approve(p.id, { operatorId: 'fixture-operator' }), /denied/i);
    await assert.rejects(access(join(root, 'skills')), { code: 'ENOENT' });
    decision = true;
    await host.approve(p.id, { operatorId: 'fixture-operator' });
    const [result] = host.retrieve({ projectId: 'project-a', query: 'Example only' });
    assert.ok(result.content.includes(example));
    assert.equal(result.manifest.executable, false);
    await assert.rejects(access(marker), { code: 'ENOENT' });
  } finally { host.close(); }
});

test('retry completes only an approved artifact prefix and competing approvals activate one version', async t => {
  const root = await fixture(t);
  const callbacks = {
    verifier: ({ proposalHash }) => ({
      verified: true, verifierId: 'fixture-reviewer', proposalHash,
      evidence: [{ test: 'fixture', sha256: sha256('observed-output') }],
    }),
    approveOperator: () => true,
  };
  const first = new Evolution(root, callbacks);
  const second = new Evolution(root, callbacks);
  try {
    const p = first.propose(error('error-retry', 'author', 'Recover metadata', 'Keep verified metadata.'));
    await first.verify(p.id);
    const folder = join(root, 'skills', sha256('project-a'), 'v1-' + p.id);
    await mkdir(folder, { recursive: true });
    const file = join(folder, 'SKILL.md');
    await writeFile(file, 'unexpected fixture bytes');
    const operator = { operatorId: 'fixture-operator' };
    await assert.rejects(first.approve(p.id, operator), /conflicting/i);
    assert.equal(await readFile(file, 'utf8'), 'unexpected fixture bytes');
    assert.deepEqual(second.retrieve({ projectId: 'project-a', query: 'metadata' }), []);
    await writeFile(file, '---\nname: ');
    const results = await Promise.allSettled([first.approve(p.id, operator), second.approve(p.id, operator)]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.match(results.find(item => item.status === 'rejected').reason.message, /stale/i);
    assert.equal(second.retrieve({ projectId: 'project-a', query: 'metadata' })[0].version, 1);
    assert.match(await readFile(file, 'utf8'), /Keep verified metadata/);
  } finally { first.close(); second.close(); }
});

test('independent replay promotes a hash-checked skill reusable in a read-only new session', async t => {
  const dataDir = await fixture(t);
  let approvals = 0;
  const evolution = new Evolution(dataDir, {
    verifier: async ({ procedure, proposalHash }) => {
      const output = parseRows('alpha|beta', procedure);
      const passed = JSON.stringify(output) === '["alpha","beta"]';
      return {
        verified: passed,
        proposalHash,
        verifierId: 'independent-fixture-verifier',
        evidence: [{ test: 'delimiter-fixture', sha256: sha256(JSON.stringify(output)) }],
      };
    },
    approveOperator: async ({ proposalId, operatorId, proposalHash }) => {
      approvals++;
      return Boolean(proposalId && operatorId && proposalHash);
    },
  });

  try {
    assert.deepEqual(parseRows('alpha|beta', ''), ['alpha|beta']);
    const proposal = evolution.propose(error(
      'error-001', 'session-one', 'Fix import order',
      'For this fixture, split rows on the observed pipe delimiter before checking fields.',
    ));
    assert.equal(proposal.state, 'pending');
    assert.equal((await evolution.verify(proposal.id, { untrusted: true })).state, 'verified');
    assert.equal(approvals, 0, 'verification must not auto-approve');

    const promoted = await evolution.approve(proposal.id, { operatorId: 'operator-a', expectedVersion: 0 });
    assert.equal(approvals, 1);
    const expectedManifest = { ...promoted };
    delete expectedManifest.skillPath;
    delete expectedManifest.manifestPath;
    assert.deepEqual(JSON.parse(await readFile(promoted.manifestPath, 'utf8')), expectedManifest);
    const bytes = await readFile(promoted.skillPath, 'utf8');
    assert.match(bytes, /pipe delimiter/);
    assert.equal(sha256(bytes), promoted.sha256);
    assert.deepEqual(promoted.evidence, [{ test: 'delimiter-fixture', sha256: sha256('["alpha","beta"]') }]);
  } finally {
    evolution.close();
  }

  const session = openLearningSession(dataDir, { projectId: 'project-a', sessionId: 'session-two' });
  try {
    const results = session.search('pipe delimiter');
    assert.equal(results.procedures.length, 1);
    assert.equal('propose' in session, false);
    assert.equal('approve' in session, false);
    assert.equal(JSON.stringify(parseRows('alpha|beta', results.procedures[0].content)), '["alpha","beta"]');
    assert.deepEqual(session.search('pipe delimiter').procedures[0], results.procedures[0]);
    assert.deepEqual(session.search('pipe delimiter').entries, []);
  } finally {
    session.close();
  }

  const otherProject = new Evolution(dataDir);
  try {
    assert.deepEqual(otherProject.retrieve({ projectId: 'project-b', query: 'pipe delimiter' }), []);
  } finally {
    otherProject.close();
  }
});

test('hypotheses, failed verification, self-verification, missing verifier, and spoofed approval are blocked', async t => {
  const dataDir = await fixture(t);
  const service = new Evolution(dataDir, {
    verifier: async ({ proposalHash, authorId }) => ({
      verified: true,
      proposalHash,
      verifierId: authorId,
      evidence: [{ test: 'self-review', sha256: 'a'.repeat(64) }],
    }),
  });
  try {
    const hypothesis = service.propose(error('error-002', 'session-a', 'Possible fix', 'Maybe this fixes it.', { hypothesis: true }));
    assert.equal(hypothesis.state, 'blocked');
    await assert.rejects(service.approve(hypothesis.id, { operatorId: 'operator-a' }), /verified/i);

    const selfReview = service.propose(error('error-003', 'session-a', 'Self review', 'Candidate fix for independent review.'));
    assert.equal((await service.verify(selfReview.id, {})).state, 'blocked');

    const noEvidence = new Evolution(dataDir);
    try {
      const candidate = noEvidence.propose(error('error-004', 'session-a', 'Unverified fix', 'A possible unverified procedure.'));
      await assert.rejects(noEvidence.verify(candidate.id, {}), /verifier/i);
      await assert.rejects(noEvidence.approve(candidate.id, { operatorId: 'operator-a', operatorApproved: true }), /unknown|invalid/i);
      assert.deepEqual(noEvidence.retrieve({ projectId: 'project-a', query: 'procedure' }), []);
    } finally {
      noEvidence.close();
    }
    assert.deepEqual(service.retrieve({ projectId: 'project-a', query: 'possible' }), []);
  } finally {
    service.close();
  }
});

test('duplicate/conflict detection, exact replay evidence, executable rejection, and stale versions', async t => {
  const dataDir = await fixture(t);
  const service = new Evolution(dataDir, {
    verifier: async ({ procedure, proposalHash }) => {
      const output = parseRows('alpha|beta', procedure);
      return {
        verified: output.length === 2,
        proposalHash,
        verifierId: 'independent-fixture-verifier',
        evidence: [{ test: 'delimiter-fixture', sha256: sha256(JSON.stringify(output)) }],
      };
    },
    approveOperator: async () => true,
  });
  try {
    const original = error('error-005', 'session-a', 'Safe recovery', 'For this fixture, split rows on the pipe delimiter.');
    const proposal = service.propose(original);
    assert.equal(service.propose(original).duplicate, true);
    assert.throws(() => service.propose({ ...original, callerScript: 'touch marker' }), /unknown|invalid/i);

    const conflict = service.propose(error('error-006', 'session-a', 'Safe recovery', 'A conflicting recovery sequence.'));
    assert.equal(conflict.state, 'blocked');
    assert.equal((await service.verify(proposal.id, {})).state, 'verified');
    await assert.rejects(service.approve(proposal.id, { operatorId: 'operator-a', scripts: ['run.js'] }), /executable/i);
    await assert.rejects(service.approve(proposal.id, { operatorId: 'operator-a', executable: true }), /executable/i);
    await service.approve(proposal.id, { operatorId: 'operator-a', expectedVersion: 0 });

    const stale = service.propose(error('error-007', 'session-b', 'Safe recovery', 'For this fixture, split rows on the pipe delimiter, then check the parsed field count.', { expectedBase: 0 }));
    assert.equal(stale.state, 'blocked');
    const staleApproval = service.propose(error('error-011', 'session-b', 'Safe recovery', 'For this fixture, split rows on pipe delimiter and assert both fields remain intact.', { expectedBase: 1 }));
    await service.verify(staleApproval.id, {});
    await assert.rejects(service.approve(staleApproval.id, { operatorId: 'operator-a', expectedVersion: 0 }), /version|stale/i);
  } finally {
    service.close();
  }
});

test('tampered SKILL.md or manifest is excluded from retrieval', async t => {
  const dataDir = await fixture(t);
  const service = new Evolution(dataDir, {
    verifier: async ({ proposalHash }) => ({
      verified: true,
      proposalHash,
      verifierId: 'independent-verifier',
      evidence: [{ test: 'fixture', sha256: 'd'.repeat(64) }],
    }),
    approveOperator: async () => true,
  });
  try {
    const proposal = service.propose(error('error-008', 'session-a', 'Tamper check', 'A validated procedure for a fixture.'));
    await service.verify(proposal.id, {});
    const release = await service.approve(proposal.id, { operatorId: 'operator-a', expectedVersion: 0 });
    const goodSkill = await readFile(release.skillPath, 'utf8');
    const goodManifest = await readFile(release.manifestPath, 'utf8');

    await writeFile(release.skillPath, `${goodSkill}tampered\n`);
    assert.throws(() => service.retrieve({ projectId: 'project-a', query: 'validated procedure' }), /integrity/i);
    await writeFile(release.skillPath, goodSkill);

    await writeFile(release.manifestPath, `${goodManifest.trim()} `);
    assert.throws(() => service.retrieve({ projectId: 'project-a', query: 'validated procedure' }), /integrity/i);
    await writeFile(release.manifestPath, goodManifest);
    assert.equal(service.retrieve({ projectId: 'project-a', query: 'validated procedure' }).length, 1);
  } finally {
    service.close();
  }
});

test('rollback archives v2 and restores v1 for a reopened session', async t => {
  const dataDir = await fixture(t);
  const service = new Evolution(dataDir, {
    verifier: async ({ proposalHash }) => ({
      verified: true,
      proposalHash,
      verifierId: 'independent-verifier',
      evidence: [{ test: 'fixture', sha256: 'e'.repeat(64) }],
    }),
    approveOperator: async () => true,
  });
  try {
    const first = service.propose(error('error-009', 'session-a', 'Versioned fix', 'First validated fixture procedure.'));
    await service.verify(first.id, {});
    await service.approve(first.id, { operatorId: 'operator-a', expectedVersion: 0 });
    const second = service.propose(error('error-010', 'session-a', 'Versioned fix', 'Second validated fixture procedure.', { expectedBase: 1 }));
    await service.verify(second.id, {});
    await service.approve(second.id, { operatorId: 'operator-a', expectedVersion: 1 });
    assert.equal(service.retrieve({ projectId: 'project-a', query: 'fixture procedure' })[0].version, 2);
    const rollback = service.rollback('project-a', 'versioned-fix', 2);
    assert.equal(rollback.activeVersion, 1);
    assert.match(await readFile(rollback.archived, 'utf8'), /Second validated/);
  } finally {
    service.close();
  }

  const reopened = new Evolution(dataDir);
  try {
    const active = reopened.retrieve({ projectId: 'project-a', query: 'fixture procedure' });
    assert.equal(active.length, 1);
    assert.equal(active[0].version, 1);
    assert.match(active[0].content, /First validated/);
  } finally {
    reopened.close();
  }
});
