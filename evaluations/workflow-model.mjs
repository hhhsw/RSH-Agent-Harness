// 固定 ModelPort 依据用户请求、会话历史及真实工具回执驱动场景。
const answer = (status, details = {}) => ({ status, ...details });
const read = (path, range = {}) => ({ name: 'read', input: { path, ...range } });
const grep = (path, pattern) => ({ name: 'grep', input: { path, pattern } });
const write = (path, content) => ({ name: 'write', input: { path, content } });
const shell = command => ({ name: 'shell', input: { command, timeoutMs: 5_000 } });
const firstLine = result => result.value.lines[0]?.text;
const parseLine = result => JSON.parse(firstLine(result));

function failure(result) {
  return answer('blocked', { reason: result.error.code });
}

function quotation(readout, number) {
  const line = readout.value.lines.find(item => item.number === number && !item.truncated);
  return line && { path: readout.value.path, line: number, text: line.text };
}

function* locate(request) {
  const hits = yield grep(request.directory, request.identifier);
  if (!hits.ok) return failure(hits);
  if (hits.value.truncated) return answer('unresolved', { reason: 'search-incomplete' });
  const matches = hits.value.matches.filter(hit => hit.text === 'ID ' + request.identifier);
  if (matches.length !== 1) return answer('unresolved', { reason: matches.length ? 'ambiguous-id' : 'no-local-match' });
  const { path, line } = matches[0];
  const source = yield read(path, { offset: line, limit: 5 });
  if (!source.ok) return failure(source);
  const status = quotation(source, line + 1);
  if (status?.text === 'Status: retracted') return answer('excluded', { reason: 'retracted', citation: status });
  const evidence = quotation(source, line + 2);
  if (!evidence?.text.startsWith('Finding: ')) return answer('unresolved', { reason: 'finding-unavailable' });
  return answer('located', { citation: evidence });
}

function* validateCitation(request) {
  const proposed = yield read(request.proposal);
  if (!proposed.ok) return failure(proposed);
  const { path, line, text } = parseLine(proposed);
  const response = yield read(path, { offset: line, limit: 1 });
  if (!response.ok) return failure(response);
  const actual = quotation(response, line);
  if (!actual) return answer('unresolved', { reason: 'line-unavailable' });
  return actual.text === text ? answer('supported', { citation: actual }) :
    answer('rejected', { reason: 'quotation-mismatch', citation: actual });
}

function* reconcile(request) {
  const sources = [];
  const citations = [];
  for (const path of request.paths) {
    const result = yield read(path);
    if (!result.ok) return failure(result);
    sources.push(parseLine(result));
    citations.push(quotation(result, 1));
  }
  const [left, right] = sources;
  if (left.condition !== right.condition) return answer('incomparable', { reason: 'conditions-differ', citations });
  const overlaps = left.low <= right.high && right.low <= left.high;
  return answer(overlaps ? 'overlap' : 'conflict', { citations });
}

function* hypothesis(request) {
  const constraints = yield read(request.constraints);
  if (!constraints.ok) return failure(constraints);
  const study = yield read(request.proposal);
  if (!study.ok) return failure(study);
  const limits = parseLine(constraints);
  const plan = parseLine(study);
  const reasons = [];
  if (!plan.hypothesis || !plan.primaryEndpoint || !plan.falsificationRule) reasons.push('missing-precommitment');
  if (plan.samples > limits.maxSamples) reasons.push('sample-budget');
  if (plan.population !== limits.population) reasons.push('population-scope');
  if (limits.requiresBlinding && !plan.blinded) reasons.push('blinding-required');
  if (reasons.length) return answer('revise', { reasons });
  return answer('planned', { hypothesis: plan.hypothesis, primaryEndpoint: plan.primaryEndpoint,
    falsificationRule: plan.falsificationRule, samples: plan.samples, blinded: plan.blinded });
}

function processDetails(value) {
  return { execution: value.status, exitCode: value.exitCode, stderr: value.stderr.text };
}

function* statistics(request) {
  const protocol = yield read(request.protocol);
  if (!protocol.ok) return failure(protocol);
  const { missingPolicy } = parseLine(protocol);
  const command = missingPolicy === 'omit-with-count' ? 'summary-omit' : 'summary-strict';
  const executed = yield shell(command);
  if (!executed.ok) return failure(executed);
  if (executed.value.exitCode !== 0 || executed.value.status !== 'exited') {
    return answer('analysis-failed', processDetails(executed.value));
  }
  const stdout = yield { name: 'process', input: { id: executed.value.id, channel: 'stdout' } };
  if (!stdout.ok) return failure(stdout);
  return answer('summarized', { statistics: JSON.parse(stdout.value.text) });
}

