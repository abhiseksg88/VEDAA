// lib/agent-pool.ts
//
// Async semaphore for bounded agent concurrency. The strategy doc names
// "worker pool" but the actual constraint is concurrent Anthropic API calls,
// not CPU. A semaphore is the right shape — simpler, no thread isolation
// overhead, trivially portable to Cloud Run Jobs in Phase 2 where each Job
// = one slot.
//
// Usage:
//   const pool = new AgentPool({ maxConcurrent: 4, maxTotalAgents: 12 });
//   const result = await pool.run(async () => runAgentSession(...));
//
// `maxTotalAgents` caps recursive sub-agent spawning across an entire build
// to prevent runaway loops. Counter resets when the pool is reset.

export interface AgentPoolOptions {
  /** Max simultaneous agents (semaphore size). Default 4. */
  maxConcurrent?: number;
  /** Hard cap on total agents per pool lifetime. Default 12. */
  maxTotalAgents?: number;
}

export class AgentPoolExhaustedError extends Error {
  constructor(public readonly limit: number) {
    super(`Agent pool exhausted: hit cap of ${limit} agents per build.`);
    this.name = "AgentPoolExhaustedError";
  }
}

export class AgentPool {
  private readonly maxConcurrent: number;
  private readonly maxTotalAgents: number;
  private active = 0;
  private totalSpawned = 0;
  private waiters: Array<() => void> = [];

  constructor(opts: AgentPoolOptions = {}) {
    this.maxConcurrent = opts.maxConcurrent ?? 4;
    this.maxTotalAgents = opts.maxTotalAgents ?? 12;
  }

  /** Run `fn` once a slot is free. Counts toward the lifetime cap. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.totalSpawned >= this.maxTotalAgents) {
      throw new AgentPoolExhaustedError(this.maxTotalAgents);
    }
    this.totalSpawned++;
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /** Snapshot for logging / inspection. */
  stats(): { active: number; queued: number; totalSpawned: number; maxTotalAgents: number } {
    return {
      active: this.active,
      queued: this.waiters.length,
      totalSpawned: this.totalSpawned,
      maxTotalAgents: this.maxTotalAgents,
    };
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  private release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}
