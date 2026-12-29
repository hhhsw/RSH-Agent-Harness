export interface ScheduleExecution {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface ScheduleOptions<T> {
  readonly id: string;
  /** Unix epoch milliseconds. The host supplies the same time base to tick. */
  readonly dueAt: number;
  /** Host-owned operation. It must apply its usual authorization and reject failures. */
  readonly run: (execution: ScheduleExecution) => Promise<T>;
}

export type ScheduleState<T> =
  | { readonly status: 'pending' | 'running' | 'cancelling' | 'cancelled' }
  | { readonly status: 'completed'; readonly value: T }
  | { readonly status: 'failed'; readonly cause: unknown };

function validateTime(time: number): void {
  if (!Number.isSafeInteger(time)) throw new RangeError('Schedule time must be an integer in epoch milliseconds');
}

/** In-memory one-shot schedule. The host controls when to tick and which authorized operation to register. */
// 单次调度由宿主时钟触发；运行中的取消只发信号，回执由原操作结算后确定。
export class Schedule<T> {
  readonly #id: string;
  readonly #dueAt: number;
  readonly #run: ScheduleOptions<T>['run'];
  readonly #controller = new AbortController();
  #state: ScheduleState<T> = Object.freeze({ status: 'pending' });
  #execution?: Promise<ScheduleState<T>>;

  constructor(options: ScheduleOptions<T>) {
    if (typeof options.id !== 'string' || !options.id.trim()) throw new TypeError('Schedule id must not be blank');
    if (typeof options.run !== 'function') throw new TypeError('Schedule run must be a function');
    validateTime(options.dueAt);
    this.#id = options.id;
    this.#dueAt = options.dueAt;
    this.#run = options.run;
  }

  get state(): ScheduleState<T> { return this.#state; }

  /** Concurrent ticks observe the same execution. A terminal outcome is retained for this instance. */
  tick(now: number): Promise<ScheduleState<T>> {
    validateTime(now);
    if (this.#execution) return this.#execution;
    if (this.#state.status !== 'pending' || now < this.#dueAt) return Promise.resolve(this.#state);

    this.#state = Object.freeze({ status: 'running' });
    this.#execution = Promise.resolve().then(async () => {
      const { signal } = this.#controller;
      let result: ScheduleState<T>;
      try {
        signal.throwIfAborted();
        result = { status: 'completed', value: await this.#run({ id: this.#id, signal }) };
      } catch (cause) {
        result = { status: 'failed', cause };
      }
      this.#state = Object.freeze(signal.aborted ? { status: 'cancelled' } : result);
      return this.#state;
    });
    return this.#execution;
  }

  /** Requests cooperative cancellation. A running operation settles before its final receipt is returned. */
  cancel(): ScheduleState<T> {
    if (this.#state.status === 'pending') this.#state = Object.freeze({ status: 'cancelled' });
    if (this.#state.status === 'running') {
      this.#state = Object.freeze({ status: 'cancelling' });
      this.#controller.abort();
    }
    return this.#state;
  }
}
