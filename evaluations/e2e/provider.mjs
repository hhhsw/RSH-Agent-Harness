import { performance } from 'node:perf_hooks';

// 使用峰值未命中价格。记录现行价格来源，实际用量按提供方返回核算。
export const pricingSource = 'https://api-docs.deepseek.com/quick_start/pricing/';
export const deepseekModels = Object.freeze({
  'deepseek-flash': { input: 300, output: 1200, context: 1_048_576 },
  'deepseek-v4-pro': { input: 1320, output: 3960, context: 1_048_576 },
});
export const limits = Object.freeze({ requests: 12, output: 1200, input: 96_000, tools: 48, deadlineMs: 180_000 });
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

// 持久化和 IPC 均只通过明确的公开响应字段，避免记录提供方隐式推理和调试数据。
export function apiResult(response, allowedTools) {
  const { choices, usage } = response ?? {};
  const choice = choices?.[0];
  const raw = choice?.message;
  if (!Array.isArray(choices) || choices.length !== 1 || raw?.role !== 'assistant' || raw.content != null && typeof raw.content !== 'string' ||
      !['stop', 'length', 'tool_calls'].includes(choice.finish_reason)) throw new ExperimentError('INVALID_RESPONSE');
  const calls = raw.tool_calls ?? [];
  if (!Array.isArray(calls) || choice.finish_reason !== 'length' && (choice.finish_reason === 'tool_calls') !== Boolean(calls.length) ||
      calls.length > 0 && !allowedTools.length) throw new ExperimentError('INVALID_TOOL_CALLS');
  const seen = new Set();
  const tool_calls = calls.map(call => {
    const name = call?.function?.name;
    const args = call?.function?.arguments;
    if (call?.type !== 'function' || typeof call.id !== 'string' || !/^\S{1,200}$/u.test(call.id) || seen.has(call.id) ||
        typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(name) || typeof args !== 'string') {
      throw new ExperimentError('INVALID_TOOL_CALL');
    }
    try { JSON.parse(args); } catch { throw new ExperimentError('INVALID_TOOL_ARGUMENTS'); }
    seen.add(call.id);
    return { id: call.id, type: 'function', function: { name, arguments: args } };
  });
  const metering = integer(usage?.prompt_tokens) && integer(usage?.completion_tokens) ? {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    ...(integer(usage.total_tokens) ? { totalTokens: usage.total_tokens } : {}),
    ...(integer(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens) ? {
      cachedInputTokens: usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details.cached_tokens,
    } : {}),
  } : null;
  return {
    message: { role: 'assistant', content: raw.content ?? null, ...(tool_calls.length ? { tool_calls } : {}) },
    finish: choice.finish_reason,
    usage: metering,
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
    } else if (row.type === 'settle' && pending.has(row.id) && integer(row.amount) && row.amount <= pending.get(row.id)) {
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
        if (spent + reserved + amount > cap) throw new ExperimentError('SPEND_LIMIT');
        if (used.has(id)) throw new ExperimentError('DUPLICATE_RESERVATION');
        await journal({ type: 'reserve', id, amount });
        pending.set(id, amount);
        used.add(id);
        reserved += amount;
      });
    },
    settle(id, amount) {
      return serialize(async () => {
        if (!pending.has(id)) throw new ExperimentError('UNKNOWN_RESERVATION');
        const reservation = pending.get(id);
        await journal({ type: 'settle', id, amount });
        pending.delete(id);
        reserved -= reservation;
        spent += amount;
        if (amount > reservation) {
          failed = true;
          throw new ExperimentError('PROVIDER_USAGE_ABOVE_RESERVATION');
        }
      });
    },
    snapshot() { return { cap, spent, reserved, pending: pending.size }; },
  };
}

// 缺用量或网络中断时按整个窗口及输出上限记账，阻止重跑时遗失可能的费用。
export function phaseCompleter({ key, transport, rates, budget, trace, signal, policy = limits }) {
  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  return async ({ messages, tools, purpose }) => {
    const byteCount = Buffer.byteLength(JSON.stringify({ messages, tools }));
    // 提供方使用量是输入累计值的主来源。请求前以序列化字节数和固定开销保守约束下一次输入。
    const inputGuard = byteCount + 256;
    const denied = signal?.aborted ? 'RUN_CANCELLED' : requests >= policy.requests ? 'REQUEST_LIMIT' :
      inputTokens + inputGuard > policy.input ? 'INPUT_LIMIT' : null;
    if (denied) {
      await trace({ type: 'model_blocked', purpose, code: denied, messages, tools, inputGuard, inputTokens, outputTokens });
      throw new ExperimentError(denied);
    }
    const id = `${key}:${++requests}`;
    const reserve = rates.context * rates.input + policy.output * rates.output;
    try { await budget.reserve(id, reserve); } catch (error) {
      await trace({ type: 'model_blocked', purpose, code: error.code, messages, tools, inputGuard, inputTokens, outputTokens });
      throw error;
    }
    const start = performance.now();
    await trace({ type: 'model_request', id, purpose, messages, tools, maxTokens: policy.output, inputGuard, reserve,
      inputTokens, outputTokens, timestamp: new Date().toISOString() });
    let result;
    let failure;
    try {
      result = apiResult(await transport({ messages, tools, maxTokens: policy.output, signal }), tools);
    } catch (error) {
      failure = /^[A-Z0-9_]+$/u.test(error?.code ?? '') ? error.code : 'PROVIDER_ERROR';
    }
    const usage = result?.usage;
    const amount = usage ? usage.inputTokens * rates.input + usage.outputTokens * rates.output : reserve;
    if (usage) {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
    } else inputTokens = policy.input;
    await trace({ type: 'model_response', id, purpose, elapsedMs: performance.now() - start,
      ...(result ?? {}), ...(failure ? { error: failure } : {}), amount, estimated: !usage, inputTokens, outputTokens });
    await budget.settle(id, amount);
    if (failure) throw new ExperimentError(failure);
    if (!usage) throw new ExperimentError('USAGE_MISSING');
    if (usage.inputTokens > rates.context || usage.outputTokens > policy.output) throw new ExperimentError('PROVIDER_LIMIT_VIOLATION');
    return result;
  };
}
