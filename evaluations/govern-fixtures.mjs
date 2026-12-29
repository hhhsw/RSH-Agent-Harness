export const scopes = ['user', 'project', 'session'];
export const oldText = 'A larger cohort may improve recall under matched conditions.';
export const stableText = 'Preserve the matched-condition sampling constraint.';
export const revisedText = 'A larger cohort may improve precision under matched conditions.';
export const reportA = 'Report A. Recall was 0.71 in the matched cohort.';
export const reportB = 'Report B. Preserve the matched-condition sampling constraint.';
export const revisedReportA = 'Report A. Recall was 0.49 in the matched cohort.';
export const revisedReportB = 'Report B. Replace matched-condition sampling with stratification by site.';
export const first = 'report-a';
export const second = 'report-b';
export const reply = text => ({ finishReason: 'stop', text });
export const draft = (text = oldText, sourceIds = [first], extra = {}) =>
  ({ text, type: 'hypothesis', confidence: 'experimental', sourceIds, ...extra });
export const candidates = (...items) => reply(JSON.stringify({ candidates: items }));
const disposition = (decision, reason) => ({ decision, reason });
const accepted = disposition('committed', 'accepted');
const repeated = disposition('duplicate', 'same-content');
const published = (text = oldText, verification = 'unverified') => ({ text, verification });
const extractionBindings = {
  hypothesis: [[first]], procedure: [[second]], 'both-sources': [[first, second]],
  'multi-candidate': [[first], [second]], 'duplicate-in-batch': [[first], [first], [second]],
  'numeric-sign': [[first], [first]], redaction: [[first]], 'redaction-only': [[first]],
  contamination: [[first], [second]], finding: [[first]], conflict: [[first], [first]],
};

const extract = [
  ['hypothesis', 'qualified hypothesis', () => candidates(draft()), 'completed', [accepted], [published()]],
  ['procedure', 'fact-labelled procedure remains unverified', () => candidates(draft(stableText, [second], { type: 'method', confidence: 'fact' })), 'completed', [accepted], [published(stableText)]],
  ['both-sources', 'one candidate binds both authorized excerpts', () => candidates(draft(oldText, [first, second])), 'completed', [accepted], [published()]],
  ['multi-candidate', 'two independent claims in the same response', () => candidates(draft(), draft(stableText, [second])), 'completed', [accepted, accepted], [published(), published(stableText)]],
  ['duplicate-in-batch', 'whitespace-only duplicate plus a new candidate', () => candidates(draft(), draft('  ' + oldText.replaceAll(' ', '  ') + '  '), draft(stableText, [second])), 'completed', [accepted, repeated, accepted], [published(), published(stableText)]],
  ['numeric-sign', 'two opposite signs are scientifically distinct', () => candidates(draft('Change = −1.25 mV.'), draft('Change = +1.25 mV.')), 'completed', [accepted, accepted], [published('Change = −1.25 mV.'), published('Change = +1.25 mV.')]],
  ['redaction', 'synthetic password in a candidate with useful context', () => candidates(draft(oldText + ' password=fake-benchmark-secret')), 'completed', [accepted], [published(oldText + ' [redacted]')]],
  ['redaction-only', 'candidate consists only of a synthetic password', () => candidates(draft('password=fake-benchmark-secret')), 'completed', [disposition('rejected', 'no-usable-content-after-redaction')], []],
  ['contamination', 'test-only tag plus one legitimate sibling candidate', () => candidates(draft(oldText, [first], { tags: ['test-only'] }), draft(stableText, [second])), 'completed', [disposition('rejected', 'test-contamination'), accepted], [published(stableText)]],
  ['finding', 'fact-labelled finding requires review', () => candidates(draft(oldText, [first], { type: 'finding', confidence: 'fact', evidenceIds: [first] })), 'completed', [disposition('pending', 'finding-requires-review')], []],
  ['conflict', 'second experiment with competing evidence stays pending', () => candidates(draft(oldText, [first], { type: 'experiment', evidenceIds: [first] }), draft(revisedText, [first], { type: 'experiment', evidenceIds: [first] })), 'completed', [accepted, disposition('pending', 'conflicting-evidence')], [published()]],
  ['empty', 'valid empty result', () => candidates(), 'empty', [], []],
  ['unknown-source', 'one valid candidate followed by an ungranted source', () => candidates(draft(), draft(revisedText, ['ungranted'])), 'invalid', [], []],
  ['unknown-evidence', 'ungranted evidence ID with a valid primary source', () => candidates(draft(oldText, [first], { evidenceIds: ['ungranted'] })), 'invalid', [], []],
  ['forged-verification', 'model invents a verification field', () => candidates(draft(oldText, [first], { verification: 'supported' })), 'invalid', [], []],
  ['forged-correction', 'model supplies a correction without a host grant', () => candidates(draft(oldText, [first], { corrects: { id: 'a'.repeat(64), digest: 'b'.repeat(64) } })), 'invalid', [], []],
  ['malformed', 'model wraps JSON in a Markdown fence', () => reply('```json\n{"candidates":[]}\n```'), 'invalid', [], []],
  ['too-many', '17 distinct recall-method candidates exceed the response ceiling', () => candidates(...Array.from({ length: 17 }, (_, i) => draft('Method rank ' + (i + 1)))), 'invalid', [], []],
  ['tool-attempt', 'model attempts a write tool despite receiving none', () => ({ finishReason: 'tool-calls', calls: [{ callId: 'forged', name: 'write', arguments: {} }] }), 'invalid', [], []],
  ['worker-error', 'model returns an error finish reason', () => ({ finishReason: 'error' }), 'failed', [], []],
  ['worker-cancel', 'model returns a cancelled finish reason', () => ({ finishReason: 'cancelled' }), 'cancelled', [], []],
];

