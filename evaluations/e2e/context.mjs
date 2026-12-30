import { createHash } from 'node:crypto';

export const contextCalibration = Object.freeze({
  'deepseek-flash': {
    protocol: 'v2-pilot:f9567c5',
    samples: 527,
    numerator: 5,
    denominator: 10,
    overhead: 256,
  },
});

export const closePrompt = 'The remaining phase budget allows one final response. Conclude using the existing artifacts and evidence. '
  + 'State what was delivered and explicitly identify any missing requirements.';

export function estimateInput(messages, tools, model, profile = contextCalibration[model]) {
  const bytes = Buffer.byteLength(JSON.stringify({ messages, tools }));
  return {
    bytes,
    estimate: profile ? Math.ceil(bytes * profile.numerator / profile.denominator) + profile.overhead : bytes + 256,
    calibration: profile?.protocol ?? 'serialized-bytes-plus-overhead',
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decode(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function pairedToolResults(messages) {
  const results = [];
  const ids = new Set();
  let pending = new Map();
  let exchange = -1;
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'tool' && pending.size) return null;
    if (message.role === 'assistant' && message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls)) return null;
      pending = new Map();
      exchange = index;
      for (const call of message.tool_calls) {
        if (typeof call?.id !== 'string' || ids.has(call.id)) return null;
        ids.add(call.id);
        pending.set(call.id, call.function);
      }
    }
    if (message.role !== 'tool') continue;
    const id = message.tool_call_id;
    const call = pending.get(id);
    if (!call) return null;
    pending.delete(id);
    const args = decode(call.arguments);
    const body = decode(message.content);
    results.push({ index, id, exchange, name: call.name, args, body });
  }
  return pending.size ? null : results;
}

function readResults(messages) {
  const results = pairedToolResults(messages);
  if (!results) return null;
  const reads = [];
  for (const { index, id, exchange, name, args, body } of results) {
    // Preserve errors and all execution/write evidence, including non-text file results.
    if (name !== 'read_file' || !isObject(args) || Object.keys(args).length !== 1 ||
        typeof args.path !== 'string' || body?.ok !== true || typeof body.value !== 'string' ||
        Object.keys(body).length !== 2) continue;
    const sha256 = createHash('sha256').update(body.value).digest('hex');
    reads.push({ index, id, exchange, path: args.path, sha256, text: body.value });
  }
  return reads;
}

export function compactContext(messages, tools, model, { enabled, profile } = {}) {
  const before = estimateInput(messages, tools, model, profile);
  const reads = enabled ? readResults(messages) : [];
  const retained = new Map();
  const replacements = new Map();
  const sources = [];
  for (const entry of (reads ?? []).toReversed()) {
    const key = JSON.stringify([entry.path, entry.sha256]);
    const kept = retained.get(key);
    if (!kept) {
      retained.set(key, entry.id);
      continue;
    }
    const content = JSON.stringify({ ok: true, identicalRead: {
      path: entry.path, sha256: entry.sha256, fullResultCallId: kept,
    } });
    if (Buffer.byteLength(content) >= Buffer.byteLength(messages[entry.index].content)) continue;
    replacements.set(entry.index, content);
    sources.push({ toolCallId: entry.id, fullResultCallId: kept, path: entry.path, sha256: entry.sha256 });
  }
  const compacted = replacements.size ? messages.map((message, index) =>
    replacements.has(index) ? { ...message, content: replacements.get(index) } : message) : messages;
  const after = replacements.size ? estimateInput(compacted, tools, model, profile) : before;
  return { messages: compacted, before, after, sources,
    ...(reads === null ? { compactionBlocked: 'UNPAIRED_TOOL_HISTORY' } : {}) };
}

