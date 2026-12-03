import type {
  ConcurrencyLease,
  ConcurrencyScope,
  WorkflowConcurrencyManager,
} from '@inkibra/workflow-api/type-workflow-service';

export class InMemoryWorkflowConcurrencyManager implements WorkflowConcurrencyManager {
  private readonly counts = new Map<string, number>();

  async acquire(
    scopes: ConcurrencyScope[],
    _leaseMs: number,
  ): Promise<ConcurrencyLease | null> {
    const sorted = [...scopes].sort((left, right) => {
      const leftKey = `${left.kind}:${left.key}`;
      const rightKey = `${right.kind}:${right.key}`;
      return leftKey.localeCompare(rightKey);
    });
    for (const scope of sorted) {
      const key = `${scope.kind}:${scope.key}`;
      if ((this.counts.get(key) ?? 0) >= scope.maxActive) return null;
    }
    for (const scope of sorted) {
      const key = `${scope.kind}:${scope.key}`;
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    }

    let released = false;
    return {
      scopes: sorted,
      heartbeat: async () => {},
      release: async () => {
        if (released) return;
        released = true;
        for (const scope of sorted) {
          const key = `${scope.kind}:${scope.key}`;
          const next = (this.counts.get(key) ?? 1) - 1;
          if (next === 0) this.counts.delete(key);
          else this.counts.set(key, next);
        }
      },
    };
  }
}
