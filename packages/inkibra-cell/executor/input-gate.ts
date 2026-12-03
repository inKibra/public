// The executor's input gate: when application code may run, and for which
// invocation. Durable Objects' semantics, for a Cell:
//
// - **Events interleave only at real I/O.** Everything that resumes
//   application code (a new invocation, the reply to a mediated fetch or a
//   cell call, a timer) is a delivery. Deliveries run one at a time, and the
//   next waits until the microtasks the last one started have drained. So an
//   invocation runs, uninterrupted by any other, until it awaits the host
//   (or finishes), as on a Durable Object, whose isolate admits the next
//   event only when it is idle.
// - **The gate stays closed across a storage transaction.** While a
//   transaction is open on the cell's connection, only deliveries for the
//   invocation that opened it run; every other one waits until it commits
//   or rolls back. No other invocation can read its uncommitted rows or
//   write into it, even when the transaction awaits a fetch.
// - **Serial mode** (`interleave: false`) is spike 2–5's executor: a new
//   invocation is delivered only once the previous one has finished.

/** An invocation id, or `null` for runtime work outside any invocation (activation). */
export type Invocation = number | null;

type Delivery = { invocation: Invocation; invoke: boolean; run: () => void };

export type GateStats = {
  delivered: number;
  /** Deliveries that waited behind another invocation's open transaction. */
  heldForTransaction: number;
  /** Invocations in flight at once, at most. */
  maxInFlight: number;
  inFlight: number;
  /** Statements refused because another invocation held a transaction (must stay 0). */
  refusedStatements: number;
  /**
   * Invocations that answered while work they started still held a
   * transaction (it keeps the gate until it closes).
   */
  transactionsOutlivingInvocation: number;
};

/**
 * Spike 10: what each delivery costs, for a process holding several cells.
 * A delivery runs synchronously and then drains its microtasks; the meter
 * sees both, as wall time on the process's one JavaScript thread, and the
 * heap growth across them (allocation, not retention: collections can
 * shrink the heap inside an unrelated delivery, and are not charged).
 */
export type GateMeter = {
  now(): number;
  heap(): number;
  started(): void;
  finished(ms: number, allocated: number): void;
};

export class InputGate {
  /** Spike 10: at most this fraction of each second for this gate's deliveries (`undefined`: unlimited). */
  #cap: number | undefined = undefined;
  #windowStart = 0;
  #windowUsed = 0;
  #resumeScheduled = false;
  meter: GateMeter | undefined = undefined;
  /** Platform timer for a throttled gate's next window. */
  later: (run: () => void, ms: number) => void = (run, ms) => {
    setTimeout(run, ms);
  };

  readonly #queue: Delivery[] = [];
  #delivering = false;
  /** The invocation holding an open transaction; `undefined` while none is open. */
  #holder: Invocation | undefined = undefined;
  /** `blockConcurrencyWhile`: how many are open, and the invocation they belong to. */
  #blocks = 0;
  #blocker: Invocation | undefined = undefined;
  readonly #inFlight = new Set<number>();
  readonly #held = new WeakSet<Delivery>();
  readonly stats: GateStats = {
    delivered: 0,
    heldForTransaction: 0,
    maxInFlight: 0,
    inFlight: 0,
    refusedStatements: 0,
    transactionsOutlivingInvocation: 0,
  };

  constructor(
    readonly interleave: boolean,
    /** Runs after the current macrotask's microtasks drain. */
    private readonly afterMicrotasks: (run: () => void) => void,
  ) {}

  /** Spike 10: limits this gate's deliveries to `cap` of each second (the host's throttle). */
  throttle(cap: number | undefined): void {
    this.#cap = cap;
    if (cap === undefined) this.#pump();
  }

  get throttled(): number | undefined {
    return this.#cap;
  }

  /** Whether a throttled gate has used its share of the current second; schedules the next window. */
  #overBudget(): boolean {
    if (this.#cap === undefined || this.meter === undefined) return false;
    const now = this.meter.now();
    if (now - this.#windowStart >= 1000) {
      this.#windowStart = now;
      this.#windowUsed = 0;
    }
    if (this.#windowUsed < this.#cap * 1000) return false;
    if (!this.#resumeScheduled) {
      this.#resumeScheduled = true;
      this.later(
        () => {
          this.#resumeScheduled = false;
          this.#pump();
        },
        Math.max(1, this.#windowStart + 1000 - now),
      );
    }
    return true;
  }

  /** The invocation holding the open transaction, if one is open. */
  holder(): Invocation | undefined {
    return this.#holder;
  }

  /** What waits and why (diagnostics: a delivery held behind a transaction for long). */
  snapshot() {
    return {
      holder: this.#holder,
      blocker: this.#blocker,
      inFlight: [...this.#inFlight],
      queued: this.#queue.map((item) => ({
        invocation: item.invocation,
        invoke: item.invoke,
      })),
    };
  }

  /** Queues something that resumes application code. */
  deliver(invocation: Invocation, run: () => void, invoke = false): void {
    this.#queue.push({ invocation, invoke, run });
    this.#pump();
  }

  started(invocation: number): void {
    this.#inFlight.add(invocation);
    this.stats.inFlight = this.#inFlight.size;
    this.stats.maxInFlight = Math.max(
      this.stats.maxInFlight,
      this.#inFlight.size,
    );
  }

  finished(invocation: number): void {
    this.#inFlight.delete(invocation);
    this.stats.inFlight = this.#inFlight.size;
    this.#pump();
  }

  transactionOpened(invocation: Invocation): void {
    this.#holder = invocation;
  }

  transactionClosed(): void {
    this.#holder = undefined;
    this.#pump();
  }

  /**
   * `blockConcurrencyWhile`: until `unblock`, only deliveries for
   * `invocation` run (as for a transaction, but held across any await).
   */
  block(invocation: Invocation): void {
    if (this.#blocks === 0) this.#blocker = invocation;
    this.#blocks += 1;
  }

  unblock(): void {
    this.#blocks = Math.max(0, this.#blocks - 1);
    if (this.#blocks === 0) {
      this.#blocker = undefined;
      this.#pump();
    }
  }

  #deliverable(item: Delivery): boolean {
    if (this.#blocker !== undefined && item.invocation !== this.#blocker)
      return false;
    if (this.#holder !== undefined) return item.invocation === this.#holder;
    if (item.invoke && !this.interleave) return this.#inFlight.size === 0;
    return true;
  }

  #pump(): void {
    if (this.#delivering) return;
    if (this.#queue.length > 0 && this.#overBudget()) return;
    const index = this.#queue.findIndex((item) => this.#deliverable(item));
    if (index < 0) {
      if (this.#holder !== undefined)
        for (const item of this.#queue)
          if (!this.#held.has(item)) {
            this.#held.add(item);
            this.stats.heldForTransaction += 1;
          }
      return;
    }
    const [item] = this.#queue.splice(index, 1);
    if (item === undefined) return;
    this.#delivering = true;
    this.stats.delivered += 1;
    const meter = this.meter;
    const t0 = meter?.now() ?? 0;
    const h0 = meter?.heap() ?? 0;
    meter?.started();
    try {
      item.run();
    } finally {
      this.afterMicrotasks(() => {
        if (meter !== undefined) {
          const ms = meter.now() - t0;
          this.#windowUsed += ms;
          meter.finished(ms, Math.max(0, meter.heap() - h0));
        }
        this.#delivering = false;
        this.#pump();
      });
    }
  }
}