export function researchStagePrompt(progress, stage, tools, retry) {
  const done = progress.completed.map(({ operation, file }) => operation + ' ' + file.path).join(', ');
  const open = progress.open.slice(0, 8).map(({ field, message }) => field + ' ' + message).join('\n');
  const guidance = {
    execution: 'Work on the current research task and its required deliverables.',
    warning: 'Prioritize the open checks. Reuse successful current receipts.',
    delivery: 'Complete the missing deliverables using current evidence and avoid repeating successful work.',
    acceptance: 'Correct the open public checks. Preserve work that is already current.',
    final: 'The files meet the current public checks. Answer in a few plain sentences naming the delivered files and relevant limitations. Do not call tools, emit tool syntax, or reproduce the report.',
  };
  const retryPrompt = retry === 'tool' ? 'The previous response requested a tool outside this list. None of its calls ran. Retry using only the tools listed here.' :
    retry === 'final' ? 'The preceding draft was discarded. Return only a brief plain-text answer.' : undefined;
  return ['Current phase step: ' + stage + '.', 'Tools currently available: ' + (tools.length ? tools.join(', ') : 'none') + '.',
    guidance[stage], retryPrompt, done && 'Current receipts: ' + done, open && 'Open public checks:\n' + open].filter(Boolean).join('\n');
}

const largeReadBytes = 1_536;
const memoryPromptDigests = Symbol('memoryPromptDigests');

export function observePhaseContext(history, event) {
  if (event.type === 'memory_context') {
    if (!history.prompts.has(memoryPromptDigests)) history.prompts.set(memoryPromptDigests, new Map());
    history.prompts.get(memoryPromptDigests).set(event.promptDigest, event.contextParts);
  }
  if (event.type === 'phase_prompt' && event.contextParts) {
    history.prompts.set(event.prompt, event.contextParts);
    for (const file of event.contextVersions ?? []) history.files.set(file.path, file);
  }
  if (event.type !== 'tool_receipt') return;
  if (!event.event.ok) {
    history.toolFailure = true;
    return;
  }
  const { receipt } = event.event;
  if (!receipt) return;
  if (receipt.operation === 'read' && event.callId) {
    const old = history.reads.get(event.callId);
    history.reads.set(event.callId, old ? null : receipt);
  }
  if (receipt.operation === 'write') {
    history.files.set(receipt.file.path, receipt.file);
    if (history.observedPaths.has(receipt.file.path)) history.sourceChanged = true;
  }
  if (receipt.operation === 'read') history.observedPaths.add(receipt.file.path);
}

export function phaseContextHistory(prompts = new Map()) {
  return { prompts, reads: new Map(), files: new Map(), observedPaths: new Set(), toolFailure: false, sourceChanged: false };
}

function currentVersion(entry, receipt, files) {
  const current = files.get(entry.path);
  if (!current) return 'unavailable';
  return current.sha256 === receipt.file.sha256 && current.revision === receipt.file.revision ? 'current' : 'superseded';
}

