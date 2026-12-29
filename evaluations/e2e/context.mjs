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

function readResults(messages) {
  const reads = [];
  const ids = new Set();
  let pending = new Map();
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'tool' && pending.size) return null;
    if (message.role === 'assistant' && message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls)) return null;
      pending = new Map();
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
    // Preserve errors and all execution/write evidence, including non-text file results.
    if (call.name !== 'read_file' || !isObject(args) || Object.keys(args).length !== 1 ||
        typeof args.path !== 'string' || body?.ok !== true || typeof body.value !== 'string' ||
        Object.keys(body).length !== 2) continue;
    const sha256 = createHash('sha256').update(body.value).digest('hex');
    reads.push({ index, id, path: args.path, sha256 });
  }
  return pending.size ? null : reads;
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
