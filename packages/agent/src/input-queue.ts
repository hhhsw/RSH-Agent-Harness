import { randomUUID } from 'node:crypto';
import type { SteeringInput } from '@ah/core';

type InputKind = 'steer' | 'follow-up';
export interface QueuedInput {
  readonly id: string;
  readonly kind: InputKind;
  readonly text: string;
}

// 在回合进行中缓存引导和后续输入。引导必须等对应历史节点提交后才离开队列。
export class InputQueue {
  #pending: QueuedInput[] = [];
  #paused = false;

  enqueue(kind: InputKind, text: string): void {
    if (typeof text !== 'string' || !text.trim()) throw new TypeError('Queued input must not be blank');
    if (text.length > 8_000 || this.#pending.length >= 32) throw new RangeError('Queued input limit exceeded');
    this.#pending.push({ id: randomUUID(), kind, text });
  }

  snapshot(): readonly QueuedInput[] { return this.#pending.map(input => ({ ...input })); }

  steering(): readonly SteeringInput[] {
    if (this.#paused) return [];
    return this.#pending.filter(input => input.kind === 'steer').map(input => ({
      id: input.id,
      text: input.text,
      committed: () => { this.#pending = this.#pending.filter(entry => entry.id !== input.id); },
    }));
  }

  next(): QueuedInput | undefined {
    if (this.#paused || this.#pending[0]?.kind !== 'follow-up') return undefined;
    return this.#pending.shift();
  }

  finish(success: boolean): void {
    if (this.#pending.length && (!success || this.#pending.some(input => input.kind === 'steer'))) this.#paused = true;
  }

  pause(): void { if (this.#pending.length) this.#paused = true; }

  // 用户显式恢复后，未消费的引导作为新回合处理，保留原有顺序。
  resume(): void {
    this.#pending = this.#pending.map(input => ({ ...input, kind: 'follow-up' }));
    this.#paused = false;
  }
}
