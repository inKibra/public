/// <reference types="@cloudflare/workers-types" />

export type DurableObjectQuarantineMarker<TReason> = Readonly<{
  id: string;
  timestamp: string;
  operation: string;
  reason: TReason;
}>;

const STORAGE_KEY = 'denzel:durable-object-quarantine';

/**
 * Platform lifecycle only. The application owns admission responses, reason
 * validation, transaction draining, logging, and authorization of reset.
 */
export class DurableObjectQuarantine<TReason> {
  private marker: DurableObjectQuarantineMarker<TReason> | undefined;
  private persisted = false;
  private persistence: Promise<void> | undefined;
  private readonly storage: DurableObjectStorage;
  readonly ready: Promise<void>;

  constructor(private readonly state: DurableObjectState) {
    this.storage = state.storage;
    this.ready = this.storage
      .get<DurableObjectQuarantineMarker<TReason>>(STORAGE_KEY)
      .then((stored) => {
        // A concurrently latched failure must not be cleared by an absent marker.
        if (stored !== undefined) {
          this.marker ??= stored;
          this.persisted = true;
        }
      });
  }

  get current(): DurableObjectQuarantineMarker<TReason> | undefined {
    return this.marker;
  }

  get isPersisted(): boolean {
    return this.persisted;
  }

  /** Synchronous: all in-flight admission guards observe shutdown immediately. */
  trip(operation: string, reason: TReason): boolean {
    if (this.marker !== undefined) return false;
    this.marker = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      operation,
      reason,
    };
    return true;
  }

  /**
   * Called outside the application transaction. Draining must roll back and
   * await every admitted application transaction before writing native storage:
   * storage.put inside that transaction would roll the quarantine back too.
   */
  async persist(drain: () => Promise<void>): Promise<void> {
    await this.ready;
    if (this.marker === undefined) return;
    if (this.persistence !== undefined) return this.persistence;
    const marker = this.marker;
    this.persistence = (async () => {
      await drain();
      await this.storage.put(STORAGE_KEY, marker);
      await this.storage.deleteAlarm();
      await this.storage.sync();
      this.persisted = true;
    })();
    return this.persistence;
  }

  /** Persist first; abort then stops pending callbacks and native WebSockets. */
  async shutdown(drain: () => Promise<void>): Promise<void> {
    await this.persist(drain);
    if (this.marker !== undefined) {
      this.state.abort(
        `Durable Object read quarantine: ${JSON.stringify(this.marker)}`,
      );
    }
  }

  /** Authorization and resetting application runtime state belong to the host. */
  async reset(): Promise<void> {
    await this.clear();
    this.abort();
  }

  /**
   * Clears the persisted incident without restarting the object yet; call
   * `abort` once the reset has been answered, so the application runtime
   * starts fresh on the next request.
   */
  async clear(): Promise<void> {
    await this.ready;
    await this.persistence;
    await this.storage.deleteAlarm();
    await this.storage.delete(STORAGE_KEY);
    await this.storage.sync();
    this.marker = undefined;
    this.persisted = false;
    this.persistence = undefined;
  }

  abort(): void {
    this.state.abort('Authorized read-safety quarantine reset');
  }
}
