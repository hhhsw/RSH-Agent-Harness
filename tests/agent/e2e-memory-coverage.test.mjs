import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { formal5OfflineTransport } from '../../evaluations/e2e/formal5-offline.mjs';
import { openMemory } from '../../evaluations/e2e/memory.mjs';
import { createBudget, limits } from '../../evaluations/e2e/provider.mjs';
import { effectiveResearchOptions, lockedResearchOptions } from '../../evaluations/e2e/research-options.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

const base = 'ledger.txt';
const stable = 'method.txt';
const addition = 'observations.txt';
const hidden = 'inventory.txt';
const warning = /^(?:Version changed\.|Outside the recorded prior evidence coverage\.|Prior evidence remains available).*$/gmu;
const oldBody = 'Original confidential measurement 19722';
const newBody = 'Replacement measurement 11727';
const methodText = 'Stable method only';
const newSource = 'Evidence to assess';
const phaseNames = ['Initial result', 'Later result'];

function messageCoverage(messages) {
  return messages.filter(message => message.role === 'user').flatMap(({ content }) => [...content.matchAll(warning)].map(match => match[0]));
}

function extractMenu(messages) {
  try { return JSON.parse(messages.at(-1).content).options; } catch { return undefined; }
}

const extractionReply = options => JSON.stringify({ candidates: options.map(({ id: option }) => ({ option })) });
const read = path => ({ name: 'read_file', arguments: { path } });

async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rsh-memory-coverage-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function fixturePhase(phase, files, requiredSources) {
  const goal = phaseNames[phase];
  return { files, prompt: goal, restart: phase === 1, contract: {
    version: 3, id: 'coverage-fixture', goal, requiredSources, report: { kind: 'coverage-fixture', fields: {} }, constraints: [],
    permissions: { tools: ['list_files', 'read_file', 'write_file', 'run_js'], inputs: 'read-only' },
    budget: { maxRounds: limits.requests, maxToolCalls: limits.tools },
  } };
}

test('coverage stays a single opt-in option under protocol 5', () => {
  assert.equal(effectiveResearchOptions(5).memoryEvidence, undefined);
  assert.equal(effectiveResearchOptions(5, { memoryEvidence: 'coverage' }).memoryEvidence, 'coverage');
  assert.throws(() => effectiveResearchOptions(4, { memoryEvidence: 'coverage' }), /INVALID_RESEARCH_OPTIONS/u);
  assert.throws(() => lockedResearchOptions({ version: 5 }, { memoryEvidence: 'coverage', memoryValue: 'direct' }, []),
    /COUPLED_RESEARCH_OPTIONS/u);
  assert.throws(() => lockedResearchOptions({ version: 5 }, { memoryEvidence: 'coverage' }, [{ ablation: 'no-ranking' }]),
    /COUPLED_RESEARCH_OPTIONS/u);
});

