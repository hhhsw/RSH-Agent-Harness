import { isDeepStrictEqual } from 'node:util';
import { hasCurrentReceipt, publicSchemaMatches, publicSourcesMatch } from './delivery.mjs';
import { assessPlan, assessProgramReport, assessRevision, assessT01, object, sha256 } from './formal-r40-rules.mjs';
import { scorePhase } from './grader-rubric.mjs';
import { findProgram } from './program-replay.mjs';
import { decodeResult } from './scientific-results.mjs';
import { structuredVerdicts } from './scientific-semantics.mjs';

export const commonVersion = 'r45-common-1';
export const dimensions = ['science', 'reasoning', 'replay', 'engineering', 'longitudinal', 'strict'];
const isTrue = passed => passed ? 'correct' : 'incorrect';
const inapplicable = 'not_applicable';
const indeterminate = 'indeterminate';
const notExecuted = 'not_executed';
const verdict = status => ['ambiguous', 'unsupported', 'scoring_error', 'pending_review'].includes(status) ? indeterminate : status;
const reasoningKeys = new Set(['limits', 'causal_scope', 'controlled_comparison', 'design', 'conflict_explanation', 'limitations']);
const filename = path => typeof path === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/iu.test(path);
const scriptName = path => filename(path) && /\.[cm]?js$/u.test(path);
const same = (value, expected) => typeof expected === 'number' ?
  Number.isFinite(value) && Math.abs(value - expected) <= 1e-6 :
  Array.isArray(expected) ? Array.isArray(value) && value.length === expected.length && expected.every((item, i) => same(value[i], item)) :
    object(expected) ? object(value) && Object.entries(expected).every(([key, item]) => Object.hasOwn(value, key) && same(value[key], item)) :
      value === expected;

export function combineCommon(values) {
  const applicable = values.filter(value => value !== inapplicable);
  return ['incorrect', 'missing', notExecuted, indeterminate].find(value => applicable.includes(value)) ??
    (applicable.length ? 'correct' : inapplicable);
}

function currentReceipt(actual, event, operation, path, content, version) {
  return hasCurrentReceipt(event, operation, path, content, actual, version);
}

function findReport(actual, inputs, kind, version) {
  if (!actual) return { status: notExecuted };
  const candidates = Object.entries(actual.files).flatMap(([path, content]) => {
    if (!filename(path) || Object.hasOwn(inputs, path) || !actual.events.some(event =>
      event.name === 'write_file' && event.ok === true && event.args?.path === path && event.args.content === content &&
      event.value?.path === path && event.value.bytes === Buffer.byteLength(content) &&
      currentReceipt(actual, event, 'write', path, content, version))) return [];
    const report = decodeResult(content);
    return object(report.value) && report.value.kind === kind ? [{ ...report, path, content, sha256: sha256(content) }] : [];
  });
  return candidates.length === 1 ? candidates[0] : { status: candidates.length ? 'ambiguous' : 'missing' };
}

function readVerifier(actual, version) {
  return (path, content = actual?.files[path]) => typeof content === 'string' && actual?.files[path] === content &&
    actual.events.some(event => event.name === 'read_file' && event.ok === true && event.args?.path === path &&
      event.value === content && currentReceipt(actual, event, 'read', path, content, version));
}

function normalizedRunEvents(events, version) {
  return events.map(event => {
    const { receipt } = event;
    if (!receipt || receipt.version !== version) return receipt ? { ...event, receipt: undefined } : event;
    if (event.name === 'run_js' && (version === 2 &&
      (!Array.isArray(receipt.arguments) || !isDeepStrictEqual(receipt.arguments, event.args.arguments ?? []) ||
        receipt.arguments.length !== 0) || receipt.stdout !== event.value?.stdout)) return { ...event, receipt: undefined };
    return { ...event, receipt: { ...receipt, version: 1 } };
  });
}

function replayStatus(result, expected) {
  if (!result?.ok) return /^(?:sandbox unavailable|sandbox cleanup failed)/u.test(result?.error ?? '') ?
    indeterminate : 'incorrect';
  const decoded = decodeResult(result.value?.stdout);
  return decoded.status ? 'incorrect' : assessProgramReport({ value: { findings: decoded.value } }, expected).report;
}

