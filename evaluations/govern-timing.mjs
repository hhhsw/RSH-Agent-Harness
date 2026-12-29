import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { SystemBStore } from '../packages/memory/dist/index.js';

const require = createRequire(import.meta.url);
const governance = require('../packages/memory/dist/system-b/governance.js');
const { SystemBRepository } = require('../packages/memory/dist/system-b/repository.js');

export const boundaries = {
  fixtureDirectory: 'Canonical temporary directory allocation.',
  trajectory: 'Before workspace/source construction to final independent store read and close. Includes SDK creation, fixture writes, scripted calls, SQLite/filesystem operations, reopen, and audit. Excludes temporary directory allocation, cleanup, and scoring.',
  fixtureSources: 'Fixture workspace and source file construction.',
  sdkCreate: 'First createAgent, including persistent session initialization.',
  sdkReopen: 'Second createAgent, resuming or opening the comparison context.',
  sdkDispose: 'Session and owned resources dispose.',
  branchOperations: 'Persistent branch fork/checkout.',
  sdkIngestTurn: 'Full SDK prompt for ingress, with any approvals and candidate processing.',
  sdkRecallTurn: 'Full SDK prompt for recall, including refresh, projection, and scripted main completion.',
  mainModel: 'Scripted main ModelPort.complete entry to returned output. No remote provider.',
  approvalCallback: 'Host approval callback entry to returned decision, including any injected file mutation. No human wait.',
  sourceAuthorization: 'Host grant callback entry to returned result, including source file reads and digest calculation.',
  childModel: 'Scripted child ModelPort.complete entry to returned output, including test checks and injected file changes.',
  inputValidation: 'Validate source set and scope binding inputs through validateSources; may run multiple times.',
  candidateSchema: 'Single validCandidate invocation, including invalid paths.',
  sourceBinding: 'Single bindCandidate invocation, including invalid references.',
  governText: 'Text governance call, including sanitization and rejection classification.',
  redactText: 'Single redaction call through the CommonJS export. Internal calls made by governance use local references and remain in their enclosing timings.',
  extractionRecovery: 'SystemBStore.recoverExtraction import/export boundary, including lazily opening the repository where applicable.',
  extractionStage: 'Persist a sanitized extraction plan; contains governance and a durable transaction.',
  candidateDelivery: 'Deliver one prepared candidate from receipt lookup through decision and durable write.',
  markdownPublish: 'Write/fsync canonical candidate Markdown and register its metadata.',
  repositoryTransaction: 'Repository transaction including lock acquisition, synchronization, action, and commit or rollback.',
  journalAndSqliteCommit: 'After successful transaction action returns to transaction return, including durable journal append when present and SQLite commit. Empty/read transactions also commit.',
  repositoryReconcile: 'Open-time validation, recovery, and index rebuild in the reconciliation method.',
  indexUpdate: 'Repository index update method, including SQLite savepoint.',
  sourceMutation: 'Scenario mutation of source files outside approval and worker callbacks.',
  evidenceRefresh: 'Host beforeProjection callback, including source reread, comparison, and invalidation when needed.',
  evidenceInvalidation: 'Store retirement and entry state transition, including persistence.',
  pendingReview: 'Trusted host review operation through receipt, including persistence.',
  projection: 'Store project call, including reading ranked scope entries and building a budgeted projection.',
  search: 'Independent search of original store scope including access-count updates.',
  sdkReceipt: 'SDK receipt read via selected active branch.',
  storeOpen: 'Open standalone System B binding; SQLite scopes are lazy.',
  storeClose: 'Close standalone System B binding and SQLite handles.',
  auditRead: 'Independent read of durable audit entries.',
  foreignScopeAudit: 'Independent audit of one non-target scope, including lazy scope open and reconciliation.',
  durableReceipt: 'Independent post-reopen operation receipt lookup.',
  entryRead: 'Read entry state and canonical text from original scope, including correction/archive checks.',
  cleanup: 'Dispose remaining SDK sessions and delete the temporary fixture tree.',
};

export function measureGovernance() {
  const samples = {};
  const append = (stage, start, end = performance.now()) => {
    (samples[stage] ??= []).push(end - start);
  };
  const sync = (stage, action) => {
    const start = performance.now();
    try { return action(); }
    finally { append(stage, start); }
  };
  const async = async (stage, action) => {
    const start = performance.now();
    try { return await action(); }
    finally { append(stage, start); }
  };
  // 包装构建产物可观察的导出和原型方法。同一模块内部的直接调用仍计入外层阶段。
  const reset = [];
  const wrap = (object, name, stage) => {
    const original = object[name];
    object[name] = function (...args) { return sync(stage, () => Reflect.apply(original, this, args)); };
    reset.push(() => { object[name] = original; });
  };
  for (const [method, stage] of Object.entries({
    validateSources: 'inputValidation', validCandidate: 'candidateSchema', bindCandidate: 'sourceBinding',
    governText: 'governText', redactSystemBText: 'redactText',
  })) wrap(governance, method, stage);
  for (const [method, stage] of Object.entries({
    recoverExtraction: 'extractionRecovery', stageExtraction: 'extractionStage', deliverExtraction: 'candidateDelivery', project: 'projection',
  })) wrap(SystemBStore.prototype, method, stage);
  const prototype = SystemBRepository.prototype;
  for (const [method, stage] of Object.entries({ put: 'markdownPublish', reconcile: 'repositoryReconcile', index: 'indexUpdate' })) {
    wrap(prototype, method, stage);
  }
  const transaction = prototype.transaction;
  prototype.transaction = function (action) {
    return sync('repositoryTransaction', () => {
      let bodyFinished;
      try {
        return transaction.call(this, () => {
          const value = action();
          bodyFinished = performance.now();
          return value;
        });
      } finally {
        if (bodyFinished !== undefined) append('journalAndSqliteCommit', bodyFinished);
      }
    });
  };
  reset.push(() => { prototype.transaction = transaction; });
  return { samples, sync, async, restore() { for (const restore of reset.reverse()) restore(); } };
}

export const roundMs = number => Math.round(number * 1000) / 1000;
// 分位数使用最近秩。阶段从实际触发的调用取样，嵌套计时不可相加。
const percentile = (sorted, p) => roundMs(sorted[Math.ceil(sorted.length * p) - 1]);
export function distributions(records) {
  return Object.fromEntries(Object.keys(boundaries).map(stage => {
    const values = records.flatMap(record => record.milliseconds[stage] ?? []).sort((a, b) => a - b);
    return [stage, { samples: values.length,
      mean: values.length ? roundMs(values.reduce((sum, value) => sum + value, 0) / values.length) : null,
      P50: values.length ? percentile(values, 0.5) : null,
      P95: values.length ? percentile(values, 0.95) : null,
      P99: values.length ? percentile(values, 0.99) : null }];
  }));
}
