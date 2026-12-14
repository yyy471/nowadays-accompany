export type RuntimeStopReason = "idle" | "release" | "stop" | "delete" | "shutdown";

export interface ExternalRuntime {
  /** 进程退出并释放文件句柄后才算成功。失败时须允许后续重试。 */
  close(reason: RuntimeStopReason): void | Promise<void>;
  idleMs?: number;
}

export interface RuntimeHandle {
  touch(): void;
  /** 长操作期间暂停空闲倒计时，返回的函数在操作结束时调用。角色停机仍会主动关闭。 */
  hold(): () => void;
  release(): Promise<void>;
}

interface Entry {
  runtime: ExternalRuntime;
  idleMs: number;
  holds: number;
  timer?: NodeJS.Timeout;
  closing?: Promise<void>;
}

/** 每个应用实例独立持有。登记只转交活跃资源的关闭责任，磁盘数据归角色目录管理。 */
export class RoleExternalRuntimes {
  private readonly roles = new Map<string, Map<string, Entry>>();
  private shutdown?: Promise<void>;

  constructor(private readonly canRegister: (roleId: string) => boolean) {}

  register(roleId: string, key: string, runtime: ExternalRuntime): RuntimeHandle {
    if (this.shutdown || !this.canRegister(roleId)) throw new Error("EXTERNAL_RUNTIME_UNAVAILABLE");
    const idleMs = runtime.idleMs ?? 15 * 60 * 1000;
    if (!key.trim() || !Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 2_147_483_647) {
      throw new Error("EXTERNAL_RUNTIME_INVALID");
    }
    const entries = this.roles.get(roleId) ?? new Map<string, Entry>();
    if (entries.has(key)) throw new Error("EXTERNAL_RUNTIME_DUPLICATE");
    const entry: Entry = { runtime, idleMs, holds: 0 };
    entries.set(key, entry);
    this.roles.set(roleId, entries);
    const touch = () => this.arm(roleId, key, entry);
    touch();
    return {
      touch,
      hold: () => {
        if (entry.closing || entries.get(key) !== entry) throw new Error("EXTERNAL_RUNTIME_UNAVAILABLE");
        clearTimeout(entry.timer);
        entry.holds++;
        let done = false;
        return () => {
          if (done) return;
          done = true;
          if (--entry.holds === 0) touch();
        };
      },
      release: () => this.stop(roleId, key, entry, "release"),
    };
  }

  private arm(roleId: string, key: string, entry: Entry) {
    if (entry.closing || entry.holds || this.shutdown || this.roles.get(roleId)?.get(key) !== entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void this.stop(roleId, key, entry, "idle").catch(() => console.warn("EXTERNAL_RUNTIME_IDLE_FAILED", roleId));
    }, entry.idleMs);
    entry.timer.unref();
  }

  private stop(roleId: string, key: string, entry: Entry, reason: RuntimeStopReason): Promise<void> {
    if (entry.closing) return entry.closing;
    const entries = this.roles.get(roleId);
    if (entries?.get(key) !== entry) return Promise.resolve();
    clearTimeout(entry.timer);
    // 先登记同一个在途 Promise，空闲、删除与应用退出并发时也只调用一次 close。
    entry.closing = Promise.resolve().then(() => entry.runtime.close(reason)).then(() => {
      entries.delete(key);
      if (!entries.size) this.roles.delete(roleId);
    }, error => {
      delete entry.closing;
      this.arm(roleId, key, entry);
      throw error;
    });
    return entry.closing;
  }

  async stopRole(roleId: string, reason: "stop" | "delete" | "shutdown" = "stop", timeoutMs?: number): Promise<void> {
    const entries = this.roles.get(roleId);
    if (!entries?.size) return;
    const draining = waitForAll(Array.from(entries, ([key, entry]) => this.stop(roleId, key, entry, reason)));
    if (timeoutMs === undefined) return draining;
    // 只限制删除方的等待。超时后仍保留原关闭操作，重试删除与应用退出可以继续等待。
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([draining, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("EXTERNAL_RUNTIME_TIMEOUT")), timeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  close(): Promise<void> {
    return this.shutdown ??= waitForAll(Array.from(this.roles.keys(), id => this.stopRole(id, "shutdown")));
  }
}

async function waitForAll(work: Promise<void>[]) {
  const results = await Promise.allSettled(work);
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}
