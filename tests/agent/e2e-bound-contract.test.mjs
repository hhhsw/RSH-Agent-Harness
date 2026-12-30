import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectResearchTask, renderResearchTaskContract, ResearchTaskControl } from '../../packages/agent/dist/index.js';
import { inspectDeliveryContract } from '../../evaluations/e2e/delivery-contract.mjs';
import { publicTrial, readRows, runTrial } from '../../evaluations/e2e/driver.mjs';
import { createGrader } from '../../evaluations/e2e/grader.mjs';
import { clean } from '../../evaluations/e2e/grader-reference.mjs';
import { createBudget } from '../../evaluations/e2e/provider.mjs';
import { loadTasks } from '../../evaluations/e2e/tasks.mjs';
import { createLab } from '../../evaluations/e2e/tools.mjs';

const [legacy, tasks] = await Promise.all([loadTasks({ protocol: 4 }), loadTasks({ protocol: 5 })]);
const task = tasks.find(task => task.id === 'T04');
const [spec] = task.phases;
const findings = clean(spec.files);
const hash = data => createHash('sha256').update(data).digest('hex');
const write = (path, content) => ['write_file', { path, content: typeof content === 'string' ? content : JSON.stringify(content) }];
const run = (path = 'chosen.mjs', argv = ['--label', 'a']) => ['run_js', { path, arguments: argv }];
const report = (extra = {}) => ({ kind: 'clean', sources: spec.contract.requiredSources,
  findings, program: { path: 'chosen.mjs', arguments: ['--label', 'a'] }, ...extra });
const receipts = lab => lab.events.flatMap(event => event.receipt ? [event.receipt] : []);
const codes = result => result.issues.map(issue => issue.diagnostic?.code);
const inspect = (lab, additional = {}) => inspectResearchTask({ contract: spec.contract, phaseId: lab.phaseId,
  startedFiles: lab.startedVersions, files: lab.snapshot(), receipts: receipts(lab), ...additional });

async function start(stdout = JSON.stringify(findings), input = spec.files) {
  const lab = createLab({ files: input, receiptVersion: 2 }, async () => ({ ok: true, value: { stdout, stderr: '' } }));
  for (const path of Object.keys(input)) await lab.call('read_file', { path });
  if (input === spec.files) await lab.call(...write('chosen.mjs', 'send correct output'));
  return lab;
}

function scoreFromJournal(lab, events = lab.events) {
  return inspectDeliveryContract({ contract: spec.contract, phaseId: lab.phaseId, events, startedFiles: spec.files,
    files: lab.files, inputs: spec.files, artifactVersions: lab.snapshot().map(({ path, revision, sha256 }) => ({ path, revision, sha256 })) });
}

