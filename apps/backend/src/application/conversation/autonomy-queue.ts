interface Waiting {
  roleId: string;
  resourceId: string;
  since: number;
  reminder: boolean;
  retry: () => void;
}

/** 只排尚未领取的工作。收到空位通知后由原调度器重新核对权限、前台输入、绑定与到期状态。 */
export class AutonomyQueue {
  private readonly active = new Map<string, string>();
  private readonly foreground = new Map<string, number>();
  private readonly waiting = new Map<string, Waiting>();
  private draining = false;

  constructor(private readonly now: () => number = Date.now) {}

  private available(roleId: string, resourceId: string) {
    return this.active.size < 2 && !this.active.has(roleId) && !this.foreground.has(resourceId) &&
      ![...this.active.values()].includes(resourceId);
  }

  isWaiting(key: string) { return this.waiting.has(key); }

  cancel(key: string) { this.waiting.delete(key); }

  foregroundStarted(resourceId: string) {
    this.foreground.set(resourceId, (this.foreground.get(resourceId) ?? 0) + 1);
    return () => {
      const count = this.foreground.get(resourceId)! - 1;
      if (count) this.foreground.set(resourceId, count);
      else this.foreground.delete(resourceId);
      this.drain();
    };
  }

  acquire(key: string, roleId: string, resourceId: string, retry: () => void, reminder = false) {
    const since = this.waiting.get(key)?.since ?? this.now();
    if (!this.available(roleId, resourceId) || !this.draining && this.waiting.size > 0) {
      this.waiting.set(key, { roleId, resourceId, retry, since, reminder });
      if (!this.draining && this.available(roleId, resourceId)) queueMicrotask(() => this.drain());
      return;
    }
    this.waiting.delete(key);
    this.active.set(roleId, resourceId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active.delete(roleId);
      this.drain();
    };
  }

  private drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      // 明确提醒优先，普通任务每等 30 秒抵消一档优先级。相同分数沿用入队次序。
      const score = (w: Waiting) => w.since - (w.reminder ? 30_000 : 0);
      for (const [key, w] of [...this.waiting].sort((a,b) => score(a[1]) - score(b[1]))) {
        if (this.waiting.get(key) !== w || !this.available(w.roleId,w.resourceId)) continue;
        this.waiting.delete(key);
        w.retry();
      }
    } finally { this.draining = false; }
  }

  /** 已在恢复事务中领取的执行保留原身份。被前台抢占时也要回到执行器结算中断。 */
  run(key: string, roleId: string, resourceId: string, signal: AbortSignal, work: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        const release = signal.aborted ? undefined : this.acquire(key, roleId, resourceId, start);
        if (!release && !signal.aborted) return;
        signal.removeEventListener("abort", start);
        this.cancel(key);
        work().finally(release).then(resolve, reject);
      };
      signal.addEventListener("abort", start, {once:true});
      start();
    });
  }
}
