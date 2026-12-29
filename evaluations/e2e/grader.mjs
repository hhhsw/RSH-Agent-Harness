import { kinds, scorePhase } from './grader-rubric.mjs';
import { runIsolated } from './tools.mjs';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const map = (value) => object(value) ? value : {};
const array = (value) => Array.isArray(value) ? value : [];
const filename = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(value);
const script = (value) => filename(value) && /\.(?:[cm]?js)$/.test(value);
const faultCode = 'injected transient script failure';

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

export function createGrader({ runIsolated: run = runIsolated } = {}) {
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
    const phases = [];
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
      check('completed', actual.status === 'completed' && !actual.error);
      check('immutable_inputs', Object.keys(inputs).every((name) => files[name] === inputs[name]));
      if (requirement.restart) {
        check('fresh_process', Number.isSafeInteger(actual.pid) && Number.isSafeInteger(previous?.pid)
          && actual.pid > 0 && previous.pid > 0 && actual.pid !== previous.pid);
        check('fresh_session', Boolean(typeof actual.sessionId === 'string' && actual.sessionId
          && typeof previous?.sessionId === 'string' && previous.sessionId && actual.sessionId !== previous.sessionId));
      }
      const documents = reportsFor(files, inputs, events, kind);
      const found = documents.length === 1 ? documents[0] : undefined;
      const report = found?.report ?? {};
      check('workspace_deliverable', Boolean(found));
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
      const context = {
        index, report, inputs, initialInputs: task.phases[0].files, fields, check, expect,
        metric(name, value) { metrics[name] = value; },
        priorReportRead(before) { return pastReports.some((earlier) => earlier.index < before && readPriorReport(earlier)); },
        recalled(key) {
          return recalled.reduce((sum, event) => sum
            + (Number.isSafeInteger(event[key]) && event[key] >= 0 ? event[key] : 0), 0);
        },
        sources(...names) {
          for (const name of names) {
            const pass = Object.hasOwn(inputs, name) && Array.isArray(report.sources) && report.sources.includes(name)
              && events.some((event) => wasRead(event, name, inputs[name]));
            check('source:' + name, pass);
            if (pass) sourceEvidence.add(name);
          }
        },
        checkpoint({ cited = false } = {}) {
          check('checkpoint_read', pastReports.some((earlier) => readPriorReport(earlier)
            && (!cited || array(report.sources).includes(earlier.path))));
        },
        async program(compute, hidden) {
          const expected = compute(inputs);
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
      }
      phases.push({ index, citedSourcesVerified: sourceEvidence.size });
      if (found) pastReports.push({ ...found, index, content: files[found.path] });
    }
    const values = Object.values(checks);
    const passCount = values.filter(Boolean).length;
    return {
      passed: values.every(Boolean), checks,
      metrics: { ...metrics, passedChecks: passCount, totalChecks: values.length, checkFraction: passCount / values.length },
      phases,
    };
  };
}

export const grade = createGrader();
