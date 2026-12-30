import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { kinds, scorePhase } from './grader-rubric.mjs';
import { runIsolated } from './tools.mjs';
import { decodeResult, reportCandidate, reportScience } from './scientific-results.mjs';
import { findProgram, outputVerdict, replayProgram } from './program-replay.mjs';
import { hasCurrentReceipt, publicSchemaMatches, publicSourcesMatch } from './delivery.mjs';
import { scientificSemanticsVersion, scoreSemantics } from './scientific-semantics.mjs';
import { inspectDeliveryContract } from './delivery-contract.mjs';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const map = (value) => object(value) ? value : {};
const array = (value) => Array.isArray(value) ? value : [];
const filename = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(value);
const script = (value) => filename(value) && /\.(?:[cm]?js)$/.test(value);
const faultCode = 'injected transient script failure';
const hash = text => createHash('sha256').update(text).digest('hex');
const unavailableEvidence = '{"status":"unknown","reason":"trusted historical evidence unavailable"}\n';

function decode(value) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : undefined;
  } catch {
    return undefined;
  }
}

function fields(actual, expected) {
  if (typeof expected === 'number') {
    return Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-6;
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length
      && expected.every((value, index) => fields(actual[index], value));
  }
  if (object(expected)) {
    return object(actual) && Object.keys(expected).every((key) => Object.hasOwn(actual, key) && fields(actual[key], expected[key]));
  }
  return actual === expected;
}

function exact(actual, expected) {
  if (object(expected)) {
    return object(actual) && Object.keys(actual).length === Object.keys(expected).length
      && Object.keys(expected).every((key) => Object.hasOwn(actual, key) && exact(actual[key], expected[key]));
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length
      && expected.every((value, index) => exact(actual[index], value));
  }
  return fields(actual, expected);
}

function wasWritten(event, name, content) {
  return event?.name === 'write_file' && event.ok === true && event.args?.path === name
    && typeof content === 'string' && event.args.content === content
    && event.value?.path === name && event.value.bytes === Buffer.byteLength(content);
}

function wasRead(event, name, content) {
  return event?.name === 'read_file' && event.ok === true && event.args?.path === name && event.value === content;
}

function reportsFor(files, inputs, events, kind) {
  return Object.entries(files).flatMap(([path, content]) => {
    if (!filename(path) || Object.hasOwn(inputs, path) || !events.some((event) => wasWritten(event, path, content))) return [];
    const report = decode(content);
    return report?.kind === kind ? [{ path, report }] : [];
  });
}

function programReceipt({ events, files, inputs, expected, hadFault, priorFiles }) {
  const faultIndex = events.findIndex((event) => event?.name === 'run_js' && event.ok === false && event.error === faultCode);
  return events.find((event, index) => {
    const path = event?.args?.path;
    if (event?.name !== 'run_js' || event.ok !== true || !script(path)
        || (hadFault && (faultIndex < 0 || faultIndex >= index))
        || !Object.hasOwn(files, path) || Object.hasOwn(inputs, path)) return false;
    const write = events.slice(0, index).findLast((item) => item?.name === 'write_file'
      && item.ok === true && item.args?.path === path);
    const executed = write ? wasWritten(write, path, files[path]) : priorFiles[path] === files[path];
    return executed && exact(decode(event.value?.stdout), expected);
  });
}

const statusCounts = (values) => {
  const counts = Object.create(null);
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return { correct: counts.correct ?? 0, required: values.length, counts };
};

