import { performance } from 'node:perf_hooks';
import { planResearchExecution } from '../../packages/agent/dist/index.js';
import { ToolTextGuard } from '../../packages/core/dist/index.js';
import { attributeContext, closePrompt, compactContext, estimateInput, projectVersionedContext, researchStagePrompt } from './context.mjs';
import { adaptiveExecutionPrompt, createAdaptiveExecution } from './adaptive-execution.mjs';
import { observeAttempt, observeResponse } from './interventions.mjs';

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

export function responseMetadata(response) {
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

export function usageLimitExceeded(metadata, rates, maxTokens, contextBound) {
  const observed = metadata.usage ?? metadata.partialUsage;
  const reported = metadata.usage
    ? metadata.usage.inputTokens * rates.input + metadata.usage.outputTokens * rates.output : null;
  return Boolean(observed && (observed.inputTokens > rates.context || observed.outputTokens > maxTokens ||
    contextBound && observed.inputTokens + observed.outputTokens > rates.context || reported !== null && !integer(reported)));
}

// 计量与响应接收独立处理，日志和 IPC 不接收未通过校验的消息字段。
export function apiResult(response, allowedTools, metadata = responseMetadata(response), onRejectedTools) {
  const { choices } = response ?? {};
  const choice = choices?.[0];
  const raw = choice?.message;
  if (!Array.isArray(choices) || choices.length !== 1 || raw?.role !== 'assistant' || raw.content != null && typeof raw.content !== 'string' ||
      !['stop', 'length', 'tool_calls'].includes(choice.finish_reason)) throw new ExperimentError('INVALID_RESPONSE');
  const calls = raw.tool_calls ?? [];
  if (!Array.isArray(calls) || choice.finish_reason !== 'length' && (choice.finish_reason === 'tool_calls') !== Boolean(calls.length) ||
      calls.length > 0 && !allowedTools.length) {
    onRejectedTools?.(Array.isArray(calls) && calls.length ? calls.map(call => call?.function?.name) : null);
    throw new ExperimentError('INVALID_TOOL_CALLS');
  }
  const seen = new Set();
  const allowed = new Set(allowedTools.map(tool => tool.function.name));
  const tool_calls = calls.map(call => {
    const name = call?.function?.name;
    const args = call?.function?.arguments;
    if (call?.type !== 'function' || typeof call.id !== 'string' || !/^\S{1,200}$/u.test(call.id) || seen.has(call.id) ||
        typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(name) || typeof args !== 'string') {
      onRejectedTools?.([name]);
      throw new ExperimentError('INVALID_TOOL_CALL');
    }
    if (!allowed.has(name)) {
      onRejectedTools?.([name]);
      throw new ExperimentError('TOOL_NOT_ALLOWED');
    }
    try { JSON.parse(args); } catch {
      onRejectedTools?.([name]);
      throw new ExperimentError('INVALID_TOOL_ARGUMENTS');
    }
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

function fundedRepair(progress, budget, tools, repair, estimate, model, profile) {
  const initial = planResearchExecution(progress, budget, tools, true, repair);
  const work = initial.reserve.requests - 1;
  const anticipatedReceipts = [{ role: 'tool', tool_call_id: 'write', content: '{"ok":true,"value":{"path":"report.json","bytes":2048}}' }];
  if (repair.kind === 'program') anticipatedReceipts.push({ role: 'tool', tool_call_id: 'run',
    content: JSON.stringify({ ok: true, value: { stdout: repair.observedStdout ?? '', stderr: '' } }) });
  // Each response can grow the next request. Use the output cap and the latest observed stdout
  // as a sizing scenario. Actual provider usage and limits still govern each request.
  const increment = budget.maxOutput + estimateInput(anticipatedReceipts, [], model, profile).estimate;
  const inputGrowth = increment * work * (work + 1) / 2;
  const funded = planResearchExecution(progress, { ...budget, inputPerRequest: estimate.estimate }, tools, true, { ...repair, inputGrowth });
  if (!funded.blocked && estimate.estimate + (work - 1) * increment > budget.contextWindow - funded.maxOutput) {
    return { ...funded, blocked: 'CONTEXT_WINDOW_LIMIT' };
  }
  return funded;
}

// 缺用量或网络中断时按整个窗口及输出上限记账，阻止重跑时遗失可能的费用。
export function phaseCompleter({ key, transport, rates, budget, trace, signal, policy = limits, context, researchEnabled,
  observeInterventions = false, researchOptions, adaptiveFeatures }) {
  let requests = 0;
  let attempts = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let closingSent = false;
  let researchFinalSent = false;
  let researchToolRetry = false;
  let extraResearchRequests = 0;
  let contractRequestLimit = Infinity;
  let repairRequests = 0;
  let calibrationExceeded = false;
  const project = researchOptions?.contextProjection === 'versioned' && context?.enabled && context.store && context.history;
  const adapt = researchOptions?.adaptiveExecution === true && researchEnabled && adaptiveFeatures
    ? createAdaptiveExecution(adaptiveFeatures) : undefined;
  const deadline = researchEnabled ? performance.now() + policy.deadlineMs : Infinity;
  const timeLimit = researchEnabled ? AbortSignal.timeout(policy.deadlineMs) : undefined;
  const requestSignal = signal && timeLimit ? AbortSignal.any([signal, timeLimit]) : timeLimit ?? signal;
  const phaseAbortCode = () => signal?.aborted ? 'RUN_CANCELLED' :
    timeLimit && (timeLimit.aborted || performance.now() >= deadline) ? 'PHASE_TIME_LIMIT' : null;
  async function complete(input, retry, parent = null) {
    const attempt = observeInterventions ? ++attempts : null;
    const { messages: originalMessages, tools: originalTools, purpose, research } = input;
    const hasExtractionDeadline = Number.isSafeInteger(input.extractionDeadline);
    // The worker attaches this host-only deadline to restricted extraction calls.
    const privateExtraction = purpose === 'memory-extraction' && (hasExtractionDeadline || Boolean(researchOptions?.extractionValidation));
    const extractionDeadline = privateExtraction && hasExtractionDeadline ? input.extractionDeadline : undefined;
    const extractionTime = extractionDeadline === undefined ? undefined
      : AbortSignal.timeout(Math.max(0, Math.min(extractionDeadline - Date.now(), policy.deadlineMs)));
    const transportSignal = extractionTime && requestSignal
      ? AbortSignal.any([requestSignal, extractionTime]) : extractionTime ?? requestSignal;
    const abortCode = () => phaseAbortCode() ?? (extractionTime && (extractionTime.aborted || Date.now() >= extractionDeadline)
      ? 'MEMORY_EXTRACTION_TIMEOUT' : null);
    const calibrationModel = calibrationExceeded ? undefined : context?.model;
    const profile = calibrationExceeded ? undefined : context?.profile;
    const versioned = project && purpose !== 'memory-extraction';
    const reproject = tools => projectVersionedContext(originalMessages, tools, calibrationModel, { ...context, profile });
    const hasRead = tools => tools.some(tool => tool.function.name === 'read_file');
    let projected = versioned ? await reproject(originalTools)
      : compactContext(originalMessages, originalTools, calibrationModel, { ...context, profile });
    const guidanceKinds = new Map();
    let messages = projected.messages;
    let tools = originalTools;
    let estimate = projected.after;
    let closingReason = null;
    const available = policy.input - inputTokens;
    const availableOutput = researchEnabled ? (policy.stageOutput ?? policy.requests * policy.output) - outputTokens : policy.output;
    let maxTokens = Math.min(policy.output, availableOutput);
    let decision;
    let remainingBudget;
    let finalProjection = false;
    let memoryCorrection = false;
    let programHint;
    let window = context ? rates.context - maxTokens : Infinity;
    let adaptive;
    if (researchEnabled && research) {
      const cost = budget.snapshot();
      remainingBudget = {
        requests: Math.min(policy.requests - requests, contractRequestLimit - requests,
          research.rounds - extraResearchRequests - Number(Boolean(retry))),
        tools: research.tools,
        input: available, output: availableOutput, timeMs: Math.max(0, Math.floor(deadline - performance.now())),
        spend: cost.cap - cost.spent - cost.reserved, inputPerRequest: estimate.estimate,
        maxOutput: maxTokens, contextWindow: rates.context, inputRate: rates.input, outputRate: rates.output,
      };
      contractRequestLimit = Math.min(contractRequestLimit, requests + remainingBudget.requests);
      const select = () => {
        decision = planResearchExecution(research.progress, remainingBudget, originalTools.map(tool => tool.function.name),
          research.repairing, research.repair);
        tools = originalTools.filter(tool => decision.tools.includes(tool.function.name));
      };
      select();
      if (versioned && hasRead(originalTools) && !hasRead(tools)) {
        const fullEvidence = await reproject(tools);
        projected = { ...fullEvidence, before: projected.before };
        messages = projected.messages;
        // Charge the restored evidence against the same planning baseline. The next
        // selection may return read access, but never makes the restoration unsafe.
        estimate = estimateInput(messages, originalTools, calibrationModel, profile);
        remainingBudget.inputPerRequest = estimate.estimate;
        select();
        estimate = estimateInput(messages, tools, calibrationModel, profile);
      }
      if (!retry && research.memoryCorrection && decision.stage === 'final' && repairRequests < 3
        && remainingBudget.requests >= 2 && remainingBudget.timeMs >= 5_000) {
        const write = originalTools.filter(tool => tool.function.name === 'write_file');
        const hint = { role: 'user', content: research.memoryCorrection };
        const advisoryMessages = [...messages, hint];
        const advisoryEstimate = estimateInput(advisoryMessages, write, calibrationModel, profile);
        const advisoryPlan = planResearchExecution({ ...research.progress, ready: false, needsReport: true },
          { ...remainingBudget, inputPerRequest: advisoryEstimate.estimate }, write.map(tool => tool.function.name), true);
        // Leave the normal closing opportunity available and keep all hard guards in force.
        const reserve = 2 * rates.context * rates.input + (advisoryPlan.maxOutput + advisoryPlan.finalOutput) * rates.output;
        if (!advisoryPlan.blocked && advisoryEstimate.estimate <= rates.context - advisoryPlan.maxOutput
          && advisoryEstimate.estimate * 2 + advisoryPlan.maxOutput * 2 <= available
          && advisoryPlan.maxOutput + advisoryPlan.finalOutput <= availableOutput && reserve <= remainingBudget.spend) {
          memoryCorrection = true;
          decision = advisoryPlan;
          tools = write;
          messages = advisoryMessages;
          estimate = advisoryEstimate;
          guidanceKinds.set(hint, 'correction');
        }
      }
      maxTokens = decision.maxOutput;
      if (!memoryCorrection && (decision.stage !== 'execution' || retry)) {
        const guidance = { role: 'user', content: researchStagePrompt(research.progress, decision.stage, decision.tools, retry) };
        guidanceKinds.set(guidance, research.repairing || retry ? 'correction' : 'stageGuidance');
        messages = [...messages, guidance];
        estimate = estimateInput(messages, tools, calibrationModel, profile);
        if (decision.stage === 'final' && !projected.compactionBlocked &&
            (retry === 'final' || estimate.estimate > Math.min(available, rates.context - maxTokens))) {
          // The host has verified the artifacts. This last request only needs their paths and task goal.
          const final = { role: 'user', content: research.progress.goal + '\n\n' + guidance.content };
          guidanceKinds.set(final, guidanceKinds.get(guidance));
          messages = [...originalMessages.filter(message => message.role === 'system').slice(0, 1), final];
          estimate = estimateInput(messages, tools, calibrationModel, profile);
          finalProjection = true;
        }
      }
      window = rates.context - maxTokens;
      if (adapt) {
        const pressure = ['warning', 'delivery'].includes(decision.stage) && (
          decision.exploration.requests <= 1 || decision.exploration.input < estimate.estimate ||
          decision.exploration.output < maxTokens || decision.exploration.timeMs < 10_000 ||
          decision.exploration.spend < estimate.estimate * rates.input + maxTokens * rates.output ||
          remainingBudget.inputPerRequest * 2 > remainingBudget.contextWindow);
        adaptive = adapt({ repairing: research.repairing, retry, pressure, toolFailure: context?.history?.toolFailure,
          sourceChanged: context?.history?.sourceChanged });
        const advisory = adaptiveExecutionPrompt(adaptive, research.progress);
        // An optional advisory must leave the modeled delivery reserve intact.
        if (advisory && decision.stage === 'execution' && !decision.blocked) {
          const hint = { role: 'user', content: advisory };
          const next = [...messages, hint];
          const proposed = estimateInput(next, tools, calibrationModel, profile);
          if (proposed.estimate <= window && proposed.estimate * decision.reserve.requests <= available) {
            guidanceKinds.set(hint, 'stageGuidance');
            messages = next;
            estimate = proposed;
            adaptive.guidance = 'added';
          } else adaptive.guidance = 'headroom';
        }
      }
      if (research.programHint && !retry && !memoryCorrection && !decision.blocked && decision.stage !== 'final') {
        const original = originalMessages[research.programHint.index];
        const index = messages.lastIndexOf(original);
        if (index >= 0) {
          const next = messages.with(index, { ...original,
            content: JSON.stringify({ ...JSON.parse(original.content), programHint: research.programHint.text }) });
          const proposed = estimateInput(next, tools, calibrationModel, profile);
          const observedStdout = JSON.parse(original.content).value?.stdout;
          const repairPlan = fundedRepair(research.progress, remainingBudget, decision.tools,
            { kind: 'program', orderedToolBatches: true, observedStdout }, proposed, calibrationModel, profile);
          // The hint must leave room for a program rewrite, a report write and a normal final response.
          if (repairPlan.blocked) programHint = repairPlan.blocked;
          else if (proposed.estimate > window) programHint = 'CONTEXT_WINDOW_LIMIT';
          else {
            messages = next;
            estimate = proposed;
            programHint = 'added';
          }
        }
      }
      if (research.repair) {
        const funded = fundedRepair(research.progress, remainingBudget, originalTools.map(tool => tool.function.name),
          research.repair, estimate, calibrationModel, profile);
        decision = { ...decision, reserve: funded.reserve, exploration: funded.exploration,
          blocked: decision.blocked ?? funded.blocked };
      }
    } else if (!researchEnabled && context?.enabled && !closingSent && purpose === 'main' && originalTools.length &&
        !projected.compactionBlocked && requests < policy.requests) {
      if (requests + 1 === policy.requests) closingReason = 'REQUEST_HEADROOM';
      else if (estimate.estimate > window) closingReason = 'CONTEXT_HEADROOM';
      else if (estimate.estimate * 2 > available) closingReason = 'INPUT_HEADROOM';
      if (closingReason) {
        const guidance = { role: 'user', content: closePrompt };
        guidanceKinds.set(guidance, 'stageGuidance');
        tools = [];
        if (versioned && hasRead(originalTools)) {
          const fullEvidence = await reproject(tools);
          projected = { ...fullEvidence, before: projected.before };
          messages = projected.messages;
        }
        messages = [...messages, guidance];
        estimate = estimateInput(messages, tools, calibrationModel, profile);
      }
    }
    const inputGuard = estimate.estimate;
    const attribution = context?.attribution ? attributeContext(messages, tools, estimate, {
      prompts: context.history?.prompts, guidance: guidanceKinds, purpose,
    }) : undefined;
    const contextDetails = context ? {
      before: projected.before, after: estimate, compactedReads: finalProjection ? 0 : projected.sources.length,
      sources: finalProjection ? [] : projected.sources,
      window, remainingStageInput: available, closingReason, calibrationExceeded,
      ...(finalProjection ? { finalProjection } : {}),
      ...(attribution ? { attribution } : {}),
      ...(project && purpose !== 'memory-extraction' ? { projection: {
        version: 1, missingTrustedReceipts: projected.unavailable ?? 0, storageErrors: projected.storageErrors ?? 0,
      } } : {}),
      ...(projected.compactionBlocked ? { compactionBlocked: projected.compactionBlocked } : {}),
    } : undefined;
    let execution;
    if (decision) {
      const { stage, tools, reserve, exploration, blocked, maxOutput } = decision;
      execution = { stage, tools, reserve, exploration, blocked, maxOutput, progress: research.progress, remaining: remainingBudget,
        ...(retry ? { retry } : {}), ...(adaptive ? { adaptive } : {}), ...(memoryCorrection && { memoryCorrection: true }),
        ...(research.repair && { deliveryRepair: research.repair.kind }),
        ...(programHint && { programHint }) };
    }
    const observationCost = observeInterventions && !remainingBudget ? budget.snapshot() : undefined;
    const remainingRequests = Math.min(policy.requests, contractRequestLimit) - requests;
    const observation = (error, request, reserve) => {
      if (!observeInterventions) return {};
      const remaining = remainingBudget ?? { requests: remainingRequests,
        input: available, output: researchEnabled ? availableOutput : null, timeMs: researchEnabled ? Math.max(0, Math.floor(deadline - performance.now())) : null,
        spend: observationCost.cap - observationCost.spent - observationCost.reserved };
      return { intervention: observeAttempt({ attempt, parent, request, retry, decision: decision && { ...decision,
        progress: research.progress, repairing: research.repairing }, remaining, closingReason,
        originalTools, tools, error, maxTokens, inputGuard, reserve }) };
    };
    const denied = abortCode() ?? (closingSent ? 'FINALIZATION_LIMIT' :
      researchFinalSent && research && retry !== 'final' ? 'FINALIZATION_LIMIT' :
      requests >= policy.requests ? 'REQUEST_LIMIT' : projected.compactionBlocked ? 'CONTEXT_UNPAIRED_TOOLS' :
      requests >= contractRequestLimit ? 'DELIVERY_REQUEST_LIMIT' :
      decision?.blocked ? decision.blocked : maxTokens <= 0 ? 'OUTPUT_LIMIT' :
      decision?.stage === 'acceptance' && repairRequests >= 3 ? 'DELIVERY_REPAIR_LIMIT' :
      inputGuard > window ? 'CONTEXT_WINDOW_LIMIT' : inputGuard > available ? 'INPUT_LIMIT' : null);
    if (denied) {
      await trace({ type: 'model_blocked', purpose, code: denied, ...(privateExtraction ? { extractionContent: 'withheld' } : { messages }),
        tools, inputGuard, inputTokens, outputTokens, context: contextDetails, execution,
        ...observation(denied, null, null) });
      throw new ExperimentError(denied);
    }
    const id = `${key}:${++requests}`;
    const request = requests;
    const reserve = rates.context * rates.input + maxTokens * rates.output;
    try { await budget.reserve(id, reserve); } catch (error) {
      await trace({ type: 'model_blocked', purpose, code: error.code, ...(privateExtraction ? { extractionContent: 'withheld' } : { messages }),
        tools, inputGuard, inputTokens, outputTokens, context: contextDetails, execution,
        ...observation(error.code, request, null) });
      throw error;
    }
    const start = performance.now();
    // A provider retry consumes a request but does not advance the SDK model round.
    if (retry) extraResearchRequests++;
    if (closingReason) closingSent = true;
    if (decision?.stage === 'final') researchFinalSent = true;
    if (decision?.stage === 'acceptance') repairRequests++;
    const memoryValue = context?.observeMemory?.(messages, purpose);
    await trace({ type: 'model_request', id, purpose, ...(privateExtraction ? { extractionContent: 'withheld' } : { messages }),
      tools, maxTokens, inputGuard, reserve,
      ...(memoryValue && { memoryValue }),
      inputTokens, outputTokens, context: contextDetails, execution, ...observation(null, request, reserve), timestamp: new Date().toISOString() });
    let result;
    let validationError;
    let rejectedTools = null;
    let transportStarted = false;
    let metadata = { finish: null, usage: null };
    try {
      const beforeSend = abortCode();
      if (beforeSend) throw new ExperimentError(beforeSend);
      transportStarted = true;
      const response = await transport({ messages, tools, maxTokens, signal: transportSignal });
      metadata = responseMetadata(response);
      const afterResponse = (researchEnabled || extractionTime) && abortCode();
      if (afterResponse) throw new ExperimentError(afterResponse);
      result = apiResult(response, tools, metadata, observeInterventions ? names => { rejectedTools = names; } : undefined);
      if (observeInterventions) rejectedTools = [];
      if (memoryCorrection && (result.message.tool_calls?.length > 1 || result.finish === 'length'
        || result.finish === 'stop' && !result.message.content?.trim())) {
        throw new ExperimentError('MEMORY_CITATION_RESPONSE_DENIED');
      }
      if (decision?.stage === 'final' || memoryCorrection && result.finish === 'stop') {
        const guard = new ToolTextGuard();
        try {
          guard.push(result.message.content ?? '');
          guard.finish(result.finish === 'stop');
        } catch {
          throw new ExperimentError('PROTOCOL');
        }
      }
    } catch (error) {
      validationError = abortCode() ?? (error instanceof ExperimentError ? error.code : 'PROVIDER_ERROR');
    }
    const usage = metadata.usage;
    const softEstimateExceeded = Boolean(context && usage && usage.inputTokens > inputGuard);
    if (softEstimateExceeded) calibrationExceeded = true;
    const reported = usage ? usage.inputTokens * rates.input + usage.outputTokens * rates.output : null;
    const violation = usageLimitExceeded(metadata, rates, maxTokens, Boolean(context));
    const amount = integer(reported) ? (violation ? Math.max(reported, reserve) : reported) : reserve;
    if (usage) {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
    } else inputTokens = policy.input;
    const failure = violation ? 'PROVIDER_LIMIT_VIOLATION' : metadata.usageError ?? validationError ?? (usage === null ? 'USAGE_MISSING'
      : inputTokens > policy.input ? 'INPUT_LIMIT_EXCEEDED' : null);
    const elapsedMs = performance.now() - start;
    await trace({ type: 'model_response', id, purpose, elapsedMs, ...metadata,
      ...(privateExtraction && { extractionContent: 'withheld' }),
      ...(failure ? { error: failure, ...(validationError ? { validationError } : {}) }
        : privateExtraction ? {} : { message: result.message }),
      amount, estimated: !usage || violation, inputTokens, outputTokens,
      ...(observeInterventions ? { intervention: observeResponse({ request, failure, validationError, finish: metadata.finish,
        transportStarted,
        candidate: !result ? null : result.finish === 'tool_calls' ? 'tool-calls' : result.finish === 'length' ? 'truncated' :
          result.message.content?.trim() ? 'nonempty' : 'empty', rejectedTools, amount, estimated: !usage || violation, elapsedMs, usage }) } : {}),
      ...(context ? { inputGuard, estimateError: usage ? usage.inputTokens - inputGuard : null, closingReason, softEstimateExceeded } : {}),
      ...(attribution ? { contextUsage: { measuredInputTokens: usage?.inputTokens ?? null, estimatedInputTokens: inputGuard } } : {}) });
    await budget.settle(id, amount, violation);
    const afterSettlement = (researchEnabled || extractionTime) && abortCode();
    if (afterSettlement) throw new ExperimentError(afterSettlement);
    const hasRetryBudget = decision && usage && !violation && !metadata.usageError && inputTokens < policy.input &&
      !abortCode() && requests < policy.requests && remainingBudget.requests > 1;
    if (!retry && hasRetryBudget) {
      if (memoryCorrection && ['MEMORY_CITATION_RESPONSE_DENIED', 'PROTOCOL', 'INVALID_RESPONSE', 'INVALID_TOOL_CALLS',
        'INVALID_TOOL_CALL', 'INVALID_TOOL_ARGUMENTS', 'TOOL_NOT_ALLOWED'].includes(failure)) {
        return complete(input, 'citation-final', attempt);
      }
      if (decision.stage === 'final' && (failure === 'PROTOCOL' || failure === 'INVALID_TOOL_CALLS' ||
          !failure && (result.finish === 'length' || !result.message.content?.trim()))) {
        return complete(input, 'final', attempt);
      }
      if (decision.stage !== 'final' && !researchToolRetry && failure === 'TOOL_NOT_ALLOWED') {
        researchToolRetry = true;
        return complete(input, 'tool', attempt);
      }
    }
    if (failure) throw new ExperimentError(failure);
    if (observeInterventions) result.interventionRequest = request;
    return decision ? { ...result, execution: { stage: decision.stage, tools: decision.tools, ...(adaptive ? { adaptive } : {}),
      ...(research.repair && { deliveryRepair: research.repair.kind }) },
      ...(memoryCorrection && { memoryCorrection: true }),
      ...(decision.stage === 'final' ? { closing: true } : {}) } : closingReason ? { ...result, closing: true } : result;
  }
  return input => complete(input);
}
