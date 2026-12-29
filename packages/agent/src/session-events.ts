import { randomUUID } from 'node:crypto';
import type { AgentEvent, AgentEventCursor } from './agent-session';
import { AgentConfigError } from './config';

const REPLAY_LIMIT = 256;

type Listener = (event: AgentEvent) => unknown;
type Subscription = { pending: AgentEvent[]; draining: boolean };

// 为每个会话实例保留有限事件窗口。订阅先重放序号大于游标的事件，再按同一顺序接收实时事件。
export class SessionEvents {
  #streamId = randomUUID();
  #seq = 0;
  #retained: AgentEvent[] = [];
  #subscriptions = new Map<Listener, Subscription>();

  cursor(): AgentEventCursor { return { streamId: this.#streamId, seq: this.#seq }; }

  nextCursor(): AgentEventCursor {
    this.#seq++;
    return this.cursor();
  }

  subscribe(listener: Listener, after?: AgentEventCursor): () => void {
    const oldest = this.#retained[0]?.seq ?? this.#seq + 1;
    if (after && (after.streamId !== this.#streamId || !Number.isSafeInteger(after.seq) ||
      after.seq < oldest - 1 || after.seq > this.#seq)) {
      throw new AgentConfigError('Event cursor is unavailable. Read a fresh session snapshot and subscribe from its cursor.');
    }
    const current = this.#subscriptions.get(listener);
    if (!current) {
      const pending = after ? this.#retained.filter(event => event.seq > after.seq) : [];
      const subscription = { pending, draining: false };
      this.#subscriptions.set(listener, subscription);
      this.#drain(listener, subscription);
    }
    return () => { this.#subscriptions.delete(listener); };
  }

  publish(event: AgentEvent): void {
    const frame = structuredClone(event);
    this.#retained.push(frame);
    if (this.#retained.length > REPLAY_LIMIT) this.#retained.shift();
    const subscribers = [...this.#subscriptions];
    for (const [, subscription] of subscribers) subscription.pending.push(frame);
    for (const [listener, subscription] of subscribers) this.#drain(listener, subscription);
  }

  clear(): void { this.#subscriptions.clear(); }

  // 监听器可以同步触发新的通知；逐订阅排队确保新通知排在已存在的记录后面。
  #drain(listener: Listener, subscription: Subscription): void {
    if (subscription.draining) return;
    subscription.draining = true;
    try {
      while (subscription.pending.length && this.#subscriptions.get(listener) === subscription) {
        const frame = subscription.pending.shift()!;
        try {
          void Promise.resolve(listener(structuredClone(frame))).catch(() => undefined);
        } catch { /* A subscriber cannot interrupt the session or other subscribers. */ }
      }
    } finally {
      subscription.draining = false;
    }
  }
}