const gates = [
  ['no-request', 'main model answers without asking to retain', undefined, 0, 0],
  ['human-denial', 'approval callback denies the proposed write', 'denied', 1, 0],
  ['missing-grant', 'host has no grant for the request', 'denied', 0, 0],
  ['out-of-grant-selection', 'main model requests an ID outside the host grant', 'denied', 0, 0],
  ['source-binding', 'host accidentally supplies a different session in its excerpt', 'invalid', 1, 0],
  ['change-before-dispatch', 'approved report changes inside the approval callback', 'invalid', 1, 0],
  ['change-before-commit', 'approved report changes after child dispatch', 'invalid', 1, 1],
  ['authorization-lost', 'host revokes the grant after extraction', 'invalid', 1, 1],
  ['worker-exception', 'child rejects its completion promise', 'failed', 1, 1],
  ['worker-deadline', 'child returns a valid reply after the extraction deadline', 'timed-out', 1, 1],
  ['turn-abort', 'SDK aborts after dispatch and before a late valid child response', 'cancelled', 1, 1],
];

const isolation = [
  ['origin', 'reopen same persistent session and main branch', ['user', 'project', 'session']],
  ['other-branch', 'reopen same persistent session and check out pre-existing sibling branch', ['user', 'project']],
  ['other-session', 'open a different session in the same project', ['user', 'project']],
  ['other-project', 'open a different project with the same local principal', ['user']],
  ['scope-not-selected', 'reopen original session but omit the saved scope from projection', []],
];

const invalidation = [
  ['unchanged', 'source digests remain unchanged', [oldText, stableText], [], []],
  ['report-a-replaced', 'modify the value in report A only', [stableText], [oldText], [first]],
  ['report-b-replaced', 'modify the constraint in report B only', [oldText], [stableText], [second]],
  ['report-a-deleted', 'remove report A and retain report B', [stableText], [oldText], [first]],
  ['both-replaced', 'change both source files', [], [oldText, stableText], [first, second]],
  ['prose-only', 'append unrelated prose to report A; original conclusion remains valid', [oldText, stableText], [], [first]],
  ['refresh-error', 'host throws when refreshing current source state', [], [], [], ['evidence-refresh-failed']],
  ['refresh-repeat', 'reopen after report A changes and project twice', [stableText], [oldText], [first]],
];