test('protocol 5 publishes separate stdout and report schemas and aligns T13 and T14 with their evidence checks', () => {
  const compiled = renderResearchTaskContract(spec.contract);
  assert.match(compiled, /stdoutSchema/u);
  assert.match(compiled, /辅助脚本/u);
  assert.match(compiled, /"program":\{"type":"object"/u);
  assert.match(renderResearchTaskContract(spec.contract, { unified: false }), /报告字段 .*stdoutSchema /su);
  assert.deepEqual(spec.contract.program.stdout, spec.contract.report.fields.findings);
  const t13 = tasks.find(task => task.id === 'T13');
  for (const index of [3, 6]) {
    assert.equal(t13.phases[index].contract.priorReport, 'read-and-cite');
    assert.match(t13.phases[index].contract.goal, /读取至少一份/u);
  }
  assert.deepEqual(t13.phases[0].contract.report.fields.failurePolicy.enum, ['retry']);
  assert.deepEqual(tasks.find(task => task.id === 'T14').phases[2].contract.requiredSources,
    ['initial.json', 'replication.json', 'editor-note.txt']);
  assert.equal(hash(JSON.stringify(legacy)), '957e8d1c899955b9c76b3e267037ac3bace4fc53fc61c3203143d95c9b731377');
});

test('a named run binds exact parameters, receipt, script and all inputs despite an identical auxiliary output', async () => {
  const lab = await start();
  await lab.call(...write('aux.mjs', 'produces same output'));
  await lab.call(...run('aux.mjs'));
  await lab.call(...write('report.json', report()));
  assert.ok(codes(inspect(lab)).includes('RUN_REQUIRED'));
  await lab.call(...run('chosen.mjs', ['a', '--label']));
  await lab.call(...write('report.json', report()));
  assert.match(inspect(lab).issues[0].diagnostic.observed, /different arguments/u);
  await lab.call(...run());
  assert.ok(codes(inspect(lab)).includes('REPORT_PRECEDES_RUN'));
  await lab.call(...write('report.json', report()));
  const accepted = inspect(lab);
  assert.deepEqual(accepted.issues, []);
  assert.deepEqual(accepted.binding.arguments, ['--label', 'a']);
  assert.equal(accepted.binding.runReceiptId, lab.events.at(-2).receipt.id);
  assert.equal(accepted.binding.reportReceiptId, lab.events.at(-1).receipt.id);
  assert.equal(accepted.binding.script.sha256, hash(lab.files['chosen.mjs']));
  assert.equal(accepted.binding.workspaceSha256, hash(JSON.stringify(accepted.binding.workspace)));
  assert.ok(accepted.binding.workspace.some(file => file.path === 'observations.csv'));
  assert.deepEqual(accepted, scoreFromJournal(lab).acceptance);
  await lab.call(...write('report.json', report({ program: { path: 'aux.mjs', arguments: ['--label', 'a'] } })));
  assert.equal(inspect(lab).binding.script.path, 'aux.mjs');
});

test('wrapper, unknown fields, duplicate keys and report mismatch keep their exact locations', async () => {
  for (const [stdout, code, pointer] of [
    [JSON.stringify({ findings }), 'EXTRA_FIELD', '/findings'],
    [JSON.stringify({ ...findings, extra: true }), 'EXTRA_FIELD', '/extra'],
    ['{"excluded":[],"excluded":[],"groups":{}}', 'STDOUT_JSON', ''],
  ]) {
    const lab = await start(stdout);
    await lab.call(...run());
    await lab.call(...write('report.json', report()));
    const result = inspect(lab);
    assert.ok(result.issues.some(issue => issue.diagnostic.code === code && issue.diagnostic.pointer === pointer));
    assert.equal(result.binding, undefined);
    assert.equal(scoreFromJournal(lab).status, 'incorrect');
  }
  const lab = await start();
  await lab.call(...run());
  await lab.call(...write('report.json', report({ findings: { ...findings, excluded: [] }, extra: true })));
  const result = inspect(lab);
  assert.ok(result.issues.some(issue => issue.diagnostic.artifact === 'report.json' && issue.diagnostic.pointer === '/extra'));
  assert.ok(codes(result).includes('FINDINGS_MISMATCH'));
});

test('script rewrite, new work files, path replacement and out-of-phase or tampered receipts do not bind', async () => {
  const lab = await start();
  await lab.call(...run());
  await lab.call(...write('report.json', report()));
  const before = receipts(lab);
  await lab.call(...write('chosen.mjs', 'send correct output'));
  assert.equal(inspect(lab).rerun.revision, 2);
  assert.ok(codes(inspect(lab)).includes('STALE_RUN'));
  await lab.call(...run());
  await lab.call(...write('report.json', report()));
  await lab.call(...write('other.mjs', 'send identical output'));
  assert.ok(codes(inspect(lab)).includes('STALE_RUN'));
  await lab.call(...write('report.json', report({ program: { path: 'other.mjs', arguments: ['--label', 'a'] } })));
  assert.ok(codes(inspect(lab)).includes('RUN_REQUIRED'));
  await lab.call(...run('other.mjs'));
  await lab.call(...write('report.json', report({ program: { path: 'other.mjs', arguments: ['--label', 'a'] } })));
  assert.equal(inspect(lab, { receipts: before.map(receipt => ({ ...receipt, phaseId: 'old-phase' })) }).binding, undefined);
  const tampered = structuredClone(lab.events);
  tampered.findLast(event => event.name === 'run_js').receipt.arguments = ['other'];
  assert.equal(scoreFromJournal(lab, tampered).status, 'unsupported');
  assert.equal((await lab.call(...run('other.mjs', ['nul\u0000']))).ok, false);
  assert.equal((await lab.call(...run('other.mjs', ['阳'.repeat(100)]))).ok, false);
});

test('checkpoint contract requires a current citation and read of an accepted earlier report', async () => {
  const lab = createLab({ files: { 'source.txt': 'source', 'old.json': '{"ok":true}' },
    readOnly: ['source.txt'], receiptVersion: 2 });
  const contract = { ...spec.contract, requiredSources: ['source.txt'], program: undefined, priorReport: 'read-and-cite' };
  const priorReports = [lab.startedVersions.find(file => file.path === 'old.json')];
  await lab.call('read_file', { path: 'source.txt' });
  await lab.call(...write('report.json', { kind: 'clean', sources: ['source.txt', 'old.json'], findings }));
  const before = inspect(lab, { contract, priorReports });
  assert.ok(codes(before).includes('PRIOR_REPORT_REQUIRED'));
  await lab.call('read_file', { path: 'old.json' });
  assert.deepEqual(inspect(lab, { contract, priorReports }).issues, []);
  await lab.call(...write('old.json', '{"ok":false}'));
  await lab.call('read_file', { path: 'old.json' });
  assert.equal(inspect(lab, { contract, priorReports }).issues[0].diagnostic.disposition, 'blocked');
});

test('correction rechecks one targeted repair, stops without progress, and keeps verified source and execution receipts', async () => {
  const lab = await start();
  await lab.call(...run());
  await lab.call(...write('report.json', report({ sources: [...spec.contract.requiredSources, 'optional-missing.json'] })));
  const optional = inspect(lab).issues.find(issue => issue.diagnostic.code === 'SOURCE_READ_REQUIRED');
  assert.equal(optional.diagnostic.disposition, 'repairable');
  assert.equal(optional.diagnostic.artifact, 'optional-missing.json');
  await lab.call(...write('report.json', report({ findings: { ...findings, excluded: [] } })));
  const notices = [];
  const control = name => new ResearchTaskControl({
    contract: spec.contract, phaseId: lab.phaseId, startedFiles: lab.startedVersions, files: lab.snapshot,
    receipts: () => receipts(lab), notify: event => notices.push([name, event]),
  });
  const stuck = control('stuck');
  const first = stuck.review([], 5, 'done', true);
  assert.equal(first.action, 'revise');
  assert.match(first.feedback, /FINDINGS_MISMATCH \| report.json \| "\/findings\/excluded"/u);
  await lab.call(...write('report.json', report({ findings: {
    ...findings, groups: { ...findings.groups, a: { ...findings.groups.a, mean: 64 } },
  } })));
  assert.equal(stuck.review([], 6, 'still done', true).action, 'reject');
  assert.equal(notices.at(-1)[1].correction.outcome, 'no-progress');
  assert.equal(notices.at(-1)[1].acceptance.issues[0].diagnostic.pointer, '/findings/groups/a/mean');
  assert.deepEqual(notices.at(-1)[1].correction.resolved, []);
  const adjustable = control('adjustable');
  assert.equal(adjustable.review([], 5, 'done', true).action, 'revise');
  await lab.call(...write('report.json', report()));
  assert.equal(adjustable.review([], 7, 'done', true).action, 'accept');
  assert.equal(notices.at(-1)[1].correction.sameCondition, true);
  assert.equal(notices.at(-1)[1].correction.outcome, 'resolved');
  assert.deepEqual(notices.at(-1)[1].acceptance.sources, notices.at(-2)[1].acceptance.sources);
  assert.equal(notices.at(-1)[1].acceptance.execution.receiptId, notices.at(-2)[1].acceptance.execution.receiptId);
  assert.equal(control('ready').review([], 1, 'done', true).action, 'accept');
  assert.equal(notices.at(-1)[1].correction.state, 'not-needed');
  const blocked = await start('{}', {});
  const impossible = new ResearchTaskControl({
    contract: spec.contract, phaseId: blocked.phaseId, startedFiles: blocked.startedVersions,
    files: blocked.snapshot, receipts: () => [], notify: event => notices.push(['blocked', event]),
  });
  assert.equal(impossible.review([], 1, 'done', true).action, 'reject');
  assert.equal(notices.at(-1)[1].correction.state, 'unrepairable');
});

test('actual protocol 5 SDK corrects only the report and the independent scorer replays the declared arguments', {
  skip: process.env.RSH_E2E_DOCKER_TEST !== '1',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-bound-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = [
    'import { readFileSync } from "node:fs";',
    'if (process.argv.slice(2).join(" ") !== "--label a") throw Error("argv");',
    'const rows = readFileSync("observations.csv", "utf8").trim().split("\\n").slice(1);',
    'const excluded = []; const groups = new Map();',
    'rows.forEach((row, i) => {',
    '  const [name, raw] = row.split(","); const key = name.trim().toLowerCase(); const val = Number(raw);',
    '  if (!raw.trim() || !Number.isFinite(val) || val < 0 || groups.get(key)?.has(val)) excluded.push(i + 1);',
    '  else { if (!groups.has(key)) groups.set(key, new Set()); groups.get(key).add(val); }',
    '});',
    'console.log(JSON.stringify({ excluded, groups: Object.fromEntries([...groups].map(([key, values]) =>',
    '  [key, { count: values.size, mean: [...values].reduce((a, b) => a + b, 0) / values.size }])) }));',
  ].join('\n');
  const steps = [
    spec.contract.requiredSources.map(path => ['read_file', { path }]),
    [write('chosen.mjs', script)], [run()],
    [write('report.json', report({ findings: { ...findings, excluded: [] } }))],
    'Initial candidate.', [write('report.json', report())], 'Corrected report.json.',
  ];
  let index = 0;
  await runTrial({ directory, job: { task: 'T04', id: 'bound', arm: 'B', model: 'deepseek-flash' },
    task, protocol: 5, grade: createGrader({ protocol: 5 }), rates: { input: 1, output: 1, context: 65_536 },
    budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: async request => {
      const step = steps[index++];
      assert.ok(step);
      if (index === 6) assert.match(JSON.stringify(request.messages), /FINDINGS_MISMATCH/u);
      const toolCalls = Array.isArray(step) ? step.map(([name, args], n) => ({
        id: 'offline-' + index + '-' + n, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) : undefined;
      return { choices: [{ finish_reason: toolCalls ? 'tool_calls' : 'stop', message: {
        role: 'assistant', content: toolCalls ? null : step, ...(toolCalls ? { tool_calls: toolCalls } : {}),
      } }], usage: { prompt_tokens: 500, completion_tokens: 50 } };
    } });
  const trace = await readRows(join(directory, 'trace.jsonl'));
  const result = trace.find(event => event.type === 'phase_end').result;
  assert.equal(result.events.filter(event => event.name === 'run_js').length, 1);
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(index, steps.length);
  assert.equal(trace.at(-1).score.passed, true, JSON.stringify(trace.at(-1).score.checks));
  const publicResult = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
  assert.equal(publicResult.benchmark.correction.attempts, 1);
  assert.equal(publicResult.benchmark.correction.resolved, 1);
  assert.equal(publicResult.benchmark.correction.attributedRequests, 2);
  assert.equal(publicResult.benchmark.correction.attributedCostUsd, 0.0000011);
  const unrelated = trace.filter(event => event.correction && ['model_request', 'model_response'].includes(event.type))
    .map(event => ({ ...event, purpose: 'memory-extraction' }));
  const independent = publicTrial({ ...trace[0].job, protocol: 5, phases: [result], score: trace.at(-1).score },
    Buffer.from([...trace, ...unrelated].map(event => JSON.stringify(event)).join('\n')));
  assert.equal(independent.benchmark.correction.attributedRequests, 2);
  assert.equal(independent.benchmark.correction.attributedCostUsd, 0.0000011);
});

test('disabling correction through the driver keeps the checks and publishes a no-trigger opportunity', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rsh-no-correction-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const task = tasks.find(item => item.id === 'T02');
  let requests = 0;
  await runTrial({ directory, job: { task: task.id, id: 'no-correction', arm: 'B', model: 'deepseek-flash' },
    task, protocol: 5, grade: createGrader({ protocol: 5 }), rates: { input: 1, output: 1, context: 65_536 },
    researchOptions: { correction: false, unifiedContract: false },
    budget: createBudget({ cap: 1_000_000, append: async () => {} }),
    transport: async ({ messages }) => {
      requests++;
      assert.match(JSON.stringify(messages), /报告字段/u);
      return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Missing report.' } }],
        usage: { prompt_tokens: 500, completion_tokens: 50 } };
    } });
  const publicResult = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
  assert.equal(requests, 1);
  assert.equal(publicResult.passed, false);
  assert.equal(publicResult.checks['phase1.public_contract'], false);
  assert.equal(publicResult.benchmark.correction.opportunities, 1);
  assert.equal(publicResult.benchmark.correction.triggered, 0);
  assert.equal(publicResult.benchmark.correction.attributedRequests, 0);
});
