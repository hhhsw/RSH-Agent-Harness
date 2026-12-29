import { performance } from 'node:perf_hooks';
import { closePrompt, compactContext, estimateInput } from './context.mjs';

// 使用峰值未命中价格。记录现行价格来源，实际用量按提供方返回核算。
export const pricingSource = 'https://api-docs.deepseek.com/quick_start/pricing/';
export const deepseekModels = Object.freeze({
  'deepseek-flash': { input: 300, output: 1200, context: 1_048_576 },
  'deepseek-v4-pro': { input: 1320, output: 3960, context: 1_048_576 },
});
export const limits = Object.freeze({ requests: 20, output: 4096, input: 96_000, tools: 48, deadlineMs: 180_000 });
export const usd = nanodollars => nanodollars / 1_000_000_000;

export class ExperimentError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function responseMetadata(response) {
  const { choices, usage } = response ?? {};
  const reason = choices?.[0]?.finish_reason;
  const finish = ['stop', 'length', 'tool_calls', 'content_filter', 'function_call'].includes(reason)
    ? reason : typeof reason === 'string' ? 'other' : null;
  const inputTokens = integer(usage?.prompt_tokens) ? usage.prompt_tokens : undefined;
  const outputTokens = integer(usage?.completion_tokens) ? usage.completion_tokens : undefined;
  const cached = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens;
  const message = choices?.[0]?.message;
  const invalidUsage = inputTokens === 0 || (outputTokens === 0 &&
    Boolean(message?.content || message?.reasoning_content || message?.tool_calls?.length)) ||
    (usage?.total_tokens !== undefined && (!integer(usage.total_tokens) || inputTokens !== undefined &&
      outputTokens !== undefined && usage.total_tokens !== inputTokens + outputTokens)) ||
    (cached !== undefined && (!integer(cached) || inputTokens !== undefined && cached > inputTokens));
  const metering = !invalidUsage && inputTokens !== undefined && outputTokens !== undefined ? {
    inputTokens,
    outputTokens,
    ...(integer(usage.total_tokens) ? { totalTokens: usage.total_tokens } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  } : null;
  return { finish, usage: metering,
    ...(invalidUsage ? { usageError: 'INVALID_USAGE' } : {}),
    ...(metering === null && (inputTokens !== undefined || outputTokens !== undefined) ? { partialUsage: { inputTokens, outputTokens } } : {}),
  };
}

// 计量与响应接收独立处理，日志和 IPC 不接收未通过校验的消息字段。
export function apiResult(response, allowedTools, metadata = responseMetadata(response)) {
  const { choices } = response ?? {};
  const choice = choices?.[0];
  const raw = choice?.message;
  if (!Array.isArray(choices) || choices.length !== 1 || raw?.role !== 'assistant' || raw.content != null && typeof raw.content !== 'string' ||
      !['stop', 'length', 'tool_calls'].includes(choice.finish_reason)) throw new ExperimentError('INVALID_RESPONSE');
  const calls = raw.tool_calls ?? [];
  if (!Array.isArray(calls) || choice.finish_reason !== 'length' && (choice.finish_reason === 'tool_calls') !== Boolean(calls.length) ||
      calls.length > 0 && !allowedTools.length) throw new ExperimentError('INVALID_TOOL_CALLS');
  const seen = new Set();
  const allowed = new Set(allowedTools.map(tool => tool.function.name));
  const tool_calls = calls.map(call => {
    const name = call?.function?.name;
    const args = call?.function?.arguments;
    if (call?.type !== 'function' || typeof call.id !== 'string' || !/^\S{1,200}$/u.test(call.id) || seen.has(call.id) ||
        typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(name) || typeof args !== 'string') {
      throw new ExperimentError('INVALID_TOOL_CALL');
    }
    if (!allowed.has(name)) throw new ExperimentError('TOOL_NOT_ALLOWED');
    try { JSON.parse(args); } catch { throw new ExperimentError('INVALID_TOOL_ARGUMENTS'); }
    seen.add(call.id);
    return { id: call.id, type: 'function', function: { name, arguments: args } };
  });
  return {
    message: { role: 'assistant', content: raw.content ?? null,
      ...(choice.finish_reason === 'tool_calls' ? { tool_calls } : {}) },
    ...metadata,
  };
}

export function coreMessages(messages) {
  return messages.flatMap(({ role, content }) => {
    if (role === 'tool') return content.filter(block => block.type === 'tool-result').map(block => ({
      role, tool_call_id: block.callId,
      content: JSON.stringify(block.ok ? { ok: true, value: block.value } : { ok: false, error: block.error }),
    }));
    const body = content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (role !== 'assistant') return [{ role, content: body }];
    const tool_calls = content.filter(block => block.type === 'tool-call').map(block => ({
      id: block.callId, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.arguments ?? {}) },
    }));
    return [{ role, content: body || null, ...(tool_calls.length ? { tool_calls } : {}) }];
  });
}

