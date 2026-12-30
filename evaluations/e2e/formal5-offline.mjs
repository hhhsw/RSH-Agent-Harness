import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArguments, runFormal5Offline } from './run.mjs';
import { formal5Endpoint } from './formal5-safety.mjs';
import { ExperimentError, makeOpenAiTransport } from './provider.mjs';
import { formal5ScriptedStep } from './formal5-fixtures.mjs';

const model = 'deepseek-flash';
const placeholder = 'formal5-synthetic';

export function formal5OfflineTransport(step = formal5ScriptedStep) {
  let sequence = 0;
  return (request, { job, phase }) => makeOpenAiTransport({
    endpoint: formal5Endpoint, apiKey: placeholder, model, thinkingDisabled: true,
    fetchImpl: async (url, options) => {
      const { messages, tools = [], ...payload } = JSON.parse(options.body);
      if (url.href !== formal5Endpoint + '/chat/completions' || options.method !== 'POST' || options.redirect !== 'error' ||
          options.headers.authorization !== 'Bearer ' + placeholder || payload.model !== model || payload.stream !== false ||
          payload.thinking?.type !== 'disabled' || payload.max_tokens !== request.maxTokens ||
          (tools.length > 0 && payload.tool_choice !== 'auto')) {
        throw new ExperimentError('FORMAL5_WIRE_MISMATCH');
      }
      options.signal.throwIfAborted();
      const index = ++sequence;
      const value = await step({ task: job.task, phase, messages, tools });
      let message = typeof value === 'string' ? { role: 'assistant', content: value } : {
        role: 'assistant', content: null, tool_calls: value.map(({ name, arguments: args }, slot) => ({
          id: `sim-${index}-${slot}`, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) },
        })),
      };
      const prompt = Math.max(1, Math.ceil(Buffer.byteLength(options.body) / 5));
      const suggested = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(message)) / 5));
      const completion = Math.min(payload.max_tokens, suggested);
      let finish = message.tool_calls ? 'tool_calls' : 'stop';
      if (suggested > payload.max_tokens) {
        message = { role: 'assistant', content: null };
        finish = 'length';
      }
      return Response.json({ model, choices: [{ message, finish_reason: finish }], usage: {
        prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_cache_hit_tokens: 0,
      } });
    },
  })(request);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await runFormal5Offline(parseArguments(['--live', '--matrix', 'formal', '--protocol', '5', ...process.argv.slice(2)]),
      formal5OfflineTransport());
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    process.stderr.write((/^[A-Z0-9_]{1,96}$/u.test(error?.code ?? '') ? error.code : 'FORMAL5_OFFLINE_ERROR') + '\n');
    process.exitCode = 2;
  }
}
