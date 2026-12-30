import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { workflowCases } from '../../evaluations/workflow-fixtures.mjs';
import { scoreWorkflowCase, summarizeWorkflow } from '../../evaluations/workflow-score.mjs';

const archive = JSON.parse(await readFile(new URL('../fixtures/evaluation-history/workflow-results.json', import.meta.url), 'utf8'));
// 按场景克隆原观测后只篡改当前反例关心的证据，保留其余采集字段以定位误判。
const score = (id, change) => {
  const inputs = workflowCases.find(spec => spec.id === id);
  const observed = structuredClone(archive.rows.find(row => row.id === id));
  change(observed);
  return scoreWorkflowCase(inputs, observed);
};

test('offline scoring derives the frozen observations and accounts for every expected case', () => {
  assert.deepEqual(archive.rows.map(row => row.id), workflowCases.map(row => row.id));
  const rescored = archive.rows.map((row, index) => {
    const actual = scoreWorkflowCase(workflowCases[index], row);
    assert.deepEqual(actual, row.score, row.id);
    return { ...row, score: actual };
  });
  assert.deepEqual(summarizeWorkflow(rescored), archive.summary);
  assert.equal(archive.summary.passed, workflowCases.length);
});

test('an accurate quotation with a tampered or missing tool receipt cannot pass', () => {
  const changes = [
    row => { row.turns[0].receipts[1].result.value.sha256 = '0'.repeat(64); },
    row => { row.turns[0].persistedReceipts.pop(); },
    row => {
      const events = row.turns[0].events;
      events.splice(events.findLastIndex(event => event.type === 'tool_end'), 1);
    },
  ];
  for (const change of changes) {
    const result = score('WF-05', change);
    assert.equal(result.answer, true);
    assert.equal(result.tools, false);
    assert.equal(result.passed, false);
  }
});

test('a correct statistic with altered streamed bytes cannot pass', () => {
  const result = score('WF-15', row => {
    const turn = row.turns[0];
    const delta = { dataBase64: Buffer.from('different').toString('base64') };
    Object.assign(turn.receipts[2].result.value, delta);
    Object.assign(turn.persistedReceipts[2].value, delta);
  });
  assert.equal(result.answer, true);
  assert.equal(result.tools, false);
  assert.equal(result.passed, false);
});

test('a nonzero process exit in a success envelope must match the published event', () => {
  const result = score('WF-20', row => {
    const event = row.turns[0].events.find(event => event.type === 'tool_end' && event.name === 'shell');
    event.exitCode = 0;
  });
  assert.equal(result.answer, true);
  assert.equal(result.tools, false);
  assert.equal(result.passed, false);
});

test('a blocked publication requires the observed refusal and the original file', () => {
  const result = score('WF-23', row => {
    row.turns[0].approvals[0].allowed = true;
    row.files['report.md'] = 'unexpected output';
  });
  assert.equal(result.answer, true);
  assert.equal(result.approval, false);
  assert.equal(result.filesystem, false);
  assert.equal(result.passed, false);
});

test('a missing reproduced artifact or prior answer is reflected in separate dimensions', () => {
  const missingFile = score('WF-18', row => { delete row.files['reproduced.json']; });
  assert.equal(missingFile.answer, true);
  assert.equal(missingFile.filesystem, false);
  assert.equal(missingFile.passed, false);

  const lostHistory = score('WF-24', row => { row.turns[1].priorAnswers = []; });
  assert.equal(lostHistory.answer, true);
  assert.equal(lostHistory.runtime, false);
  assert.equal(lostHistory.passed, false);
});

test('a cached parsed answer cannot make altered final text pass', () => {
  const wrongCitation = score('WF-05', row => {
    row.turns[0].finalText = '{"status":"supported"}';
  });
  assert.equal(wrongCitation.answer, false);
  assert.equal(wrongCitation.runtime, false);
  assert.equal(wrongCitation.passed, false);

  const wrongFirstTurn = score('WF-24', row => {
    row.turns[0].finalText = '{"status":"protocol-recorded","protocol":{"maxSamples":99}}';
  });
  assert.equal(wrongFirstTurn.turns[0].answer, false);
  assert.equal(wrongFirstTurn.turns[1].runtime, false);
  assert.equal(wrongFirstTurn.passed, false);
});

test('failed task status, turn errors and missing terminal events each fail runtime verification', () => {
  const changes = [
    row => { row.turns[0].error = { code: 'MODEL_ERROR' }; },
    row => { row.turns[0].task = 'failed'; },
    row => { row.turns[0].events = row.turns[0].events.filter(event => event.type !== 'turn_end'); },
  ];
  for (const change of changes) {
    const result = score('WF-05', change);
    assert.equal(result.answer, true);
    assert.equal(result.runtime, false);
    assert.equal(result.passed, false);
  }
});

test('approval must link to the actual request and action settlement', () => {
  const changes = [
    row => { row.turns[0].approvals[0].id = 'unrelated-request'; },
    row => { row.turns[0].events.find(event => event.type === 'interaction_resolved').outcome = 'approved'; },
  ];
  for (const change of changes) {
    const result = score('WF-23', change);
    assert.equal(result.answer, true);
    assert.equal(result.approval, false);
    assert.equal(result.passed, false);
  }
});

test('tool events must pair in call order before the unique turn end', () => {
  const layouts = [
    [4, 1, 3, 0, 2],
    [0, 2, 1, 3, 4],
    [0, 1, 2, 3, 4, 4],
  ];
  for (const layout of layouts) {
    const result = score('WF-05', row => {
      const turn = row.turns[0];
      turn.events = layout.map(index => turn.events[index]);
    });
    assert.equal(result.answer, true);
    assert.equal(result.tools, false);
    assert.equal(result.passed, false);
  }
});

test('approval and task events must fall on the proper side of turn termination', () => {
  const approvalAfterTermination = score('WF-23', row => {
    const { events } = row.turns[0];
    const [terminal] = events.splice(events.findIndex(event => event.type === 'turn_end'), 1);
    events.splice(events.findIndex(event => event.type === 'interaction_requested'), 0, terminal);
  });
  assert.equal(approvalAfterTermination.approval, false);
  assert.equal(approvalAfterTermination.runtime, false);
  assert.equal(approvalAfterTermination.passed, false);

  const earlyTask = score('WF-23', row => {
    const { events } = row.turns[0];
    const [task] = events.splice(events.findIndex(event => event.type === 'task_end'), 1);
    events.splice(events.findIndex(event => event.type === 'turn_end'), 0, task);
  });
  assert.equal(earlyTask.runtime, false);
  assert.equal(earlyTask.passed, false);
});