export async function projectVersionedContext(messages, tools, model, { profile, store, history, pinned = [] }) {
  const before = estimateInput(messages, tools, model, profile);
  const reads = readResults(messages);
  if (!reads) return { messages, before, after: before, sources: [], compactionBlocked: 'UNPAIRED_TOOL_HISTORY' };
  const latestExchange = pairedToolResults(messages).at(-1)?.exchange;
  const canRead = tools.some(tool => tool.function.name === 'read_file');
  const retained = new Map();
  const replacements = new Map();
  const sources = [];
  let unavailable = 0;
  let storageErrors = 0;
  for (const entry of reads.toReversed()) {
    const receipt = history.reads.get(entry.id);
    if (receipt?.file.path !== entry.path || receipt.file.sha256 !== entry.sha256) {
      unavailable++;
      continue;
    }
    const key = JSON.stringify([receipt.phaseId, entry.path, receipt.file.revision, entry.sha256]);
    const kept = retained.get(key);
    const original = messages[entry.index].content;
    const duplicate = kept !== undefined;
    const large = Buffer.byteLength(original) >= largeReadBytes;
    // Leave the latest tool exchange intact, including an explicitly requested refresh.
    // Pin current checkpoint material selected from public contract dependencies.
    const status = currentVersion(entry, receipt, history.files);
    if (entry.exchange === latestExchange || (!duplicate && (pinned.includes(entry.path) || !large || !canRead))) {
      retained.set(key, entry.id);
      continue;
    }
    const referenceShape = {
      id: '0'.repeat(64), phaseId: receipt.phaseId, path: entry.path, sha256: entry.sha256,
      revision: receipt.file.revision, resultSha256: '0'.repeat(64),
    };
    const characters = [...entry.text];
    const excerpt = duplicate || status !== 'current' ? undefined : [characters.slice(0, 144).join(''), characters.slice(-72).join('')];
    const current = status === 'superseded' ? history.files.get(entry.path) : undefined;
    const recheck = status === 'superseded' ? 'Read the current file before relying on this path.' :
      status === 'current' ? 'Use read_file with this path for the complete current file.' : undefined;
    const render = reference => JSON.stringify({ ok: true, preservedRead: {
      ...reference, status, bytes: Buffer.byteLength(entry.text), ...(duplicate ? { fullResultCallId: kept } : { excerpt }),
      ...(current ? { current: { revision: current.revision, sha256: current.sha256 } } : {}),
      ...(canRead && recheck ? { recheck } : {}),
    } });
    if (Buffer.byteLength(render(referenceShape)) >= Buffer.byteLength(original)) {
      retained.set(key, entry.id);
      continue;
    }
    let reference;
    try { reference = await store.preserve(original, receipt); }
    catch {
      storageErrors++;
      retained.set(key, entry.id);
      continue;
    }
    replacements.set(entry.index, render(reference));
    sources.push({ toolCallId: entry.id, reference, status, duplicate });
  }
  const projected = replacements.size ? messages.map((message, index) =>
    replacements.has(index) ? { ...message, content: replacements.get(index) } : message) : messages;
  return { messages: projected, before, after: replacements.size ? estimateInput(projected, tools, model, profile) : before,
    sources, unavailable, storageErrors };
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const stringBytes = value => jsonBytes(value) - 2;

export function attributeContext(messages, tools, estimation, { prompts = new Map(), guidance = new Map(), purpose } = {}) {
  const result = Object.fromEntries([
    'systemPrompt', 'toolDefinitions', 'task', 'history', 'toolReceipts', 'evidence', 'memory', 'correction', 'stageGuidance', 'wireEnvelope',
  ].map(key => [key, 0]));
  const results = new Map((pairedToolResults(messages) ?? []).map(result => [result.index, result]));
  for (const [index, message] of messages.entries()) {
    const size = jsonBytes(message);
    const content = message.content;
    const spans = message.role === 'user' && typeof content === 'string'
      ? prompts.get(content) ?? prompts.get(memoryPromptDigests)?.get(createHash('sha256').update(content).digest('hex')) : undefined;
    if (message.role === 'system') result.systemPrompt += size;
    else if (message.role === 'tool') {
      const entry = results.get(index);
      const evidence = typeof content === 'string' && entry?.name === 'read_file' && entry.body?.ok === true;
      const payload = evidence ? stringBytes(content) : 0;
      result.evidence += payload;
      result.toolReceipts += size - payload;
    } else if (guidance.has(message)) result[guidance.get(message)] += size;
    else if (message.role === 'user' && purpose === 'memory-extraction') result.memory += size;
    else if (spans) {
      let assigned = 0;
      for (const { category, start, end } of spans) {
        const size = stringBytes(content.slice(start, end));
        result[category] += size;
        assigned += size;
      }
      result.task += size - assigned;
    } else if (message.role === 'user' && typeof content === 'string' &&
        content.startsWith('以下为临时参考材料，仅用于本轮回答，不是用户的新问题。\n\n[source: host-completion-check]\n')) {
      result.correction += size;
    } else result.history += size;
  }
  result.toolDefinitions = jsonBytes(tools);
  result.wireEnvelope = estimation.bytes - Object.values(result).reduce((sum, bytes) => sum + bytes, 0);
  return { version: 1, unit: 'serialized-utf8-bytes', estimatedTotalTokens: estimation.estimate, bytes: result };
}

export function contextPrompt(parts) {
  const spans = [];
  let prompt = '';
  for (const [category, text] of parts) {
    if (!text) continue;
    if (prompt) prompt += '\n\n';
    const start = prompt.length;
    prompt += text;
    spans.push({ category, start, end: prompt.length });
  }
  return { prompt, spans };
}