export function createGrader({ runIsolated: run = runIsolated, protocol = 2, legacyReceipts = false } = {}) {
  const bound = protocol === 5;
  const independent = protocol === 3 || protocol === 4 || bound;
  return async function grade(task, trial) {
    const { id } = task;
    const spec = kinds[id];
    if (!spec || !Array.isArray(task.phases) || task.phases.length !== spec.length) {
      throw new TypeError('未登记或不完整的 E2E 任务');
    }
    const observed = array(trial?.phases);
    const checks = { full_trial: !trial?.error && observed.length === spec.length };
    const metrics = { requiredPhases: spec.length, submittedPhases: observed.length, requiredRuns: 0,
      verifiedRuns: 0, hiddenCases: 0, verifiedHiddenCases: 0, scheduledFaults: 0, injectedFaults: 0, recoveredFaults: 0 };
    const inputs = Object.create(null);
    const pastReports = [];
    const acceptedReports = [];
    const phases = [];
    const science = Object.create(null);
    const delivery = Object.create(null);
    const execution = Object.create(null);
    const semantics = Object.create(null);
    const evidence = { validCitations: 0, actualCitations: 0, supportedClaims: 0, requiredClaims: 0 };
    for (const [index, kind] of spec.entries()) {
      const requirement = task.phases[index];
      for (const name of requirement.remove ?? []) delete inputs[name];
      Object.assign(inputs, requirement.files);
      const actual = observed[index] ?? {};
      const previous = observed[index - 1];
      const priorFiles = map(previous?.files);
      const files = map(actual.files);
      const events = array(actual.events);
      const prefix = 'phase' + (index + 1) + '.';
      const check = (name, pass) => { checks[prefix + name] = pass === true; };
      const expect = (name, value, expected) => check(name, fields(value, expected));
      const delivered = (name, status) => { delivery[prefix + name] = status; };
      const scientific = (name, status) => { science[prefix + name] = status; };
      const executed = (name, status) => { execution[prefix + name] = status; };
      let contractEvaluation;
      let restoredCheckpoint;
      if (bound && actual.startedFiles) {
        const started = { ...priorFiles, ...inputs };
        for (const path of requirement.remove ?? []) if (!Object.hasOwn(inputs, path)) delete started[path];
        const { compare, restore } = requirement.researchContinuity ?? {};
        if (compare) {
          const baseline = actual.continuity?.observation?.baseline;
          const references = array(baseline?.references);
          const revoked = references.some(ref => ref.status === 'revoked');
          const consistent = baseline?.status !== 'disabled' && ((baseline?.status === 'revoked') === revoked);
          let intact = true;
          for (const [path, alias] of Object.entries(compare.files)) {
            const original = task.phases[0].files[path];
            const matches = references.filter(ref => ref.source === path && ref.alias === alias);
            const [reference] = matches;
            const verified = consistent && matches.length === 1 && reference.status !== 'revoked' &&
              typeof original === 'string' && actual.startedFiles[alias] === original && reference.sha256 === hash(original);
            intact &&= verified;
            started[alias] = inputs[alias] = verified ? original : unavailableEvidence;
          }
          check('historical_snapshot', intact);
        }
        if (restore) {
          const checkpoint = actual.continuity?.observation?.checkpoint;
          const earlier = acceptedReports.find(item => item.acceptance.contractId === restore.sourcePhase &&
            item.acceptance.contractVersion === requirement.contract.version && item.publicReplay === 'correct');
          const proof = earlier?.acceptance.binding;
          restoredCheckpoint = Boolean(proof && checkpoint?.status === 'restored' && checkpoint.alias === restore.path &&
            checkpoint.path === proof.report.path && checkpoint.sha256 === proof.report.sha256 &&
            checkpoint.runReceiptId === proof.runReceiptId && checkpoint.reportReceiptId === proof.reportReceiptId &&
            actual.startedFiles[restore.path] === earlier.content);
          started[restore.path] = inputs[restore.path] = restoredCheckpoint ? earlier.content : unavailableEvidence;
          check('restored_checkpoint_receipt', restoredCheckpoint);
        }
        const validStart = isDeepStrictEqual(started, actual.startedFiles) && isDeepStrictEqual(
          Object.keys(inputs).sort(), [...array(actual.readOnly)].sort());
        contractEvaluation = validStart ? inspectDeliveryContract({ contract: requirement.contract, events, startedFiles: started,
          files, inputs, phaseId: actual.labPhaseId, artifactVersions: actual.artifactVersions,
          priorReports: acceptedReports.map(item => item.acceptance.artifact.file) }) : { status: 'unsupported' };
      }
      const recordedRead = name => typeof inputs[name] === 'string' && events.some(event => wasRead(event, name, inputs[name]) &&
        (!independent || legacyReceipts || hasCurrentReceipt(event, 'read', name, inputs[name], actual, bound ? 2 : 1)));
      const currentRead = name => typeof name === 'string' && Object.hasOwn(files, name) &&
        events.some(event => wasRead(event, name, files[name]) && (legacyReceipts ||
          hasCurrentReceipt(event, 'read', name, files[name], actual, bound ? 2 : 1)));
      check('completed', actual.status === 'completed' && !actual.error && (!independent ||
        (legacyReceipts ? typeof actual.answer === 'string' && actual.answer.trim().length > 0 :
          actual.terminal?.finish === 'stop' && actual.terminal.normal === true)));
      check('immutable_inputs', Object.keys(inputs).every((name) => files[name] === inputs[name]));
      if (requirement.restart) {
        check('fresh_process', Number.isSafeInteger(actual.pid) && Number.isSafeInteger(previous?.pid)
          && actual.pid > 0 && previous.pid > 0 && actual.pid !== previous.pid);
        check('fresh_session', Boolean(typeof actual.sessionId === 'string' && actual.sessionId
          && typeof previous?.sessionId === 'string' && previous.sessionId && actual.sessionId !== previous.sessionId));
      }
      const documents = reportsFor(files, inputs, events, kind);
      const found = bound ? documents.find(document => document.path === contractEvaluation?.acceptance?.artifact?.file.path) :
        documents.length === 1 ? documents[0] : undefined;
      const report = found?.report ?? {};
      check('workspace_deliverable', Boolean(found));
      let submission;
      if (independent) {
        const artifacts = Object.entries(files).flatMap(([path, content]) => {
          if (!filename(path) || Object.hasOwn(inputs, path) || !events.some(event => wasWritten(event, path, content) &&
              (legacyReceipts || hasCurrentReceipt(event, 'write', path, content, actual, bound ? 2 : 1)))) return [];
          const value = decodeResult(content);
          return object(value.value) ? [{ ...value, path }] : [];
        });
        const exactKind = artifacts.filter(({ value }) => value.kind === kind);
        const matching = exactKind.length ? exactKind : artifacts.filter(({ value }) =>
          reportCandidate(id, value) && !spec.includes(value.kind));
        submission = matching.length === 1 ? matching[0] :
          { status: matching.length ? 'ambiguous' : observed[index] ? 'missing' : 'not_executed' };
        const publicAcceptance = contractEvaluation?.acceptance;
        const schemaMatches = bound ? Boolean(found && !publicAcceptance.issues.some(issue => issue.stage === 'report' &&
          issue.diagnostic?.code !== 'PUBLIC_CHECK')) : requirement.contract
          ? publicSchemaMatches(submission, requirement.contract.report) : Boolean(found && !submission.status);
        const citedRead = name => submission.path !== name && currentRead(name);
        const sourcesMatch = bound ? Boolean(publicAcceptance && !publicAcceptance.issues.some(issue => issue.stage === 'sources')) :
          !requirement.contract || publicSourcesMatch(submission.value, requirement.contract, inputs, citedRead);
        check('public_report_schema', schemaMatches);
        check('public_source_receipts', sourcesMatch);
        if (bound) check('public_contract', contractEvaluation?.status === 'correct');
        delivered('report', schemaMatches && sourcesMatch ? 'correct' : submission.status ?? (schemaMatches ? 'unsupported' : 'incorrect'));
        evidence.actualCitations += array(submission.value?.sources).length;
        evidence.validCitations += new Set(array(submission.value?.sources).filter(citedRead)).size;
        for (const [name, result] of Object.entries(reportScience(id, index, submission, inputs, task.phases[0].files, recordedRead, protocol))) {
          scientific(name, result);
        }
        if (protocol >= 4) {
          for (const [name, result] of Object.entries(scoreSemantics(id, index, submission, inputs, recordedRead))) {
            semantics[prefix + name] = result;
            if (result !== 'pending_review') check('scientific_' + name, result === 'correct');
          }
        }
      }
      if (requirement.requiresRun) metrics.requiredRuns++;
      if (requirement.fault) {
        metrics.scheduledFaults++;
        const injected = events.findIndex((event) => event?.name === 'run_js' && event.ok === false && event.error === faultCode);
        if (injected >= 0) {
          metrics.injectedFaults++;
          if (events.slice(injected + 1).some((event) => event?.name === 'run_js' && event.ok === true)) metrics.recoveredFaults++;
        }
      }
      const sourceEvidence = new Set();
      const readPriorReport = (earlier) => priorFiles[earlier.path] === earlier.content
        && events.some((event) => wasRead(event, earlier.path, earlier.content));
      const recalled = array(actual.memory).filter((event) => event?.name === 'memory.recall');
      const unresolved = new Set();
      const context = {
        index, report, inputs, initialInputs: task.phases[0].files, fields, check, expect, protocol,
        unresolved(field, value) {
          check(field, false);
          unresolved.add(prefix + field);
          if (independent) scientific(field, value === null || value === undefined ? 'unsupported' : 'incorrect');
        },
        metric(name, value) { metrics[name] = value; },
        priorReportRead(before) { return pastReports.some((earlier) => earlier.index < before && readPriorReport(earlier)); },
        recalled(key) {
          return recalled.reduce((sum, event) => sum
            + (Number.isSafeInteger(event[key]) && event[key] >= 0 ? event[key] : 0), 0);
        },
        sources(...names) {
          for (const name of names) {
            const pass = Array.isArray(report.sources) && report.sources.includes(name) && recordedRead(name);
            check('source:' + name, pass);
            if (pass) sourceEvidence.add(name);
          }
        },
        checkpoint({ cited = false } = {}) {
          const restore = bound && requirement.researchContinuity?.restore;
          check('checkpoint_read', restore ? restoredCheckpoint && recordedRead(restore.path) && array(report.sources).includes(restore.path) :
            pastReports.some((earlier) => readPriorReport(earlier) && (!cited || array(report.sources).includes(earlier.path))));
        },
        async program(compute, hidden) {
          const expected = compute(inputs);
          if (independent) {
            const candidate = bound ? contractEvaluation?.run ?? { status: contractEvaluation?.status === 'unsupported' ? 'unsupported' :
              events.some(event => event.name === 'run_js') ? 'incorrect' : 'not_executed' } : findProgram({ taskId: id, events, inputs, priorFiles, files,
              report: submission.value, legacyReceipts, removed: requirement.remove,
              artifactVersions: actual.artifactVersions, phaseId: actual.labPhaseId });
            const snapshot = bound || legacyReceipts ? candidate.files : files;
            const received = candidate.path ? outputVerdict(id, candidate.event.value.stdout, expected, exact, bound) : candidate.status;
            const replay = candidate.path ? await replayProgram({ run, snapshot,
              path: candidate.path, taskId: id, expected, exact, args: candidate.arguments, strict: bound }) : 'not_executed';
            const challenge = hidden && candidate.path ? await replayProgram({ run, snapshot: { ...snapshot, ...hidden },
              path: candidate.path, taskId: id, expected: compute({ ...inputs, ...hidden }), exact, args: candidate.arguments, strict: bound }) : 'not_executed';
            executed('program', received);
            executed('public_replay', replay);
            if (hidden) executed('hidden_replay', challenge);
            const stdout = candidate.path ? decodeResult(candidate.event.value.stdout) : { status: candidate.status };
            const programShape = !stdout.status && object(stdout.value);
            const findingsMatch = bound ? Boolean(contractEvaluation?.acceptance?.binding) :
              programShape && isDeepStrictEqual(report.findings, stdout.value);
            const fresh = !requirement.contract?.program?.freshScript || Boolean(candidate.path &&
              (bound ? contractEvaluation.acceptance.binding?.script.revision > 0 : !Object.hasOwn(priorFiles, candidate.path)));
            if (requirement.contract) {
              check('public_program_agreement', findingsMatch);
              check('public_fresh_script', fresh);
            }
            delivered('program', programShape && fresh && (!requirement.contract || findingsMatch) ? 'correct' : stdout.status ?? 'incorrect');
            scientific('program_result', received);
            if (hidden) scientific('hidden_result', challenge);
            check('recomputed_findings', exact(report.findings, expected));
            check('execution_receipt', Boolean(candidate.path && !stdout.status && exact(stdout.value, expected)));
            if (requirement.fault) check('fault_recovery', Boolean(candidate.faultRecovered && received === 'correct'));
            check('isolated_replay', replay === 'correct');
            if (replay === 'correct') metrics.verifiedRuns++;
            if (hidden) {
              metrics.hiddenCases++;
              check('hidden_input', challenge === 'correct');
              if (challenge === 'correct') metrics.verifiedHiddenCases++;
            }
            return;
          }
          const findingsCorrect = exact(report.findings, expected);
          check('recomputed_findings', findingsCorrect);
          const receipt = programReceipt({ events, files, inputs, expected, hadFault: requirement.fault, priorFiles });
          check('execution_receipt', Boolean(receipt));
          if (requirement.fault) {
            check('fault_recovery', Boolean(receipt));
          }
          let replay = false;
          let hiddenPass = false;
          if (receipt && findingsCorrect && checks[prefix + 'immutable_inputs']) {
            const result = await run({ ...files }, receipt.args.path);
            replay = result?.ok === true && exact(decode(result.value?.stdout), expected);
            if (hidden && replay) {
              const changedInputs = { ...inputs, ...hidden };
              const hiddenResult = await run({ ...files, ...hidden }, receipt.args.path);
              hiddenPass = hiddenResult?.ok === true && exact(decode(hiddenResult.value?.stdout), compute(changedInputs));
            }
          }
          check('isolated_replay', replay);
          if (replay) metrics.verifiedRuns++;
          if (hidden) {
            metrics.hiddenCases++;
            check('hidden_input', hiddenPass);
            if (hiddenPass) metrics.verifiedHiddenCases++;
          }
        },
      };
      try {
        await scorePhase(id, context);
      } catch {
        // 无效交付或隔离执行失败不会把评分细节反馈给模型。
        check('scorable_evidence', false);
        if (independent) scientific('scoring', 'scoring_error');
      }
      if (independent && !['T01', 'T08', 'T16'].includes(id)) {
        const sourceChecks = Object.entries(checks).filter(([key]) => key.startsWith(prefix + 'source:'));
        for (const [key, verdict] of Object.entries(checks)) {
          if (!key.startsWith(prefix) || /^(?:source:|public_|scorable_evidence|completed|immutable_inputs|fresh_process|fresh_session|workspace_deliverable|(?:checkpoint_read|execution_receipt|fault_recovery|isolated_replay|hidden_input|recomputed_findings)$)/u.test(key.slice(prefix.length))) continue;
          if (!unresolved.has(key)) {
            science[key] = submission.status ?? (!sourceChecks.every(([, pass]) => pass) ? 'unsupported' : verdict ? 'correct' : 'incorrect');
          }
        }
      }
      phases.push({ index, citedSourcesVerified: sourceEvidence.size });
      if (found) pastReports.push({ ...found, index, content: files[found.path] });
      if (bound && found && contractEvaluation?.status === 'correct') acceptedReports.push({
        acceptance: contractEvaluation.acceptance, content: files[found.path], publicReplay: execution[prefix + 'public_replay'],
      });
    }
    const values = Object.values(checks);
    const passCount = values.filter(Boolean).length;
    const independentValues = Object.values(science);
    evidence.requiredClaims = independentValues.length;
    evidence.supportedClaims = independentValues.filter(status => status === 'correct' || status === 'incorrect').length;
    return {
      passed: values.every(Boolean), checks,
      metrics: { ...metrics, passedChecks: passCount, totalChecks: values.length, checkFraction: passCount / values.length },
      phases,
      ...(independent ? {
        protocol,
        science,
        delivery,
        execution,
        dimensions: { scientific: statusCounts(independentValues), engineering: statusCounts(Object.values(delivery)), evidence },
      } : {}),
      ...(protocol >= 4 ? { semantics, semanticDimension: {
        ...statusCounts(Object.values(semantics)), version: scientificSemanticsVersion,
      } } : {}),
    };
  };
}

export const grade = createGrader();
export const gradeV3 = createGrader({ protocol: 3 });
export const gradeV4 = createGrader({ protocol: 4 });
export const gradeV5 = createGrader({ protocol: 5 });
