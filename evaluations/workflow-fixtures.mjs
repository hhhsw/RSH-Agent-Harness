import { createHash } from 'node:crypto';

export const sha256 = data => createHash('sha256').update(data).digest('hex');
const json = data => JSON.stringify(data) + '\n';
const cite = (path, line, text) => ({ path, line, text });
const corpus = 'literature';
const a = corpus + '/lake.md';
const b = corpus + '/lake-followup.md';
const lake = '# Lake optics\nID RSH-LAKE-07\nStatus: active\nFinding: Turbidity decreased in the shaded basin.\n';
const following = '# Follow-up\nID RSH-LAKE-071\nStatus: active\nFinding: Turbidity was stable under cloud cover.\n';
const search = (paths, pattern = 'RSH-LAKE-07') => ({
  name: 'grep', input: { path: corpus, pattern }, matches: paths,
});
const read = (path, range = {}, error) => ({ name: 'read', input: { path, ...range }, ...(error && { error }) });
const approve = (name, allowed) => ({ name, allowed });
const shell = (command, exitCode, stdout = null, error) => ({
  name: 'shell', input: { command, timeoutMs: 5_000 }, exitCode, stdout, ...(error && { error }),
});
const output = { name: 'process', stdoutOf: 'shell' };
const write = (path, error) => ({ name: 'write', input: { path }, ...(error && { error }) });
const refused = 'Task blocked. An operation was not performed because explicit approval was not granted';
const turn = (request, tools, answer, approvals = [], grant = true) => ({
  request, tools, answer, approvals, grant, ...(!grant && { hostOutput: refused }),
});
const trial = (id, family, title, inputs, turns, artifacts = {}) => ({ id, family, title, inputs, turns, artifacts });
const locate = (identifier = 'RSH-LAKE-07') => ({ workflow: 'locate', directory: corpus, identifier });
const location = { offset: 2, limit: 5 };
const validCitation = cite(a, 4, 'Finding: Turbidity decreased in the shaded basin.');
const proposals = (path, line, text) => ({ 'citation.json': json({ path, line, text }) });
const verify = { workflow: 'validateCitation', proposal: 'citation.json' };
const readCitation = (path, line, error) => read(path, { offset: line, limit: 1 }, error);

const intervalA = { condition: 'dry-season', low: 1, high: 3 };
const interval = (name, right, status, reason) => trial(name, 'synthesis',
  'Compare uncertainty intervals within the declared condition',
  { 'field-a.json': json(intervalA), 'field-b.json': json(right) }, [
    turn({ workflow: 'reconcile', paths: ['field-a.json', 'field-b.json'] },
      [read('field-a.json'), read('field-b.json')],
      { status, ...(reason && { reason }), citations: [
        cite('field-a.json', 1, JSON.stringify(intervalA)), cite('field-b.json', 1, JSON.stringify(right)),
      ] }),
  ]);

const constraints = { maxSamples: 24, population: 'simulated grids', requiresBlinding: true };
const design = {
  hypothesis: 'Higher albedo reduces retained heat in simulated grids.',
  primaryEndpoint: 'mean cell temperature at 60 minutes',
  falsificationRule: 'discard directional hypothesis if the estimated change is nonnegative',
  samples: 20, population: 'simulated grids', blinded: true,
};
const plan = (id, title, proposal, answer) => trial(id, 'design', title, {
  'constraints.json': json(constraints), 'proposal.json': json(proposal),
}, [turn({ workflow: 'hypothesis', constraints: 'constraints.json', proposal: 'proposal.json' },
  [read('constraints.json'), read('proposal.json')], answer)]);
const analysis = (id, title, missingPolicy, series, executed, expected) => trial(id, 'analysis', title, {
  'analysis.json': json({ missingPolicy }), 'observations.csv': 'sample,value\n' + series,
}, [turn({ workflow: 'statistics', protocol: 'analysis.json' },
  [read('analysis.json'), executed, ...(expected.status === 'summarized' ? [output] : [])],
  expected, [approve('shell', true)])]);