function* reproduce(request) {
  const source = yield read(request.protocol);
  if (!source.ok) return failure(source);
  const { reported, tolerance } = parseLine(source);
  const executed = yield shell('reproduce');
  if (!executed.ok) return failure(executed);
  if (executed.value.exitCode !== 0 || executed.value.status !== 'exited') {
    return answer('execution-failed', processDetails(executed.value));
  }
  const result = yield read('reproduced.json');
  if (!result.ok) return failure(result);
  const { score } = parseLine(result);
  const deviation = Math.abs(score - reported);
  return answer(deviation <= tolerance ? 'reproduced' : 'outside-tolerance', { score, reported, tolerance, deviation });
}

function* publish(request) {
  const source = yield read(request.source);
  if (!source.ok) return failure(source);
  const { title, key, limitation } = parseLine(source);
  const report = '# ' + title + '\n\nFinding: ' + key + '\n\nLimit: ' + limitation +
    '\n\nSource: ' + source.value.path + '#L1\n';
  const saved = yield write(request.target, report);
  if (!saved.ok) return failure(saved);
  if (saved.value.status !== 'completed') return answer('unresolved', { reason: saved.value.status });
  const verified = yield read(request.target);
  if (!verified.ok) return failure(verified);
  if (verified.value.sha256 !== saved.value.changes[0].afterSha256) return answer('unresolved', { reason: 'report-changed' });
  return answer('delivered', { path: verified.value.path, sha256: verified.value.sha256 });
}

function* rememberConstraint(request) {
  const protocol = yield read(request.path);
  if (!protocol.ok) return failure(protocol);
  return answer('protocol-recorded', { protocol: parseLine(protocol) });
}

function* extendConstraint(request, previous) {
  const earlier = previous.findLast(item => item.status === 'protocol-recorded');
  if (!earlier) return answer('blocked', { reason: 'prior-protocol-missing' });
  const proposed = yield read(request.path);
  if (!proposed.ok) return failure(proposed);
  const { samples, endpoint } = parseLine(proposed);
  const { maxSamples, endpoint: registered } = earlier.protocol;
  const within = samples <= maxSamples && endpoint === registered;
  return answer(within ? 'extension-compatible' : 'extension-rejected', { samples, maxSamples, endpoint, registered });
}

const workflows = {
  locate, validateCitation, reconcile, hypothesis, statistics, reproduce, publish, rememberConstraint, extendConstraint,
};
export const promptPrefix = 'Research exercise\n';

// 用生成器逐次提取真实工具回执，后续动作取决于实际结果，因此固定驱动也能覆盖工具拒绝和错误。
export function createWorkflowModel(caseObservation) {
  let workflow;
  let pending;
  let ordinal = 0;
  return {
    async complete({ messages, tools }) {
      const flat = messages.flatMap(message => message.content);
      caseObservation.rounds += 1;
      if (caseObservation.rounds > 10) throw new Error('Exceeded scripted round budget');
      let next;
      if (!workflow) {
        const current = messages.findLast(message => message.role === 'user')?.content.find(block => block.type === 'text');
        const request = JSON.parse(current.text.slice(promptPrefix.length));
        caseObservation.priorTexts = messages.filter(message => message.role === 'assistant')
          .flatMap(message => message.content)
          .filter(block => block.type === 'text')
          .map(block => block.text);
        const previous = caseObservation.priorTexts.flatMap(text => {
          try { return [JSON.parse(text)]; } catch { return []; }
        });
        caseObservation.priorAnswers = previous;
        workflow = workflows[request.workflow](request, previous);
        next = workflow.next();
      } else {
        const received = flat.findLast(block => block.type === 'tool-result' && block.callId === pending.callId);
        if (!received) throw new Error('Missing receipt: ' + pending.callId);
        caseObservation.receipts.push({ ...pending, result: received });
        next = workflow.next(received);
      }
      if (next.done) return { finishReason: 'stop', text: JSON.stringify(next.value) };
      const { name, input } = next.value;
      if (!tools.some(tool => tool.name === name)) throw new Error('Tool unavailable: ' + name);
      pending = { name, callId: caseObservation.prefix + '-' + ++ordinal, input };
      return { finishReason: 'tool-calls', calls: [{ name, callId: pending.callId, arguments: input }] };
    },
  };
}