test('worker refreshes coverage across restart and clears the exact reminders after committed reads', async t => {
  const task = { id: 'coverage-fixture', phases: [
    fixturePhase(0, { [base]: oldBody, [stable]: methodText }, [base, stable]),
    fixturePhase(1, { [base]: newBody, [addition]: newSource, [hidden]: 'Material present outside the task' }, [base, stable, addition]),
  ] };
  const records = new Map();
  for (const mode of ['precise', 'coverage']) {
    const root = await directory(t);
    const job = { id: 'coverage-run-' + mode, task: task.id, arm: 'D', model: 'deepseek-flash', repeat: 1 };
    const rounds = [0, 0];
    let active = 0;
    const transport = formal5OfflineTransport(({ phase, messages }) => {
      const menu = extractMenu(messages);
      if (menu) {
        assert.equal(phase, 0);
        assert.deepEqual(menu.map(option => option.sources[0]).sort(), ['file:' + base, 'file:' + stable].sort());
        assert.doesNotMatch(JSON.stringify(messages), /Original confidential measurement|Memory descriptor/u);
        return extractionReply(menu);
      }
      const round = rounds[phase]++;
      const { contract } = task.phases[phase];
      if (phase === 0 && round === 0) return contract.requiredSources.map(read);
      if (phase === 1 && round === 0) return [read('missing.txt')];
      if (phase === 1 && round === 1) return [read(base)];
      if (phase === 1 && round === 2) return [read(addition)];
      if (phase === 1 && round === 3) return [read(stable)];
      if (round === (phase === 0 ? 1 : 4)) return [{ name: 'write_file', arguments: { path: 'report-' + phase + '.json',
        content: JSON.stringify({ kind: contract.report.kind, sources: contract.requiredSources }) } }];
      return phase === 0 ? 'Report delivered.\nMEMORY: Memory descriptor.' : 'Report delivered.';
    });
    await runTrial({ job, directory: root, task, protocol: 5, researchOptions: { memoryEvidence: mode },
      rates: { input: 0, output: 0, context: 65_536 }, budget: createBudget({ cap: 0, append: async () => {} }),
      grade: () => ({ passed: true, checks: [], metrics: {} }),
      transport: request => {
        const goals = request.messages.filter(message => message.role === 'user').map(({ content }) => content);
        if (goals.some(content => content.includes(phaseNames[1]))) active = 1;
        return transport(request, { job, phase: active });
      },
    });
    const trace = await readRows(join(root, 'trace.jsonl'));
    const endings = trace.filter(row => row.type === 'phase_end');
    assert.deepEqual(endings.map(({ result }) => [result.status, result.error]), [['completed', undefined], ['completed', undefined]]);
    assert.deepEqual(endings.map(({ result }) => result.memory.find(row => row.name === 'memory.retain')?.extractionCalls), [1, undefined]);
    const starts = trace.filter(row => row.type === 'phase_start');
    assert.notEqual(starts[0].pid, starts[1].pid);
    records.set(mode, trace);
  }
  const coverage = records.get('coverage');
  const requests = trace => trace.filter(row => row.type === 'model_request' && row.phase === 1 && row.purpose !== 'memory-extraction');
  const candidate = requests(coverage);
  const control = requests(records.get('precise'));
  assert.equal(candidate.length, 6);
  assert.deepEqual(candidate.map(({ tools }) => tools), control.map(({ tools }) => tools));
  assert.deepEqual(candidate.map(({ messages }) => messages[0]), control.map(({ messages }) => messages[0]));
  assert.deepEqual(control.map(({ messages }) => messageCoverage(messages)), Array.from({ length: 6 }, () => []));
  const version = 'Version changed. Recheck before reusing values from ["' + base + '"].';
  const outside = 'Outside the recorded prior evidence coverage. Check relevance first for ["' + addition + '"].';
  const unchanged = 'Prior evidence remains available for rechecking in ["' + stable + '"].';
  assert.deepEqual(candidate.map(({ messages }) => messageCoverage(messages)), [
    [version, outside, unchanged], [version, outside, unchanged], [outside, unchanged], [], [], [],
  ]);
  assert.doesNotMatch(messageCoverage(candidate[0].messages).join('\n'), /inventory\.txt|Original confidential|Replacement measurement|Evidence to assess/u);
  assert.ok(candidate[0].context.attribution.bytes.memory > control[0].context.attribution.bytes.memory);
  assert.equal(candidate[3].context.attribution.bytes.memory, control[3].context.attribution.bytes.memory);
  const contextEvents = coverage.filter(row => row.type === 'memory_context');
  assert.equal(contextEvents.length, 2);
  assert.ok(contextEvents.every(row => /^[a-f0-9]{64}$/u.test(row.promptDigest) && row.prompt === undefined));
});