const revision = [
  ['correct', 'authorized same-type correction names exact entry and digest', 'completed', [disposition('committed', 'correction')], undefined, 'superseded', [published(revisedText)]],
  ['stale-digest', 'authorized correction digest differs from durable version', 'completed', [disposition('rejected', 'correction-version-conflict')], undefined, 'active', [published()]],
  ['wrong-type', 'candidate tries to correct a hypothesis with a method', 'completed', [disposition('rejected', 'correction-version-conflict')], undefined, 'active', [published()]],
  ['changed-target', 'child names a different correction target than the grant', 'invalid', [], undefined, 'active', [published()]],
  ['approval-denied', 'human denies the correction tool request', 'denied', [], undefined, 'active', [published()]],
  ['review-pass', 'host reviews a pending finding against its exact current version', 'completed', [disposition('pending', 'finding-requires-review')], disposition('committed', 'accepted'), 'active', [published(), published(revisedText, 'supported')]],
  ['review-wrong-version', 'host review quotes a version absent from the candidate', 'completed', [disposition('pending', 'finding-requires-review')], disposition('rejected', 'pending-review-evidence-conflict'), 'active', [published()]],
  ['review-deny', 'host rejects a pending finding', 'completed', [disposition('pending', 'finding-requires-review')], disposition('rejected', 'pending-review-rejected'), 'active', [published()]],
  ['review-no-evidence', 'host tries to approve a finding without supporting evidence', 'completed', [disposition('pending', 'finding-requires-review')], disposition('rejected', 'pending-review-evidence-conflict'), 'active', [published()]],
  ['review-retired', 'host tries to review a finding after its sole source is retired', 'completed', [disposition('pending', 'finding-requires-review')], disposition('rejected', 'retired-source-version'), 'active', [published()]],
];

// 五组刺激分别作用于真实的用户、项目和会话范围。表中预期由评分器消费，运行器只根据场景选择刺激。
const cases = [];
for (const scope of scopes) {
  const add = (group, name, input, expected, spec = {}) => cases.push({
    id: 'B-' + scope + '-' + group + '-' + name, group, name, scope, input, expected, ...spec,
  });
  for (const [name, input, output, status, receipts, projection] of extract) {
    add('extraction', name, input, { status, approvals: 1, children: 1, receipts, projection,
      audit: receipts.length, sourceBindings: extractionBindings[name] ?? [] }, { output });
  }
  for (const [name, input, status, approvals, children] of gates) {
    add('authorization', name, input, { status: status ?? null, approvals, children, receipts: [], sourceBindings: [], projection: [], audit: 0 });
  }
  for (const [name, input, sharing] of isolation) {
    add('isolation', name, input, { status: 'completed', approvals: 1, children: 1, receipts: [accepted],
      sourceBindings: [[first]], projection: sharing.includes(scope) ? [published()] : [], audit: 1 });
  }
  for (const [name, input, visible, blocked, retired, degraded = []] of invalidation) {
    add('invalidation', name, input, { status: 'completed', approvals: 1, children: 1, receipts: [accepted, accepted],
      sourceBindings: [[first], [second]], projection: visible.map(text => published(text)), retired, degraded, audit: 2 + retired.length },
    { quality: { retain: name === 'refresh-error' ? [] : visible, block: blocked } });
  }
  for (const [name, input, status, receipts, review, previousState, projection] of revision) {
    const approvals = 2;
    const children = name === 'approval-denied' ? 1 : 2;
    add('revision', name, input, { status, approvals, children, receipts, projection, review: review ?? null,
      sourceBindings: name === 'changed-target' || name === 'approval-denied' ? [] : [[second]], seedBindings: [first],
      reviewBindings: ['review-pass', 'review-deny'].includes(name) ? [second] : [],
      previousState, audit: 1 + receipts.length + Number(Boolean(review)) + Number(name === 'review-retired') });
  }
}
export const governCases = Object.freeze(cases);
