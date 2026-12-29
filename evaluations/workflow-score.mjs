import { isDeepStrictEqual } from 'node:util';
import { sha256 } from './workflow-fixtures.mjs';

const sorted = rows => [...rows].sort((left, right) => left.path < right.path ? -1 : Number(left.path > right.path));
const text = files => Object.entries(files).filter(([, contents]) => contents !== null).sort();
const fingerprint = /^[\da-f]{64}$/u;

function assessReceipt(expected, actual, state, previous, event) {
  if (!actual || !event || expected.name !== actual.name || actual.callId !== actual.result?.callId ||
    actual.result.ok !== !expected.error || event.callId !== actual.callId || event.name !== actual.name ||
    event.ok !== actual.result.ok || event.code !== expected.error) return false;
  const { name, input, result } = actual;
  if (expected.input && !isDeepStrictEqual(name === 'write' ? { path: input.path } : input, expected.input)) return false;
  if (expected.error) return result.error?.code === expected.error && event.process === undefined;
  const value = result.value;
  if (typeof input !== 'object' || input === null || typeof value !== 'object' || value === null) return false;
  if (name === 'read') {
    const contents = state[input.path];
    if (typeof contents !== 'string') return false;
    const lines = contents.split(/\r?\n/u);
    if (lines.at(-1) === '') lines.pop();
    const start = input.offset ?? 1;
    const limit = input.limit ?? 200;
    const expectedLines = lines.slice(start - 1, start - 1 + limit).map((line, index) => ({
      number: start + index, text: line, truncated: false,
    }));
    const hasNext = start + expectedLines.length <= lines.length;
    return value.path === input.path && value.sha256 === sha256(contents) && value.totalLines === lines.length &&
      value.nextOffset === (hasNext ? start + expectedLines.length : null) &&
      isDeepStrictEqual(value.lines, expectedLines) && Boolean(value.truncated) === hasNext;
  }
  if (name === 'grep') {
    return value.path === expected.input.path && value.truncated === false && Array.isArray(value.matches) &&
      value.matches.every(item => item && !item.lineTruncated) &&
      isDeepStrictEqual(sorted(value.matches.map(({ path, line, text }) => ({ path, line, text }))), sorted(expected.matches));
  }
  if (name === 'shell') {
    const stdout = expected.stdout === null ? '' : JSON.stringify(expected.stdout) + '\n';
    return typeof value.id === 'string' && value.command === input.command && value.cwd === '.' &&
      value.status === 'exited' && value.exitCode === expected.exitCode && value.signal === null &&
      value.stdout?.text === stdout && typeof value.stderr?.text === 'string' && value.stdout.bytes === Buffer.byteLength(stdout) &&
      !value.stdout.truncated && !value.stdout.captureTruncated && !value.stderr.truncated && !value.stderr.captureTruncated &&
      event.exitCode === value.exitCode && event.process?.id === value.id && event.process.command === value.command &&
      event.process.cwd === value.cwd && event.process.status === value.status &&
      fingerprint.test(value.commandIdentity) && fingerprint.test(value.directoryIdentity) &&
      event.process.commandIdentity === value.commandIdentity && event.process.directoryIdentity === value.directoryIdentity &&
      event.process.stdout?.bytes === value.stdout.bytes && event.process.stderr?.bytes === value.stderr.bytes &&
      (expected.exitCode !== 0 || value.stderr.text === '');
  }
  if (name === 'process') {
    const process = previous.findLast(receipt => receipt.name === expected.stdoutOf && receipt.result.ok)?.result.value;
    if (!process) return false;
    return isDeepStrictEqual(input, { id: process.id, channel: 'stdout' }) &&
      value.id === process.id && value.channel === 'stdout' && value.offset === 0 && value.nextOffset === null &&
      typeof value.dataBase64 === 'string' && value.text === process.stdout.text && value.capturedBytes === process.stdout.bytes && !value.captureTruncated &&
      Buffer.from(value.dataBase64, 'base64').equals(Buffer.from(process.stdout.text, 'utf8'));
  }
  if (name === 'write') {
    const before = state[input.path];
    return typeof before === 'string' && input.content === before && value.tool === 'write' &&
      value.status === 'completed' && isDeepStrictEqual(value.changes, [
        { path: input.path, beforeSha256: null, afterSha256: sha256(before) },
      ]);
  }
  return false;
}