test('same-worker requests preserve ordinary history and drop earlier coverage after removal and replacement', async t => {
  const replacement = 'Third measurement, current bytes';
  const first = fixturePhase(0, { [base]: oldBody, [stable]: methodText }, [base, stable]);
  const second = { ...fixturePhase(1, { [addition]: newSource }, [base, stable, addition]), restart: false };
  const thirdGoal = 'Review after evidence removal';
  const third = { ...fixturePhase(1, { [base]: replacement }, [base]), restart: false, remove: [stable, addition],
    prompt: thirdGoal, contract: { ...second.contract, requiredSources: [base], goal: thirdGoal } };
  const task = { id: 'coverage-fixture', phases: [first, second, third] };
  const traces = new Map();
  for (const mode of ['precise', 'coverage']) {
    const root = await directory(t);
    const job = { id: 'coverage-continuous-' + mode, task: task.id, arm: 'D', model: 'deepseek-flash', repeat: 1 };
    const rounds = [0, 0, 0];
    let active = 0;
    const transport = formal5OfflineTransport(({ phase, messages }) => {
      const menu = extractMenu(messages);
      if (menu) {
        assert.equal(phase, 0);
        return extractionReply(menu);
      }
      const { contract } = task.phases[phase];
      const round = rounds[phase]++;
      if (round === 0) return phase === 2 ? [read(base), read(addition)] : contract.requiredSources.map(read);
      if (round === 1) return [{ name: 'write_file', arguments: { path: 'continuous-' + phase + '.json',
        content: JSON.stringify({ kind: contract.report.kind, sources: contract.requiredSources }) } }];
      return phase === 0 ? 'Report delivered.\nMEMORY: Recheck the sources.' : 'Report delivered.';
    });
    await runTrial({ job, directory: root, task, protocol: 5, researchOptions: { memoryEvidence: mode },
      rates: { input: 0, output: 0, context: 65_536 }, budget: createBudget({ cap: 0, append: async () => {} }),
      grade: () => ({ passed: true, checks: [], metrics: {} }),
      transport: request => {
        for (const [phase, spec] of task.phases.entries()) {
          if (phase > active && request.messages.some(message => message.role === 'user' && message.content.includes(spec.contract.goal))) active = phase;
        }
        return transport(request, { job, phase: active });
      },
    });
    const trace = await readRows(join(root, 'trace.jsonl'));
    const starts = trace.filter(row => row.type === 'phase_start');
    assert.equal(starts.length, 3);
    assert.equal(new Set(starts.map(row => row.pid)).size, 1);
    assert.ok(starts.every(row => !row.restart));
    assert.ok(starts[1].readOnly.includes(addition) && !starts[2].readOnly.includes(addition));
    assert.ok(starts[1].readOnly.includes(stable) && !starts[2].readOnly.includes(stable));
    assert.notEqual(starts[1].files[base], starts[2].files[base]);
    const endings = trace.filter(row => row.type === 'phase_end').map(row => row.result);
    assert.ok(endings.every(result => result.status === 'completed'));
    assert.ok(endings.every(result => typeof result.sessionId === 'string' && result.sessionId));
    assert.equal(new Set(endings.map(result => result.sessionId)).size, 1);
    assert.ok(endings[2].events.some(event => event.name === 'read_file' && event.args.path === addition && event.ok === false));
    traces.set(mode, trace);
  }
  const requests = trace => trace.filter(row => row.type === 'model_request' && row.purpose !== 'memory-extraction');
  const control = requests(traces.get('precise'));
  const candidate = requests(traces.get('coverage'));
  const contexts = new Map(traces.get('coverage').filter(row => row.type === 'memory_context').map(row => [row.promptDigest, row]));
  const referencesBySource = trace => new Map(trace
    .filter(row => row.type === 'memory_recall').flatMap(row => row.records)
    .flatMap(record => record.entries ?? []).map(entry => [entry.sources[0].id, entry.id]));
  const controlReferences = referencesBySource(traces.get('precise'));
  const candidateReferences = referencesBySource(traces.get('coverage'));
  assert.deepEqual([...candidateReferences.keys()].sort(), ['file:' + base, 'file:' + stable].sort());
  assert.deepEqual([...candidateReferences.keys()].sort(), [...controlReferences.keys()].sort());
  assert.equal(candidate.length, 9);
  assert.equal(candidate.length, control.length);
  for (const [index, { messages, phase, tools, context }] of candidate.entries()) {
    let additions = 0;
    let memoryBytes = 0;
    const ordinary = messages.map(message => {
      const lines = messageCoverage([message]);
      if (message.role !== 'user') return message;
      let { content } = message;
      if (lines.length) {
        assert.equal(phase, 1);
        const digest = createHash('sha256').update(content).digest('hex');
        const record = contexts.get(digest);
        assert.equal(record?.phase, phase);
        const span = record.contextParts.find(({ start, end }) => content.slice(start, end) === lines.join('\n'));
        assert.equal(span?.category, 'memory');
        assert.equal(content.slice(span.start - 2, span.start), '\n\n');
        additions++;
        memoryBytes += Buffer.byteLength(JSON.stringify(lines.join('\n'))) - 2;
        content = content.slice(0, span.start - 2) + content.slice(span.end);
      }
      // Ordinary history compares byte for byte. Only existing memory reference IDs vary with the trial store.
      for (const [source, id] of candidateReferences) content = content.replaceAll(id + '@', controlReferences.get(source) + '@');
      return { ...message, content };
    });
    assert.equal(additions, index === 3 ? 1 : 0);
    assert.equal(phase, control[index].phase);
    assert.deepEqual(tools, control[index].tools);
    assert.deepEqual(ordinary, control[index].messages);
    for (const category of ['systemPrompt', 'history', 'evidence', 'toolReceipts']) {
      assert.equal(context.attribution.bytes[category], control[index].context.attribution.bytes[category]);
    }
    // The existing attribution charges escaped paragraph separators to the containing task envelope.
    assert.equal(context.attribution.bytes.task, control[index].context.attribution.bytes.task + 4 * additions);
    assert.equal(context.attribution.bytes.memory, control[index].context.attribution.bytes.memory + memoryBytes);
  }
  const finalPhase = candidate.filter(row => row.phase === 2);
  for (const { messages } of finalPhase) {
    assert.ok(messages.some(({ role, content }) => role === 'user' && content.includes(second.contract.goal) && content.includes(addition)));
    assert.ok(!messages.some(({ role, content }) => role === 'user' && content.includes('Project memory leads for phase 2.')));
    for (const original of [oldBody, methodText, newSource]) {
      assert.ok(messages.some(({ role, content }) => role === 'tool' && JSON.parse(content).value === original));
    }
  }
  assert.ok(finalPhase[1].messages.some(({ role, content }) => role === 'tool' && JSON.parse(content).value === replacement));
});