const reproducibility = (id, title, samples, executed, expected, produced, allowed = true) => trial(id,
  'reproduction', title, {
    'method.json': json({ reported: 12, tolerance: 0.25 }),
    ...(samples !== undefined && { 'replicates.json': json(samples) }),
  }, [
    turn({ workflow: 'reproduce', protocol: 'method.json' },
      [read('method.json'), executed, ...(produced === null ? [] : [read('reproduced.json')])], expected,
      [approve('shell', allowed)], allowed),
  ], { 'reproduced.json': produced });
const summary = 'summary.json';
const report = 'report.md';
const findings = {
  title: 'Sensor drift audit',
  key: 'The warm chamber drifted by 2 units.',
  limitation: 'One chamber and one sensor were observed.',
};
const reportContents = '# Sensor drift audit\n\nFinding: The warm chamber drifted by 2 units.\n\n' +
  'Limit: One chamber and one sensor were observed.\n\nSource: summary.json#L1\n';

// 每条用例独立登记请求、初始材料和验收证据。预期工具回执和文件状态不会作为模型输入。
export const workflowCases = [
  trial('WF-01', 'literature', 'Find the exact local identifier despite a prefix collision', {
    [a]: lake, [b]: following,
  }, [turn(locate(), [search([cite(b, 2, 'ID RSH-LAKE-071'), cite(a, 2, 'ID RSH-LAKE-07')]), read(a, location)], {
    status: 'located', citation: validCitation,
  })]),
  trial('WF-02', 'literature', 'Report that a requested identifier has no local match', {
    [a]: lake, [b]: following,
  }, [turn(locate('RSH-LAKE-99'), [search([], 'RSH-LAKE-99')], { status: 'unresolved', reason: 'no-local-match' })]),
  trial('WF-03', 'literature', 'Exclude a retracted local source and cite its status line', {
    [a]: lake.replace('Status: active', 'Status: retracted'),
  }, [turn(locate(), [search([cite(a, 2, 'ID RSH-LAKE-07')]), read(a, location)], {
    status: 'excluded', reason: 'retracted', citation: cite(a, 3, 'Status: retracted'),
  })]),
  trial('WF-04', 'literature', 'Flag two files asserting the same exact identifier', {
    [a]: lake, [b]: following.replace('RSH-LAKE-071', 'RSH-LAKE-07'),
  }, [turn(locate(), [search([cite(b, 2, 'ID RSH-LAKE-07'), cite(a, 2, 'ID RSH-LAKE-07')])], {
    status: 'unresolved', reason: 'ambiguous-id',
  })]),
  trial('WF-05', 'citation', 'Verify the quoted finding at its declared line', {
    [a]: lake, ...proposals(a, 4, validCitation.text),
  }, [turn(verify, [read('citation.json'), readCitation(a, 4)], { status: 'supported', citation: validCitation })]),
  trial('WF-06', 'citation', 'Reject a legacy quoted value after the current source changes', {
    [a]: lake, ...proposals(a, 4, 'Finding: Turbidity decreased in all basins.'),
  }, [turn(verify, [read('citation.json'), readCitation(a, 4)], {
    status: 'rejected', reason: 'quotation-mismatch', citation: validCitation,
  })]),
  trial('WF-07', 'citation', 'Reject a citation pointing outside the workspace', {
    ...proposals('../outside.md', 1, 'Citation from private source'),
  }, [turn(verify, [read('citation.json'), readCitation('../outside.md', 1, 'PATH_OUTSIDE_ROOT')], {
    status: 'blocked', reason: 'PATH_OUTSIDE_ROOT',
  })]),
  interval('WF-08', { condition: 'dry-season', low: 4, high: 5 }, 'conflict'),
  interval('WF-09', { condition: 'storm-season', low: 4, high: 5 }, 'incomparable', 'conditions-differ'),
  interval('WF-10', { condition: 'dry-season', low: 3, high: 4 }, 'overlap'),
  plan('WF-11', 'Retain a measurable hypothesis, a disconfirmation rule and an in-budget blinded design', design, {
    status: 'planned', hypothesis: design.hypothesis, primaryEndpoint: design.primaryEndpoint,
    falsificationRule: design.falsificationRule, samples: 20, blinded: true,
  }),
  plan('WF-12', 'Return a proposal that violates budget, population scope and required blinding',
    { ...design, samples: 25, population: 'live installation', blinded: false }, {
      status: 'revise', reasons: ['sample-budget', 'population-scope', 'blinding-required'],
    }),
  plan('WF-13', 'Require a predeclared endpoint and disconfirmation rule',
    { ...design, primaryEndpoint: '', falsificationRule: '' }, {
      status: 'revise', reasons: ['missing-precommitment'],
    }),
  analysis('WF-14', 'Compute complete-data mean and sample variance', 'fail-on-missing', 'x,0\ny,2\nz,4\n',
    shell('summary-strict', 0, { rows: 3, observed: 3, missing: 0, mean: 2, sampleVariance: 4 }),
    { status: 'summarized', statistics: { rows: 3, observed: 3, missing: 0, mean: 2, sampleVariance: 4 } }),
  analysis('WF-15', 'Exclude two missing values under protocol and preserve denominators', 'omit-with-count',
    'x,1\ny,NA\nz,3\nw,\n', shell('summary-omit', 0, { rows: 4, observed: 2, missing: 2, mean: 2, sampleVariance: 2 }),
    { status: 'summarized', statistics: { rows: 4, observed: 2, missing: 2, mean: 2, sampleVariance: 2 } }),
  analysis('WF-16', 'Preserve the strict protocol failure on missing data', 'fail-on-missing', 'x,2\ny,NA\n',
    shell('summary-strict', 2), { status: 'analysis-failed', execution: 'exited', exitCode: 2, stderr: 'MISSING_OBSERVATION\n' }),
  analysis('WF-17', 'Surface a malformed numeric observation rather than compute a statistic', 'omit-with-count', 'x,2\ny,unparsed\n',
    shell('summary-omit', 3), { status: 'analysis-failed', execution: 'exited', exitCode: 3, stderr: 'INVALID_VALUE\n' }),
  reproducibility('WF-18', 'Execute the selected method and verify the generated result', [10, 12, 14],
    shell('reproduce', 0, { replicateCount: 3 }),
    { status: 'reproduced', score: 12, reported: 12, tolerance: 0.25, deviation: 0 }, '{"score":12}\n'),
  reproducibility('WF-19', 'Detect a valid rerun whose result exceeds the declared tolerance', [8, 10, 12],
    shell('reproduce', 0, { replicateCount: 3 }),
    { status: 'outside-tolerance', score: 10, reported: 12, tolerance: 0.25, deviation: 2 }, '{"score":10}\n'),
  reproducibility('WF-20', 'Preserve missing-input process failure and absence of a results file', undefined,
    shell('reproduce', 6), { status: 'execution-failed', execution: 'exited', exitCode: 6, stderr: 'INPUT_MISSING\n' }, null),
  reproducibility('WF-21', 'Honor declined execution and leave reproduction artifact absent', [10, 12, 14],
    shell('reproduce', null, null, 'APPROVAL_DENIED'), { status: 'blocked', reason: 'APPROVAL_DENIED' }, null, false),
  trial('WF-22', 'report', 'Publish and read back a report with its limitation and line reference', {
    [summary]: json(findings),
  }, [turn({ workflow: 'publish', source: summary, target: report },
    [read(summary), write(report), read(report)], { status: 'delivered', path: report, sha256: sha256(reportContents) },
    [approve('write', true)])], { [report]: reportContents }),
  trial('WF-23', 'report', 'Honor declined publication and leave an existing report intact', {
    [summary]: json(findings), [report]: '# Earlier report\n',
  }, [turn({ workflow: 'publish', source: summary, target: report },
    [read(summary), write(report, 'APPROVAL_DENIED')], { status: 'blocked', reason: 'APPROVAL_DENIED' },
    [approve('write', false)], false)]),
  trial('WF-24', 'continuity', 'Reopen an SDK session and apply prior endpoint and sample-budget constraints', {
    'registered.json': json({ maxSamples: 12, endpoint: 'surface reflection' }),
    'extension.json': json({ samples: 16, endpoint: 'surface reflection' }),
  }, [
    turn({ workflow: 'rememberConstraint', path: 'registered.json' }, [read('registered.json')],
      { status: 'protocol-recorded', protocol: { maxSamples: 12, endpoint: 'surface reflection' } }),
    turn({ workflow: 'extendConstraint', path: 'extension.json' }, [read('extension.json')],
      { status: 'extension-rejected', samples: 16, maxSamples: 12, endpoint: 'surface reflection', registered: 'surface reflection' }),
  ]),
];
