import { ModelRequestError } from '../domain/errors';
import type { ModelOutput, ModelRequest, ModelStreamEvent } from '../domain/messages';
import type { LoopTurnInput, ModelEvent, ModelPort } from '../domain/ports';
import { guardedToolText, ToolTextGuard } from './tool-text-guard';

function guardOutput(output: ModelOutput): ModelOutput {
  if (output.text === undefined) return output;
  return { ...output, text: guardedToolText(output.text, output.finishReason === 'stop' || output.finishReason === 'tool-calls') };
}

// 将文本增量与最终结果合并为同一轮输出，取消竞速可解除对迟迟不返回的迭代器的等待。
async function collectStream(
  events: ReturnType<NonNullable<ModelPort['stream']>>,
  signal: AbortSignal | undefined,
  onText: (text: string) => void,
): Promise<ModelOutput> {
  const iterator = events[Symbol.asyncIterator]();
  const chunks: string[] = [];
  const safeChunks: string[] = [];
  const textGuard = new ToolTextGuard();
  let cancelNext: (() => void) | undefined;
  const onAbort = () => cancelNext?.();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (!signal?.aborted) {
      const next = await new Promise<IteratorResult<ModelStreamEvent> | 'aborted'>((resolve, reject) => {
        cancelNext = () => resolve('aborted');
        Promise.resolve(iterator.next()).then(resolve, reject);
      });
      if (next === 'aborted' || signal?.aborted) break;
      if (next.done) throw new ModelRequestError('PROTOCOL', 'model stream ended without a completion');
      const event = next.value;
      if (event.type === 'done') {
        if (!chunks.length) return guardOutput(event.output);
        const text = chunks.join('');
        if (event.output.text !== undefined && event.output.text !== text) {
          throw new ModelRequestError('PROTOCOL', 'model stream completion disagrees with its text deltas');
        }
        const tail = textGuard.finish(event.output.finishReason === 'stop' || event.output.finishReason === 'tool-calls');
        if (tail) onText(tail);
        return { ...event.output, text: safeChunks.join('') + tail };
      }
      if (event.type !== 'text_delta' || typeof event.text !== 'string') {
        throw new ModelRequestError('PROTOCOL', 'model stream returned an invalid event');
      }
      if (event.text) {
        chunks.push(event.text);
        const safeText = textGuard.push(event.text);
        if (safeText) {
          safeChunks.push(safeText);
          onText(safeText);
        }
      }
    }
    return { finishReason: 'cancelled' };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      // A custom generator may still be blocked in next(). Its teardown must not delay cancellation.
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    } catch {
      // The outcome was already determined by the stream or cancellation.
    }
  }
}

// 统一流式和非流式模型的回合校验及观测，只有经文本守卫处理的数据才进入输出。
export async function runModelRound(
  modelPort: ModelPort,
  request: ModelRequest & { model: string },
  input: LoopTurnInput,
  round: number,
  aborted: Promise<'aborted'>,
  attempt: 1 | 2 = 1,
  onStreamedText?: () => void,
): Promise<ModelOutput> {
  const base = { turnId: input.turnId, round, model: request.model, ...(attempt === 2 ? { attempt } : {}) };
  const observe = (event: ModelEvent) => {
    try {
      void Promise.resolve(input.onModelEvent?.(event)).catch(() => undefined);
    } catch {
      // An observer cannot affect model execution or session state.
    }
  };
  const stream = input.stream ? modelPort.stream : undefined;
  observe({ ...base, type: 'model_start', streaming: stream !== undefined });
  try {
    if (request.signal?.aborted) {
      observe({ ...base, type: 'model_end', finishReason: 'cancelled' });
      return { finishReason: 'cancelled' };
    }
    const response = stream
      ? await collectStream(stream.call(modelPort, request), request.signal, text => {
        onStreamedText?.();
        observe({ ...base, type: 'text_delta', text });
      })
      : await Promise.race([modelPort.complete(request), aborted]);
    if (response === 'aborted' || request.signal?.aborted) {
      observe({ ...base, type: 'model_end', finishReason: 'cancelled' });
      return { finishReason: 'cancelled' };
    }
    const output = stream ? response : guardOutput(response);
    observe({ ...base, type: 'model_end', finishReason: output.finishReason, usage: output.usage });
    return output;
  } catch (error) {
    if (request.signal?.aborted) {
      observe({ ...base, type: 'model_end', finishReason: 'cancelled' });
      return { finishReason: 'cancelled' };
    }
    const failure = error instanceof ModelRequestError
      ? { code: error.code, message: error.message }
      : { code: 'MODEL_ERROR', message: 'model request failed' };
    observe({ ...base, type: 'model_end', finishReason: 'error', error: failure });
    throw error;
  }
}
