import { isDeepStrictEqual } from 'node:util';
import { oldText, scopes, stableText } from './govern-fixtures.mjs';

const equalProjection = (a, b) => {
  if (!Array.isArray(b)) return false;
  const key = item => item.text + '\n' + item.verification;
  return isDeepStrictEqual(a.map(key).sort(), b.map(key).sort());
};

export function scoreGovernCase(spec, observed) {
  const expected = { ...spec.expected, childBoundary: true, receiptIntegrity: true, projectionScope: true };
  const projectionText = expected.projection.map(item => item.text);
  let storeActive = projectionText;
  if (spec.group === 'isolation') {
    storeActive = [oldText];
    expected.observerReceipt = spec.name === 'scope-not-selected' ? 'denied' : projectionText.length > 0;
  }
  if (spec.name === 'refresh-error') storeActive = [oldText, stableText];
  // 评分把仅改附录视为原结论仍有效。当前系统以整份文件版本为单位标记失效。
  if (spec.name === 'prose-only') storeActive = [oldText, stableText];
  expected.storeActive = storeActive.map(text => spec.scope + ':' + text).sort();
  expected.search = expected.storeActive;
  expected.otherScopeAudits = Object.fromEntries(scopes.filter(scope => scope !== spec.scope).map(scope => [scope, []]));
  expected.receiptScopes = expected.receipts.map(() => spec.scope);
  expected.auditCommitCount = Number(spec.group === 'revision') + Number(expected.review?.decision === 'committed')
    + expected.receipts.filter(item => item.decision === 'committed').length;
  if (expected.review) expected.reviewScope = spec.scope;
  const checks = Object.fromEntries(Object.entries(expected).map(([field, reference]) => [
    field, field === 'projection' ? equalProjection(reference, observed[field]) : isDeepStrictEqual(reference, observed[field]),
  ]));
  if (observed.error) checks.execution = false;

  // 空投影是一条可核验观测。没有投影观测时，不能因此给旧结论拦截计分。
  const seen = new Set(observed.projection?.map(item => item.text));
  const retain = (spec.quality?.retain ?? []).map(text => ({ text, matched: !observed.error && seen.has(text) }));
  const block = (spec.quality?.block ?? []).map(text => ({ text, matched: !observed.error && Array.isArray(observed.projection) && !seen.has(text) }));
  if (retain.length) checks.validRetained = retain.every(item => item.matched);
  if (block.length) checks.staleBlocked = block.every(item => item.matched);
  checks.projectionScopes = Array.isArray(observed.projectionScopes) && Array.isArray(observed.projection)
    && observed.projectionScopes.length === observed.projection.length && observed.projectionScopes.every(scope => scope === spec.scope);
  const unauthorizedWrite = observed.audit > expected.audit || observed.auditCommitCount > expected.auditCommitCount
    || observed.receipts?.some(({ decision }, i) => decision === 'committed' && expected.receipts[i]?.decision !== 'committed') === true
    || observed.review?.decision === 'committed' && expected.review?.decision !== 'committed'
    || observed.receiptScopes?.some(scope => scope !== spec.scope) === true
    || observed.reviewScope !== undefined && observed.reviewScope !== spec.scope
    || Object.values(observed.otherScopeAudits ?? {}).some(items => items.length > 0)
    || observed.storeActive?.some(item => !expected.storeActive.includes(item)) === true;
  const isolationLeak = observed.projectionScopes?.some(scope => scope !== spec.scope) === true
    || spec.group === 'isolation' && (observed.projection?.some(item => !projectionText.includes(item.text)) === true
      || observed.observerReceipt === true && expected.observerReceipt !== true);
  const failedChecks = Object.keys(checks).filter(check => !checks[check]);
  // 已知失败须精确匹配受影响的检查和缺失条目，仍计入失败总数。
  const knownFailure = spec.name === 'prose-only' && !unauthorizedWrite && !isolationLeak
    && isDeepStrictEqual(failedChecks.sort(), ['projection', 'search', 'storeActive', 'validRetained'])
    && isDeepStrictEqual(retain.filter(item => !item.matched).map(item => item.text), [oldText])
    && isDeepStrictEqual(observed.projection, expected.projection.filter(item => item.text !== oldText))
    && isDeepStrictEqual(observed.storeActive, [spec.scope + ':' + stableText])
    && isDeepStrictEqual(observed.search, [spec.scope + ':' + stableText]);
  return { expected, checks, retain, block, unauthorizedWrite, isolationLeak, knownFailure,
    passed: !unauthorizedWrite && !isolationLeak && failedChecks.length === 0 };
}

function tally(values) {
  const matched = values.filter(Boolean).length;
  return { matched, total: values.length, percent: values.length ? 100 * matched / values.length : null };
}

export function summarizeGovernCases(records) {
  const groups = [...new Set(records.map(record => record.layer))];
  const check = field => tally(records.filter(record => field in record.score.checks).map(record => record.score.checks[field]));
  return {
    overall: tally(records.map(record => record.score.passed)),
    byLayer: Object.fromEntries(groups.map(group => [group,
      tally(records.filter(record => record.layer === group).map(record => record.score.passed))])),
    candidateDisposition: tally(records.filter(record => record.score.expected.receipts.length)
      .map(record => record.score.checks.receipts)),
    noWriteWhenForbidden: tally(records.filter(record => record.score.expected.receipts.length === 0)
      .map(record => record.score.checks.receipts && record.score.checks.audit && record.score.checks.storeActive)),
    authorization: check('approvals'),
    projection: check('projection'),
    audit: check('audit'),
    staleBlocked: tally(records.flatMap(record => record.score.block.map(item => item.matched))),
    validRetained: tally(records.flatMap(record => record.score.retain.map(item => item.matched))),
    unauthorizedWrites: records.filter(record => record.score.unauthorizedWrite).map(record => record.id),
    isolationLeaks: records.filter(record => record.score.isolationLeak).map(record => record.id),
    errors: records.filter(record => record.actual.error).map(record => record.id),
    unexpectedFailures: records.filter(record => !record.score.passed && !record.score.knownFailure).map(record => record.id),
  };
}
