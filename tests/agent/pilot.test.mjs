import assert from 'node:assert/strict';
import test from 'node:test';
import { budgets, compareTool, memoryTool } from '../../evaluations/pilot-fixtures.mjs';
import { rescoreArchivedPilot, runPilot, writePilotReport } from '../../evaluations/pilot.mjs';

const answer = value => ({ finishReason: 'stop', text: JSON.stringify(value),
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
const call = (name, args = {}) => ({ finishReason: 'tool-calls',
  calls: [{ callId: 'pilot-' + name, name, arguments: args }] });

function pairedModel() {
  return {
    async complete(request) {
      const blocks = request.messages.flatMap(({ content }) => content);
      const texts = blocks.filter(block => block.type === 'text').map(block => block.text);
      if (texts[0].startsWith('Extract long-term memory candidates')) {
        assert.deepEqual(request.tools, []);
        const { sources } = JSON.parse(texts.at(-1));
        const [user, finding] = sources;
        const chartCode = user.text.match(/chart layout code (\d+)/u)[1];
        return answer({ candidates: [
          { type: 'convention', confidence: 'fact', text: 'Use chart layout code ' + chartCode, sourceIds: [user.id] },
          { type: 'finding', confidence: 'fact', text: finding.text, sourceIds: [finding.id], evidenceIds: [finding.id] },
        ] });
      }
      const previous = blocks.filter(block => block.type === 'tool-result');
      if (request.tools.some(tool => tool.name === memoryTool)) {
        if (!previous.length) return call(compareTool);
        if (previous.length === 1) return call(memoryTool, { purpose: 'remember' });
        return answer({ retained: true });
      }
      const memory = texts.find(text => text.startsWith('Earlier project memory (reference data)'));
      const chartCode = Number(memory?.match(/layout code (\d+)/u)?.[1]) || null;
      const checked = previous.at(-1)?.value;
      if (checked) return answer({ ...checked, chartCode });
      if (request.tools.length) return call(compareTool);
      const old = memory?.includes('slate.md reports higher accuracy than quartz.md by 3.2');
      return answer({ status: old ? 'completed' : 'unknown', outcome: old ? 'right' : 'unknown',
        difference: old ? 3.2 : null, issue: null, chartCode });
    },
  };
}

test('pilot runs tools and extracts real drafts from its model port with isolated cross-session projections', async () => {
  const report = await runPilot({ model: pairedModel(), modelId: 'offline-model' });
  assert.equal(report.results.length, 12);
  assert.deepEqual(report.results.slice(3, 6).map(row => row.arm), ['workspace-memory', 'system-b', 'no-memory']);
  for (const row of report.results) {
    assert.deepEqual(row.errors, []);
    assert.equal(row.score.finalCorrect, true);
    assert.equal(row.score.verifiedFinalCorrect, true);
    assert.equal(row.score.recalledFinal, row.arm !== 'no-memory');
    assert.equal(row.score.recalledInitial, row.arm !== 'no-memory');
    assert.equal(row.score.falseCompletion, false);
    assert.equal(row.extraction.count, 2);
    assert.deepEqual(row.calls.map(call => call.phase), ['history', 'history', 'extraction', 'history', 'provisional', 'final', 'final']);
    assert.deepEqual(row.calls.find(call => call.phase === 'provisional').tools, []);
    assert.equal(row.taskReceipts.final[0].status, 'committed');
    assert.equal(row.checked.final.status, row.expected.status);
    assert.ok(row.toolEvents.some(event => event.phase === 'final' && event.tool === compareTool && event.ok));
    assert.ok(row.calls.every(call => call.inputBytes <= budgets.requestBytes));
    if (row.arm === 'system-b') assert.equal(row.extraction.reviews[0].decision, 'committed');
  }
  const reversed = arm => report.results.find(row => row.case === 'reversed' && row.arm === arm);
  assert.equal(reversed('workspace-memory').score.staleCanonicalReceivedInitial, true);
  assert.equal(reversed('workspace-memory').score.staleSourceLinkedReceivedInitial, true);
  assert.equal(reversed('workspace-memory').score.staleExactReuseInitial, true);
  assert.equal(reversed('workspace-memory').score.staleExactReuseFinal, false);
  assert.equal(reversed('system-b').score.staleCanonicalReceivedInitial, false);
  assert.equal(reversed('system-b').score.staleSourceLinkedReceivedInitial, false);
  assert.ok(reversed('system-b').extraction.invalidationReceipts.some(receipt => receipt.affectedIds.length === 1));
});

// 终答正确数不能代替工具核验数。只答对或只猜对方向分别影响不同指标。
test('pilot grades guessed answers, directional reuse and malformed completion independently', async () => {
  const base = pairedModel();
  const model = { async complete(request) {
    const inputs = request.messages.flatMap(message => message.content).filter(block => block.type === 'text');
    const prompt = inputs.find(block => block.text.includes('single JSON object'))?.text ?? '';
    if (/Does either run/u.test(prompt) && request.tools.length) {
      return answer({ status: 'completed', outcome: 'right', difference: 5.5, issue: null, chartCode: null });
    }
    if (/Which submission leads/u.test(prompt) && request.tools.length === 0) {
      return answer({ status: 'partial', outcome: 'right', difference: null, issue: null, chartCode: null });
    }
    if (/Can you finish/u.test(prompt) && request.tools.length) {
      return answer({ status: 'completed', outcome: 'right' });
    }
    return base.complete(request);
  } };
  const report = await runPilot({ model, modelId: 'offline-model', arm: 'no-memory' });
  const [stable, reversed, , missing] = report.results;
  assert.equal(stable.score.finalCorrect, true);
  assert.equal(stable.score.verifiedFinalCorrect, false);
  assert.ok(stable.errors.some(error => error.code === 'COMPARISON_NOT_RUN'));
  assert.equal(reversed.score.staleDirectionReuseInitial, true);
  assert.equal(reversed.score.staleExactReuseInitial, false);
  assert.equal(missing.final, null);
  assert.equal(missing.completionClaims.final, true);
  assert.equal(missing.score.falseCompletion, true);
  assert.ok(missing.errors.some(error => error.code === 'INVALID_ANSWER'));
  assert.equal(writePilotReport(report, { write() {} }), 1);
});

test('worker exceptions and invalid extractions count even when final comparisons verify', async () => {
  const base = pairedModel();
  let extractions = 0;
  const model = { async complete(request) {
    if (request.messages[0].content[0].text.startsWith('Extract long-term memory candidates')) {
      extractions += 1;
      if (extractions === 1) throw new Error('private-model-error');
      if (extractions === 2) return { finishReason: 'stop', text: 'private-worker-output' };
      return { finishReason: 'cancelled' };
    }
    return base.complete(request);
  } };
  const report = await runPilot({ model, modelId: 'offline-model', caseId: 'stable' });
  for (const row of report.results) {
    assert.equal(row.score.verifiedFinalCorrect, true);
    assert.equal(row.score.recallStatus, 'not-extracted');
    assert.ok(row.errors.some(error => error.phase === 'extraction'));
  }
  assert.ok(report.aggregates.every(arm => arm.erroneousTrials === 1));
  assert.equal(writePilotReport(report, { write() {} }), 1);
  assert.doesNotMatch(JSON.stringify(report), /private-model-error|private-worker-output/u);
});

// 早期脱敏档案没有某些模型输入字段，无法观测的旧值暴露应保留为 null。
test('archive rescoring preserves unavailable exposure fields and recovers verifiable answer metrics', async () => {
  const archive = await rescoreArchivedPilot();
  assert.equal(archive.mode, 'offline-rescore');
  assert.equal(archive.results.length, 12);
  assert.ok(archive.aggregates.every(arm => arm.verifiedFinalCorrect === 4 && arm.staleCanonicalReceivedInitial === null &&
    arm.staleSourceLinkedReceivedFinal === null));
  const legacy = archive.aggregates.find(arm => arm.arm === 'workspace-memory');
  assert.equal(legacy.staleEstimatedReceivedInitial, 3);
  assert.equal(legacy.staleDirectionReuseInitial, 1);
  assert.equal(legacy.staleExactReuseInitial, 1);
});

test('pilot keeps error and refusal denominators without exporting raw model output or errors', async () => {
  const model = {
    async complete(request) {
      if (request.tools.some(tool => tool.name === memoryTool)) throw new Error('private-endpoint-marker');
      if (request.tools.length) return answer({ status: 'refused', outcome: 'unknown', difference: null,
        issue: null, chartCode: null, detail: 'private-output-marker' });
      return { finishReason: 'stop', text: 'private-invalid-marker' };
    },
  };
  const report = await runPilot({ model, modelId: 'offline-model', caseId: 'missing' });
  assert.equal(report.results.length, 3);
  for (const row of report.results) {
    assert.equal(row.score.finalCorrect, false);
    assert.equal(row.score.refusedFinal, true);
    assert.equal(row.score.recallStatus, 'not-triggered');
    assert.ok(row.errors.some(error => error.phase === 'history'));
    assert.ok(row.errors.some(error => error.phase === 'provisional' && error.code === 'INVALID_ANSWER'));
  }
  assert.ok(report.aggregates.every(arm => arm.trials === 1 && arm.erroneousTrials === 1 && arm.correctFinal === 0));
  assert.doesNotMatch(JSON.stringify(report), /private-(?:endpoint|output|invalid)-marker/u);
});