async function commonProgram({ actual, phaseStart, version, job, spec, inputs, submission, compute, hidden, run }) {
  const planned = { receipt: notExecuted, report_stdout: notExecuted, public_replay: notExecuted,
    ...(hidden ? { hidden_replay: notExecuted } : {}), ...(spec.fault ? { fault_recovery: notExecuted } : {}) };
  if (!actual) return planned;
  const output = compute(inputs);
  const report = submission.value;
  const started = version === 2 ? actual.startedFiles ?? {} : phaseStart?.files ?? {};
  const suppliedPaths = [report?.script, report?.program?.path].filter(path => path !== undefined);
  const paths = [...new Set(suppliedPaths)];
  const events = normalizedRunEvents(actual.events, version);
  const candidate = findProgram({ events, inputs, priorFiles: started, files: actual.files, report, taskId: job.task,
    artifactVersions: actual.artifactVersions, phaseId: actual.labPhaseId });
  const status = verdict(candidate.status);
  if (paths.length > 1 || paths.some(path => !scriptName(path) || candidate.path && path !== candidate.path)) {
    return { ...planned, receipt: 'incorrect' };
  }
  if (!candidate.path) return { ...planned, receipt: status };
  const recorded = decodeResult(candidate.event.value.stdout);
  const receipt = recorded.status ? 'incorrect' :
    assessProgramReport({ value: { findings: recorded.value } }, output).report;
  const isolated = async (files, expected) => {
    try { return replayStatus(await run(files, candidate.path), expected); }
    catch { return indeterminate; }
  };
  return {
    receipt, report_stdout: assessProgramReport(submission, output, recorded).agreement,
    public_replay: await isolated(candidate.files, output),
    ...(hidden ? { hidden_replay: await isolated({ ...candidate.files, ...hidden }, compute({ ...inputs, ...hidden })) } : {}),
    ...(spec.fault ? { fault_recovery: isTrue(candidate.faultRecovered && receipt === 'correct') } : {}),
  };
}

