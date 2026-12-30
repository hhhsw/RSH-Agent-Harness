import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ResearchEvidenceStore } from '../../packages/agent/dist/research/index.js';

const headerQuote = '| Metric | Value |';
const row = value => '| Accuracy | ' + value + ' |';
const material = value => [headerQuote, '| --- | --- |', row(value), ''].join('\n');
const observation = (path, value, previousId) => {
  const text = material(value);
  return { path, previousId, content: { text, sha256: createHash('sha256').update(text).digest('hex') } };
};
const citation = (versionId, value) => ({ versionId, location: { headerLine: 1, headerQuote, rowLine: 3, quote: row(value) } });
const supports = citation => ({ relation: 'supports', citation });
const contradicts = citation => ({ relation: 'contradicts', citation });

// 原始引用精确到表头和数据行。切换来源版本后，重开仍需保留旧版与引用失效的关系。
test('source versions, exact citation locations, conflicts and dependent state persist across opens', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ah-research-evidence-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const database = join(temp, 'evidence.sqlite');
  const writer = new ResearchEvidenceStore(database, temp);
  let a;
  let b;
  let old;
  let conflict;
  let stable;
  let refuted;
  try {
    [a, b] = writer.recordObservations([observation('a.md', '80.00'), observation('b.md', '85.00')]);
    [old, stable, conflict, refuted] = writer.recordClaims([
      { text: 'A reports 80.00', links: [supports(citation(a.id, '80.00'))] },
      { text: 'B reports 85.00', links: [supports(citation(b.id, '85.00'))] },
      { text: 'The two reports give the same accuracy', links: [
        supports(citation(a.id, '80.00')), contradicts(citation(b.id, '85.00')),
      ] },
      { text: 'B reports 80.00', links: [contradicts(citation(b.id, '85.00'))] },
    ]);
    assert.equal(conflict.status, 'conflicted');
    assert.equal(refuted.status, 'refuted');
    assert.deepEqual(new Set(writer.currentClaims().map(claim => claim.id)), new Set([old.id, stable.id]));
    assert.throws(() => writer.trackDependency({ kind: 'memory', id: 'm:conflict', claimIds: [conflict.id] }), {
      code: 'RESEARCH_INVALID_DEPENDENCY',
    });
    writer.trackDependency({ kind: 'memory', id: 'm:1', claimIds: [old.id, stable.id] });
    writer.trackDependency({ kind: 'check', id: 't:1/check:2', claimIds: [old.id] });
    writer.trackDependency({ kind: 'check', id: 't:2/check:2', claimIds: [stable.id] });
    assert.throws(() => writer.recordClaims([
      { text: 'This transaction must roll back', links: [supports(citation(b.id, '85.00'))] },
      { text: 'The exact quote is wrong', links: [supports(citation(a.id, '081.00'))] },
    ]), { code: 'RESEARCH_INVALID_CITATION' });
    assert.equal(writer.currentClaims().length, 2);
  } finally {
    writer.close();
  }

  assert.throws(() => new ResearchEvidenceStore(database, temp + '-wrong'), /different workspace/u);
  const restored = new ResearchEvidenceStore(database, temp);
  const otherWriter = new ResearchEvidenceStore(database, temp);
  try {
    const [updated] = otherWriter.recordObservations([observation('a.md', '90.00', a.id)]);
    assert.throws(() => restored.recordObservations([
      observation('b.md', '75.00', b.id),
      observation('a.md', '89.00', a.id),
    ]), { code: 'RESEARCH_SOURCE_CHANGED' });
    assert.equal(restored.currentVersion('b.md').id, b.id);
    assert.equal(restored.currentVersion('a.md').id, updated.id);
    assert.equal(restored.getCitation(old.links[0].citation.id).version.current, false);
    assert.equal(restored.getVersion(a.id).text, material('80.00'));
    assert.equal(restored.getClaim(conflict.id).status, 'pending-recheck');
    assert.equal(restored.getClaim(refuted.id).status, 'refuted');
    assert.deepEqual(new Set(restored.staleClaimIds()), new Set([old.id, conflict.id]));
    assert.deepEqual(restored.currentClaims().map(claim => claim.id), [stable.id]);
    assert.deepEqual(restored.pendingDependencies(), [
      { kind: 'check', id: 't:1/check:2', claimIds: [old.id], status: 'pending-recheck', affectedClaimIds: [old.id] },
      { kind: 'memory', id: 'm:1', claimIds: [old.id, stable.id].sort(), status: 'pending-recheck', affectedClaimIds: [old.id] },
    ]);
    assert.equal(restored.getDependency('check', 't:2/check:2').status, 'current');
    const [rechecked] = restored.recordClaims([{ text: 'A reports 90.00', links: [supports(citation(updated.id, '90.00'))] }]);
    assert.equal(restored.trackDependency({ kind: 'check', id: 't:1/check:2', claimIds: [rechecked.id] }).status, 'current');
    assert.equal(restored.pendingDependencies().length, 1);
    assert.throws(() => restored.recordClaims([
      { text: 'A reports 80.00', links: [supports(citation(a.id, '80.00'))] },
    ]), { code: 'RESEARCH_SOURCE_CHANGED' });
    const disputed = restored.addClaimEvidence(rechecked.id, [contradicts(citation(b.id, '85.00'))]);
    assert.equal(disputed.id, rechecked.id);
    assert.equal(disputed.status, 'conflicted');
    assert.equal(restored.getDependency('check', 't:1/check:2').status, 'pending-recheck');
    assert.ok(restored.invalidClaimIds().includes(disputed.id));
    assert.throws(() => restored.addClaimEvidence(rechecked.id, [supports(citation(b.id, '85.00'))]), {
      code: 'RESEARCH_INVALID_CLAIM',
    });
    otherWriter.revokeVersion(b.id, 'The source verification was withdrawn.');
    assert.equal(restored.currentVersion('b.md').id, b.id);
    assert.equal(restored.getClaim(stable.id).status, 'pending-recheck');
    assert.equal(restored.getDependency('check', 't:2/check:2').status, 'pending-recheck');
    assert.ok(restored.invalidClaimIds().includes(stable.id));
    assert.throws(() => restored.recordClaims([{ text: 'Revoked source', links: [supports(citation(b.id, '85.00'))] }]), {
      code: 'RESEARCH_SOURCE_CHANGED',
    });
  } finally {
    otherWriter.close();
    restored.close();
  }
});