export function coreOutput({ message, finish, usage }) {
  const calls = finish === 'tool_calls' ? message.tool_calls.map(call => ({
    callId: call.id, name: call.function.name, arguments: JSON.parse(call.function.arguments),
  })) : [];
  return {
    finishReason: finish === 'tool_calls' ? 'tool-calls' : finish,
    ...(message.content == null ? {} : { text: message.content }),
    ...(calls.length ? { calls } : {}),
    ...(usage ? { usage } : {}),
  };
}

export function openAiTools(definitions) {
  return definitions.map(({ name, description, parameters }) => ({
    type: 'function', function: { name, description, parameters },
  }));
}

export function makeOpenAiTransport({ endpoint, apiKey, model, thinkingDisabled = false, fetchImpl = fetch }) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new ExperimentError('INVALID_PROVIDER_CONFIG');
  }
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/chat/completions`;
  return async ({ messages, tools, maxTokens, signal }) => {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model, messages, ...(tools.length ? { tools, tool_choice: 'auto' } : {}), max_tokens: maxTokens,
          ...(thinkingDisabled ? { thinking: { type: 'disabled' } } : {}), stream: false,
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
      });
    } catch { throw new ExperimentError('PROVIDER_NETWORK'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ExperimentError(`PROVIDER_HTTP_${response.status}`);
    }
    try { return await response.json(); } catch { throw new ExperimentError('PROVIDER_INVALID_JSON'); }
  };
}

export function budgetRecord(existing = []) {
  const pending = new Map();
  const used = new Set();
  let spent = 0;
  for (const row of existing) {
    if (row.type === 'reserve' && typeof row.id === 'string' && integer(row.amount) && !used.has(row.id)) {
      pending.set(row.id, row.amount);
      used.add(row.id);
    } else if (row.type === 'settle' && pending.has(row.id) && integer(row.amount)) {
      if (row.violation === true || row.amount > pending.get(row.id)) throw new ExperimentError('PROVIDER_LIMIT_VIOLATION');
      pending.delete(row.id);
      spent += row.amount;
    } else throw new ExperimentError('INVALID_BUDGET_JOURNAL');
  }
  return { spent, pending, used };
}

export function createBudget({ cap, existing = [], append }) {
  const { pending, used, spent: alreadySpent } = budgetRecord(existing);
  let spent = alreadySpent;
  let reserved = [...pending.values()].reduce((sum, amount) => sum + amount, 0);
  let failed = false;
  let halted = false;
  let queue = Promise.resolve();
  function serialize(operation) {
    const next = queue.then(async () => {
      if (failed) throw new ExperimentError('BUDGET_JOURNAL_FAILED');
      return operation();
    });
    queue = next.catch(() => {});
    return next;
  }
  async function journal(row) {
    try { await append(row); } catch {
      failed = true;
      throw new ExperimentError('BUDGET_JOURNAL_FAILED');
    }
  }
  return {
    reserve(id, amount) {
      return serialize(async () => {
        if (halted) throw new ExperimentError('PROVIDER_LIMIT_VIOLATION');
        if (spent + reserved + amount > cap) throw new ExperimentError('SPEND_LIMIT');
        if (used.has(id)) throw new ExperimentError('DUPLICATE_RESERVATION');
        await journal({ type: 'reserve', id, amount });
        pending.set(id, amount);
        used.add(id);
        reserved += amount;
      });
    },
    settle(id, amount, violation = false) {
      if (violation) halted = true;
      return serialize(async () => {
        if (!pending.has(id)) throw new ExperimentError('UNKNOWN_RESERVATION');
        const reservation = pending.get(id);
        await journal({ type: 'settle', id, amount, ...(violation ? { violation: true } : {}) });
        pending.delete(id);
        reserved -= reservation;
        spent += amount;
        if (violation || amount > reservation) {
          halted = true;
          throw new ExperimentError('PROVIDER_LIMIT_VIOLATION');
        }
      });
    },
    snapshot() { return { cap, spent, reserved, pending: pending.size, ...(halted ? { halted } : {}) }; },
  };
}

// 缺用量或网络中断时按整个窗口及输出上限记账，阻止重跑时遗失可能的费用。
export function phaseCompleter({ key, transport, rates, budget, trace, signal, policy = limits, context }) {
  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let closingSent = false;
  let calibrationExceeded = false;
  return async ({ messages: originalMessages, tools: originalTools, purpose }) => {
    const calibrationModel = calibrationExceeded ? undefined : context?.model;
    const profile = calibrationExceeded ? undefined : context?.profile;
    const projected = compactContext(originalMessages, originalTools, calibrationModel, { ...context, profile });
    let messages = projected.messages;
    let tools = originalTools;
    let estimate = projected.after;
    let closingReason = null;
    const available = policy.input - inputTokens;
    const window = context ? rates.context - policy.output : Infinity;
    if (context?.enabled && !closingSent && purpose === 'main' && originalTools.length &&
        !projected.compactionBlocked && requests < policy.requests) {
      if (requests + 1 === policy.requests) closingReason = 'REQUEST_HEADROOM';
      else if (estimate.estimate > window) closingReason = 'CONTEXT_HEADROOM';
      else if (estimate.estimate * 2 > available) closingReason = 'INPUT_HEADROOM';
      if (closingReason) {
        messages = [...messages, { role: 'user', content: closePrompt }];
        tools = [];
        estimate = estimateInput(messages, tools, calibrationModel, profile);
      }
    }
    const inputGuard = estimate.estimate;
    const contextDetails = context ? {
      before: projected.before, after: estimate, compactedReads: projected.sources.length, sources: projected.sources,
      window, remainingStageInput: available, closingReason, calibrationExceeded,
      ...(projected.compactionBlocked ? { compactionBlocked: projected.compactionBlocked } : {}),
    } : undefined;
    const denied = signal?.aborted ? 'RUN_CANCELLED' : closingSent ? 'FINALIZATION_LIMIT' :
      requests >= policy.requests ? 'REQUEST_LIMIT' : projected.compactionBlocked ? 'CONTEXT_UNPAIRED_TOOLS' :
      inputGuard > window ? 'CONTEXT_WINDOW_LIMIT' : inputGuard > available ? 'INPUT_LIMIT' : null;
    if (denied) {
      await trace({ type: 'model_blocked', purpose, code: denied, messages, tools, inputGuard, inputTokens, outputTokens, context: contextDetails });
      throw new ExperimentError(denied);
    }
    const id = `${key}:${++requests}`;
    const reserve = rates.context * rates.input + policy.output * rates.output;
    try { await budget.reserve(id, reserve); } catch (error) {
      await trace({ type: 'model_blocked', purpose, code: error.code, messages, tools, inputGuard, inputTokens, outputTokens, context: contextDetails });
      throw error;
    }
    const start = performance.now();
    if (closingReason) closingSent = true;
    await trace({ type: 'model_request', id, purpose, messages, tools, maxTokens: policy.output, inputGuard, reserve,
      inputTokens, outputTokens, context: contextDetails, timestamp: new Date().toISOString() });
    let result;
    let validationError;
    let metadata = { finish: null, usage: null };
    try {
      const response = await transport({ messages, tools, maxTokens: policy.output, signal });
      metadata = responseMetadata(response);
      result = apiResult(response, tools, metadata);
    } catch (error) {
      validationError = error instanceof ExperimentError ? error.code : 'PROVIDER_ERROR';
    }
    const usage = metadata.usage;
    const softEstimateExceeded = Boolean(context && usage && usage.inputTokens > inputGuard);
    if (softEstimateExceeded) calibrationExceeded = true;
    const reported = usage ? usage.inputTokens * rates.input + usage.outputTokens * rates.output : null;
    const observed = usage ?? metadata.partialUsage;
    const violation = Boolean(observed && (observed.inputTokens > rates.context || observed.outputTokens > policy.output ||
      context && observed.inputTokens + observed.outputTokens > rates.context ||
      reported !== null && !integer(reported)));
    const amount = integer(reported) ? (violation ? Math.max(reported, reserve) : reported) : reserve;
    if (usage) {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
    } else inputTokens = policy.input;
    const failure = violation ? 'PROVIDER_LIMIT_VIOLATION' : metadata.usageError ?? validationError ?? (usage === null ? 'USAGE_MISSING'
      : inputTokens > policy.input ? 'INPUT_LIMIT_EXCEEDED' : null);
    await trace({ type: 'model_response', id, purpose, elapsedMs: performance.now() - start, ...metadata,
      ...(failure ? { error: failure, ...(validationError ? { validationError } : {}) } : { message: result.message }),
      amount, estimated: !usage || violation, inputTokens, outputTokens,
      ...(context ? { inputGuard, estimateError: usage ? usage.inputTokens - inputGuard : null, closingReason, softEstimateExceeded } : {}) });
    await budget.settle(id, amount, violation);
    if (failure) throw new ExperimentError(failure);
    return closingReason ? { ...result, closing: true } : result;
  };
}