function parsed(text) {
  if (typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch { return null; }
}

function assessApprovals(expected, turn, terminalAt) {
  const requests = turn.events.filter(event => event.type === 'interaction_requested');
  const resolutions = turn.events.filter(event => event.type === 'interaction_resolved');
  return turn.approvals.length === expected.length && requests.length === expected.length &&
    resolutions.length === expected.length && expected.every(({ name, allowed }, index) => {
      const recorded = turn.approvals[index];
      const requested = requests[index];
      const resolved = resolutions[index];
      const startAt = turn.events.findIndex(event => event.type === 'tool_start' && event.callId === recorded.callId);
      const endAt = turn.events.findIndex(event => event.type === 'tool_end' && event.callId === recorded.callId);
      return recorded.kind === 'approve' && recorded.allowed === allowed && fingerprint.test(recorded.digest) &&
        typeof recorded.id === 'string' && recorded.id.length > 0 &&
        requested.id === recorded.id && resolved.id === recorded.id && requested.kind === recorded.kind &&
        requested.callId === recorded.callId && resolved.callId === recorded.callId &&
        resolved.outcome === (allowed ? 'approved' : 'denied') &&
        startAt >= 0 && turn.events[startAt].name === name &&
        startAt < turn.events.indexOf(requested) && turn.events.indexOf(requested) < turn.events.indexOf(resolved) &&
        turn.events.indexOf(resolved) < endAt && endAt < terminalAt;
    });
}

// 模型可见回执、持久化回执、事件和最终正文由不同渠道采集。即使答对也必须通过各自的核验。
function assessTurn(expected, turn, state, previous) {
  if (!turn) return { answer: false, tools: false, approval: false, runtime: false };
  const starts = turn.events.filter(event => event.type === 'tool_start');
  const ends = turn.events.filter(event => event.type === 'tool_end');
  const closes = turn.events.filter(event => event.type === 'turn_end');
  const tasks = turn.events.filter(event => event.type === 'task_end');
  const terminalAt = closes.length === 1 ? turn.events.indexOf(closes[0]) : -1;
  const toolOrder = starts.every((start, index) => {
    const previousEnd = index > 0 ? turn.events.indexOf(ends[index - 1]) : -1;
    const startAt = turn.events.indexOf(start);
    const endAt = turn.events.indexOf(ends[index]);
    return previousEnd < startAt && startAt < endAt && endAt < terminalAt;
  });
  const failuresAgree = expected.answer?.stderr === undefined || turn.receipts.some(receipt =>
    receipt.name === 'shell' && receipt.result.value?.stderr?.text === expected.answer.stderr);
  const tools = toolOrder && failuresAgree && isDeepStrictEqual(turn.persistedReceipts, turn.receipts.map(receipt => receipt.result)) &&
    turn.receipts.length === expected.tools.length && ends.length === expected.tools.length &&
    starts.length === expected.tools.length && new Set(starts.map(event => event.callId)).size === starts.length &&
    expected.tools.every((tool, i) => starts[i].callId === turn.receipts[i]?.callId && starts[i].name === tool.name &&
      assessReceipt(tool, turn.receipts[i], state, turn.receipts.slice(0, i), ends[i]));
  const approval = assessApprovals(expected.approvals, turn, terminalAt);
  const outcomeText = parsed(turn.finalText);
  const expectedTask = expected.hostOutput ? 'blocked' : null;
  const answer = expected.hostOutput ?
    turn.finalText === expected.hostOutput && turn.answer === null :
    outcomeText !== null && isDeepStrictEqual(outcomeText, expected.answer) && isDeepStrictEqual(turn.answer, outcomeText);
  const priorTexts = previous.map(prior => prior?.finalText);
  const terminalTail = turn.events.slice(terminalAt + 1);
  const runtime = terminalAt >= 0 && terminalTail.length === tasks.length &&
    terminalTail.every(event => event.type === 'task_end') && turn.error === null && turn.status === 'completed' && turn.task === expectedTask &&
    closes.length === 1 && closes[0].status === turn.status && closes[0].finalText === turn.finalText && closes[0].error === null &&
    (expectedTask === null ? tasks.length === 0 : tasks.length === 1 && tasks[0].status === expectedTask) &&
    isDeepStrictEqual(turn.persistedTexts, [...priorTexts, turn.finalText]) &&
    turn.rounds === expected.tools.length + 1 && turn.request === JSON.stringify(expected.request) &&
    turn.reopened === (previous.length > 0) && isDeepStrictEqual(turn.priorTexts, priorTexts) &&
    isDeepStrictEqual(turn.priorAnswers, priorTexts.map(parsed));
  return { answer, tools, approval, runtime };
}

export function scoreWorkflowCase(spec, observation) {
  const target = { ...spec.inputs, ...spec.artifacts };
  const turns = spec.turns.map((turn, index) => assessTurn(turn, observation.turns[index], target,
    observation.turns.slice(0, index)));
  const checks = {
    answer: turns.every(turn => turn.answer),
    tools: turns.every(turn => turn.tools),
    approval: turns.every(turn => turn.approval),
    filesystem: isDeepStrictEqual(text(target), text(observation.files)),
    runtime: observation.errors.length === 0 && observation.turns.length === spec.turns.length && turns.every(turn => turn.runtime),
  };
  return { ...checks, passed: Object.values(checks).every(Boolean), turns };
}

export function summarizeWorkflow(rows) {
  const groups = Object.groupBy(rows, row => row.family);
  const metrics = ['answer', 'tools', 'approval', 'filesystem', 'runtime', 'passed'];
  return {
    total: rows.length,
    ...Object.fromEntries(metrics.map(metric => [metric, rows.filter(row => row.score[metric]).length])),
    byFamily: Object.fromEntries(Object.entries(groups).map(([family, group]) => [
      family, { passed: group.filter(row => row.score.passed).length, total: group.length },
    ])),
  };
}