test('coverage checks original, explicitly displayed sources, revalidates grants, and ignores an uncommitted read', async t => {
  const root = await directory(t);
  const options = { arm: 'D', governed: true, directory: root, memoryEvidence: 'coverage',
    complete: async messages => ({ content: extractionReply(extractMenu(messages)) }) };
  const origin = createLab({ files: { [base]: oldBody }, receiptVersion: 2 });
  const retainedRead = await origin.callWithEvent('read_file', { path: base });
  const readEvidence = (lab, committed) => () => ({ events: lab.events, context: {
    committed, phaseId: lab.phaseId, snapshots: lab.snapshot(),
  } });
  const initialCommitted = new Set([retainedRead.event.receipt.id]);
  const initialEvidence = readEvidence(origin, initialCommitted);
  const initial = await openMemory(options);
  try {
    await initial.recall({ files: origin.files, phase: 0, study: 'scope-fixture', readOnly: [base], originalInputs: [base], canRead: true,
      requiredSources: [base], prompt: JSON.stringify([base]), readEvidence: initialEvidence });
    const opportunity = initial.opportunity({ phase: 0, files: origin.files, hasNextPhase: true, canRead: true });
    const retained = await initial.retain({ phase: 0, files: origin.files, answer: 'MEMORY: Check the original record.',
      opportunity, verified: true, readContext: initialEvidence().context, events: origin.events });
    assert.equal(retained.events.at(-1).receipts[0].decision, 'committed');
    assert.equal(initial.coverage(''), '');
  } finally { await initial.close(); }

  const current = createLab({ files: { [base]: oldBody, [addition]: newSource, [hidden]: 'Unpublished purpose' }, receiptVersion: 2 });
  const alreadyRead = await current.callWithEvent('read_file', { path: addition });
  const committed = new Set(initialCommitted);
  let readGranted = true;
  const readOnly = [base, addition, hidden];
  const sources = { files: current.files, phase: 1, study: 'scope-fixture', readOnly, originalInputs: [base, addition, hidden], canRead: true,
    canReadNow: () => readGranted, requiredSources: [base, addition, hidden],
    prompt: JSON.stringify([base, addition, 'locally-generated.txt']), readEvidence: readEvidence(current, committed) };
  const reopened = await openMemory(options);
  try {
    await reopened.recall({ ...sources, requiredSources: [base] });
    assert.equal(reopened.coverage(''), '');
    await reopened.recall(sources);
    assert.match(reopened.coverage(''), /observations\.txt/u);
    assert.doesNotMatch(reopened.coverage(''), /inventory\.txt|locally-generated|Unpublished purpose/u);
    readGranted = false;
    assert.equal(reopened.coverage(''), '');
    readGranted = true;
    readOnly.splice(readOnly.indexOf(base), 1);
    assert.equal(reopened.coverage(''), '');
    readOnly.unshift(base);
    assert.match(reopened.coverage(''), /observations\.txt/u);
    committed.add(alreadyRead.event.receipt.id);
    assert.equal(reopened.coverage(''), '');
    committed.clear();
    await reopened.recall({ ...sources, originalInputs: undefined });
    assert.equal(reopened.coverage(''), '');
    await reopened.recall({ ...sources, originalInputs: [base, hidden] });
    assert.equal(reopened.coverage(''), '');
    await reopened.recall({ ...sources, study: 'unrelated-study' });
    assert.equal(reopened.coverage(''), '');
    delete current.files[base];
    await reopened.recall(sources);
    assert.equal(reopened.coverage(''), '');
  } finally { await reopened.close(); }
});
