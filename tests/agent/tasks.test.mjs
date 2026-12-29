import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TaskStore } from '../../packages/agent/dist/tasks/index.js';

const testRequirements = {
  id: 'one', goal: 'Assess local inputs', constraints: ['Do not change source files'],
  checks: [
    { id: 'program', kind: 'program', validator: 'local', instruction: 'Check results', required: true },
    { id: 'model', kind: 'model', validator: 'review', instruction: 'Review stated limitations', required: true },
    { id: 'human', kind: 'human', validator: 'confirm', instruction: 'Confirm approval', required: true },
  ],
};
const live = () => new AbortController().signal;
const evaluate = store => store.evaluate('one', {
  candidate: JSON.stringify({ constraints: [], checks: [], observation: 'Completed all checks' }), signal: live(),
});
const fromReceipt = (operation, ref) => ({ task, receipts }) => {
  assert.deepEqual(task.requirements.constraints, ['Do not change source files']);
  const receipt = receipts.find(item => item.operationId === operation);
  return receipt?.status === 'committed'
    ? { status: 'passed', observation: 'Confirmed', refs: [ref] }
    : { status: 'unknown', observation: 'No confirmed receipt', refs: [] };
};

test('versions, all verifier kinds, bounded progress, scoped recovery and five task outcomes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ah-task-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, 'tasks.sqlite');
  const validators = {
    program: { local: fromReceipt('run', 'evidence:run') },
    model: { review: fromReceipt('review', 'evidence:review') },
    human: { confirm: fromReceipt('confirm', 'evidence:confirm') },
  };
  const store = new TaskStore(database, { scope: 'scope-one', validators });
  try {
    store.create(testRequirements);
    assert.equal((await evaluate(store)).result.status, 'blocked');
    assert.equal((await evaluate(store)).action, 'settled');
    assert.equal(store.get('one').revisions, 1);
    assert.equal(store.beginOperation('one', 'run', 'run:commit').action, 'dispatch');
    assert.equal(store.beginOperation('one', 'another', 'run:commit').action, 'reconcile');
    assert.equal((await evaluate(store)).result.openItems.at(-1), 'An operation requires reconciliation');
    store.recordReceipt('one', { operationId: 'run', status: 'committed', evidenceIds: ['evidence:run'] });
    assert.equal((await evaluate(store)).result.status, 'partial');
    assert.equal(store.get('one').revisions, 2);
    store.beginOperation('one', 'review');
    store.recordReceipt('one', { operationId: 'review', status: 'committed', evidenceIds: ['evidence:review'] });
    assert.equal((await evaluate(store)).action, 'settled');
  } finally { store.close(); }

  const restored = new TaskStore(database, { scope: 'scope-one', validators });
  const isolated = new TaskStore(database, { scope: 'scope-two', validators });
  try {
    assert.equal(isolated.get('one'), undefined);
    assert.equal(restored.beginOperation('one', 'run-with-new-call-id', 'run:commit').action, 'reuse');
    assert.equal(restored.receipts('one').length, 2);
    restored.beginOperation('one', 'confirm');
    restored.recordReceipt('one', { operationId: 'confirm', status: 'committed', evidenceIds: ['evidence:confirm'] });
    const completed = await evaluate(restored);
    assert.deepEqual(completed.result.checks.map(check => check.status), ['passed', 'passed', 'passed']);
    assert.equal(completed.result.status, 'completed');
    assert.equal(restored.invalidateEvidence(['evidence:run'])[0].status, 'partial');
    assert.equal(restored.get('one').result.checks[1].status, 'passed');
    assert.equal(restored.assessments('one').some(assessment => assessment.result.status === 'completed'), true);
    assert.throws(() => restored.updateRequirements('one', 0, testRequirements), { code: 'TASK_CHANGED' });
    restored.updateRequirements('one', 1, { ...testRequirements, goal: 'New user-authorized comparison' });
    assert.deepEqual(restored.history('one').map(item => item.goal), ['Assess local inputs', 'New user-authorized comparison']);

    restored.create({ ...testRequirements, id: 'failed' });
    assert.equal(restored.fail('failed', 'Runner failed').status, 'failed');
    restored.create({ ...testRequirements, id: 'cancelled' });
    assert.equal(restored.cancel('cancelled', 'User cancelled').status, 'cancelled');
  } finally {
    isolated.close();
    restored.close();
  }
});

test('a fabricated pass lacks evidence and a late verdict cannot overwrite a cancelled task', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const validators = { program: {
    local: () => ({ status: 'passed', observation: 'Fabricated', refs: ['never-committed'] }),
    paused: async () => { entered.resolve(); return release.promise; },
  } };
  const store = new TaskStore(':memory:', { scope: 'test', validators });
  try {
    store.create({ ...testRequirements, checks: [testRequirements.checks[0]] });
    assert.equal((await evaluate(store)).result.checks[0].status, 'unknown');
    store.updateRequirements('one', 1, { ...testRequirements, checks: [{ ...testRequirements.checks[0], validator: 'paused' }] });
    const checking = evaluate(store);
    await entered.promise;
    store.cancel('one', 'No longer needed');
    release.resolve({ status: 'passed', observation: 'Late', refs: [] });
    await assert.rejects(checking, { code: 'TASK_CHANGED' });
    assert.equal(store.get('one').status, 'cancelled');
  } finally { store.close(); }
});

// 要求升级只更换验收依据，旧执行造成的副作用仍需对账。
test('a new requirement version needs new verification evidence and still reconciles older side effects', async () => {
  const seen = [];
  const store = new TaskStore(':memory:', { scope: 'test', validators: { program: {
    local: ({ receipts }) => {
      seen.push(receipts.map(receipt => receipt.operationId));
      return { status: 'passed', observation: 'Checked results', refs: [receipts.at(-1)?.operationId ?? 'prior'] };
    },
  } } });
  const original = { ...testRequirements, checks: [testRequirements.checks[0]] };
  try {
    store.create(original);
    store.beginOperation('one', 'prior');
    store.recordReceipt('one', { operationId: 'prior', status: 'committed' });
    assert.equal((await evaluate(store)).result.status, 'completed');
    store.updateRequirements('one', 1, {
      ...original, checks: [{ ...original.checks[0], instruction: 'Check different results' }],
    });
    assert.equal((await evaluate(store)).result.status, 'blocked');
    assert.deepEqual(seen, [['prior'], []]);
    store.beginOperation('one', 'v2-in-flight', 'write:protected');
    store.updateRequirements('one', 2, original);
    assert.equal(store.beginOperation('one', 'new-call-id', 'write:protected').action, 'reconcile');
    store.beginOperation('one', 'fresh');
    store.recordReceipt('one', { operationId: 'fresh', status: 'committed' });
    let result = (await evaluate(store)).result;
    assert.equal(result.status, 'partial');
    assert.match(result.openItems.join(' '), /reconciliation/u);
    store.recordReceipt('one', { operationId: 'v2-in-flight', status: 'committed' });
    result = (await evaluate(store)).result;
    assert.equal(result.status, 'completed');
    assert.deepEqual(seen.at(-1), ['fresh']);
  } finally { store.close(); }
});
