import type { ToolCall, ToolResult } from '../domain/messages';
import { canonicalDigest } from './json-digest';

export type ObserveTool = (call: ToolCall) => { arguments: unknown } | undefined;

export function observationIdentity(call: ToolCall, args: unknown, result: ToolResult | undefined) {
  if (!result || (!result.ok && /^(?:APPROVAL_|CANCELLED$)|OUTCOME_UNKNOWN$/u.test(result.error.code))) return undefined;
  try {
    return {
      key: canonicalDigest([call.name, args]),
      digest: canonicalDigest(result.ok ? [true, result.value] : [false, result.error]),
    };
  } catch {
    // An uncomparable result cannot establish that the evidence is unchanged.
    return undefined;
  }
}

const REMIND_AFTER = 3;
const STOP_AFTER_UNCHANGED_BATCHES = 4;

// 跨批次记录可比较只读观测的重复结果，异类操作可能改变证据，因此打断连续计数。
export class ToolProgress {
  readonly #reads = new Map<string, { digest: string; count: number }>();
  readonly #observe: ObserveTool;
  #unchangedBatches = 0;

  constructor(observe: ObserveTool) {
    this.#observe = observe;
  }

  reset(): void {
    this.#reads.clear();
    this.#unchangedBatches = 0;
  }

  observeBatch(calls: readonly ToolCall[], results: readonly ToolResult[]) {
    const reminders = new Set<string>();
    let unchanged = calls.length > 0;
    const observedThisBatch = new Set<string>();
    for (const [index, call] of calls.entries()) {
      const observation = this.#observe(call);
      if (!observation) {
        // A different tool may have changed the workspace or external evidence.
        this.reset();
        observedThisBatch.clear();
        reminders.clear();
        unchanged = false;
        continue;
      }
      const identity = observationIdentity(call, observation.arguments, results[index]);
      if (!identity) {
        unchanged = false;
        continue;
      }
      const { key, digest } = identity;
      const previous = this.#reads.get(key);
      if (previous?.digest !== digest) {
        this.#reads.set(key, { digest, count: 1 });
        unchanged = false;
      } else if (!observedThisBatch.has(key)) {
        const count = previous.count + 1;
        this.#reads.set(key, { digest, count });
        if (count === REMIND_AFTER) reminders.add(call.name);
      }
      observedThisBatch.add(key);
    }
    this.#unchangedBatches = unchanged ? this.#unchangedBatches + 1 : 0;
    return {
      stalled: this.#unchangedBatches >= STOP_AFTER_UNCHANGED_BATCHES,
      reminder: reminders.size === 0 ? undefined
        : 'Repeated calls to ' + [...reminders].join(', ') + ' returned unchanged results. '
          + 'Use those results and try a different action, or answer if there is enough evidence.',
    };
  }
}