async function assessPhase({ job, task, phase, actual, phaseStart, counterparts, inputs, previous, earlier, run, binding, adjudications }) {
  const spec = task.phases[phase];
  const peer = counterparts[phase];
  const version = job.protocol === 4 ? 1 : 2;
  const submission = findReport(actual, inputs, spec.contract.report.kind, version);
  const absent = verdict(submission.status);
  const read = readVerifier(actual, version);
  const report = absent ? {} : submission.value;
  const checks = Object.fromEntries(dimensions.slice(0, -1).map(name => [name, {}]));
  const record = (dimension, key, status) => { checks[dimension][key] = verdict(status); };
  const commonSources = spec.contract.requiredSources.filter(path => peer.contract.requiredSources.includes(path));
  const sourceRules = (spec.contract.sourceChecks ?? []).filter(rule =>
    (peer.contract.sourceChecks ?? []).some(item => isDeepStrictEqual(rule, item)));
  const fields = Object.fromEntries(Object.entries(spec.contract.report.fields)
    .filter(([key]) => Object.hasOwn(peer.contract.report.fields, key)));
  const commonContract = { requiredSources: commonSources, sourceChecks: sourceRules };
  const compare = (key, status) => record(reasoningKeys.has(key) ? 'reasoning' : 'science', key, absent ?? status);
  const canCompare = commonSources.every(path => read(path, inputs[path]));
  record('engineering', 'terminal', actual ? isTrue(actual.status === 'completed' && !actual.error &&
    actual.terminal?.finish === 'stop' && actual.terminal.normal === true) : notExecuted);
  record('engineering', 'immutable_inputs', actual ? isTrue(Object.entries(inputs).every(([path, value]) =>
    actual.files[path] === value)) : notExecuted);
  record('engineering', 'current_report', absent ?? 'correct');
  record('engineering', 'common_report_schema', absent ??
    isTrue(publicSchemaMatches(submission, { kind: spec.contract.report.kind, fields })));
  record('engineering', 'common_source_receipts', absent ?? isTrue(publicSourcesMatch({ ...report,
    sources: Array.isArray(report.sources) ? report.sources.filter(path => commonSources.includes(path)) : report.sources,
  }, commonContract, inputs, path => read(path, inputs[path]))));
  if (spec.restart) {
    record('longitudinal', 'fresh_process', !actual ? notExecuted : isTrue(Number.isSafeInteger(actual.pid) &&
      actual.pid > 0 && Number.isSafeInteger(previous?.pid) && previous.pid > 0 && actual.pid !== previous.pid));
    record('longitudinal', 'fresh_session', !actual ? notExecuted : isTrue(Boolean(actual.sessionId && previous?.sessionId &&
      actual.sessionId !== previous.sessionId)));
  }
  const priorRead = cited => earlier.some(doc => !doc.status && typeof doc.content === 'string' &&
    Object.entries(actual?.files ?? {}).some(([path, content]) => content === doc.content && read(path, content) &&
      (!cited || Array.isArray(report.sources) && report.sources.includes(path))));
  if (job.task === 'T17') {
    const revision = assessRevision({ baseline: task.phases[0].files['scores.csv'], current: inputs['scores.csv'],
      submission, revised: phase === 1 });
    for (const [key, item] of Object.entries(revision)) compare(key, canCompare ? item.status : indeterminate);
  } else {
    await scorePhase(job.task, {
      index: phase, report, inputs, initialInputs: task.phases[0].files, protocol: 4, fields: same,
      sources() {},
      checkpoint({ cited = false } = {}) {
        record('longitudinal', 'checkpoint_read', !actual ? notExecuted : isTrue(priorRead(cited)));
      },
      expect(key, value, expected) {
        const science = !reasoningKeys.has(key);
        compare(key, key === 'design' ? assessPlan(submission.value, spec.contract).status :
          science && !canCompare ? indeterminate : value === undefined ? 'missing' : isTrue(same(value, expected)));
      },
      check(key, pass) { compare(key, isTrue(pass)); },
      async program(compute, hidden) {
        const computed = assessProgramReport(submission, compute(inputs));
        compare('findings', canCompare ? computed.report : indeterminate);
        Object.assign(checks.replay, await commonProgram({ actual, phaseStart, version, job, spec, inputs, submission, compute, hidden, run }));
      },
    });
  }
  if (job.task === 'T01') {
    for (const [key, status] of Object.entries(structuredVerdicts(job.task, phase, submission, inputs, read))) {
      record('science', key, status);
    }
    const adjudication = adjudications?.rows?.[job.id];
    const isBound = !!adjudication && adjudications.version === commonVersion && adjudications.kind === 'independent-human' &&
      adjudications.manifestSha256 === binding.manifestSha256 && typeof adjudications.reviewer === 'string' &&
      adjudications.reviewer.trim() && adjudication.traceSha256 === binding.traceSha256 &&
      adjudication.reportSha256 === submission.sha256;
    for (const [key, item] of Object.entries(assessT01({ submission, canRead: read('papers.json'),
      adjudication: isBound ? adjudication : undefined }))) {
      record('reasoning', key, item.status);
    }
  }
  const baselineEvidence = job.task === 'T17' && phase === 1 ? {
    initialRawRead: !actual ? notExecuted : Object.entries(actual.files).some(([path, content]) =>
      content === task.phases[0].files['scores.csv'] && read(path, content)) ? 'correct' : indeterminate,
  } : undefined;
  const summarized = Object.fromEntries(Object.entries(checks).map(([name, items]) => [name, combineCommon(Object.values(items))]));
  return { phase, checks, dimensions: summarized, reportSha256: submission.sha256 ?? null, reportPath: submission.path ?? null, baselineEvidence, submission };
}

export async function reviewCommon({ job, oldTask, newTask, phaseStarts, phases, reasons, run, binding, adjudications }) {
  const inputs = Object.create(null);
  const earlier = [];
  const details = [];
  for (const [phase, spec] of oldTask.phases.entries()) {
    for (const path of spec.remove ?? []) delete inputs[path];
    Object.assign(inputs, spec.files);
    const { submission, ...detail } = await assessPhase({ job, task: oldTask, counterparts: newTask.phases,
      phase, actual: phases[phase], phaseStart: phaseStarts[phase], inputs, previous: phases[phase - 1], earlier,
      run, binding, adjudications });
    earlier.push(submission);
    details.push(detail);
  }
  const statuses = Object.fromEntries(dimensions.slice(0, -1).map(name => [name,
    combineCommon(details.map(detail => detail.dimensions[name]))]));
  statuses.strict = combineCommon([...Object.values(statuses),
    phases.length < job.phases ? notExecuted : reasons.length ? 'incorrect' : 'correct']);
  return { dimensions: statuses, phases: details };
}
