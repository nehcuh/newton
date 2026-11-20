// 共享并发槽池（移植自 cmspark llm-loop-gate / digest 队列语义）：
// FIFO 溢出排队 + 同 key 去重共享 in-flight promise。vault 写操作永不入池（写串行）；
// 池只用于可安全并发的 LLM 调用与 query 动作。
export class SlotPool {
  private cap: number;
  private active = 0;
  private waitq: Array<() => void> = [];
  private inflight = new Map<string, Promise<unknown>>();

  constructor(cap: number) {
    this.cap = Math.max(1, Math.min(8, Math.floor(cap) || 1));
  }

  snapshot(): { active: number; queued: number; cap: number } {
    return { active: this.active, queued: this.waitq.length, cap: this.cap };
  }

  /** 运行期调容：放大立即放行排队者；缩容不抢占已运行任务，仅停止派新。 */
  setCap(cap: number): void {
    this.cap = Math.max(1, Math.min(8, Math.floor(cap) || 1));
    while (this.active < this.cap && this.waitq.length) {
      this.waitq.shift()?.();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.cap) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitq.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waitq.shift();
    if (next) next();
  }

  /** 同 key 并发调用共享同一个 in-flight promise；槽在 finally 释放（throw 也释放）。 */
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const k = typeof key === "string" ? key : "";
    if (k) {
      const existing = this.inflight.get(k);
      if (existing) return existing as Promise<T>;
    }
    const work = (async () => {
      await this.acquire();
      try {
        return await fn();
      } finally {
        this.release();
        if (k) this.inflight.delete(k);
      }
    })();
    if (k) this.inflight.set(k, work);
    return work;
  }
}
