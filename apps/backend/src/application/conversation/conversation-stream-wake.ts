import type { StreamNotificationPort, StreamWakeKey } from "../../storage/conversation/stream-notification.js";

type WakeResult = "changed" | "timeout";
export interface StreamWakePort extends StreamNotificationPort {
  generation(key: StreamWakeKey): number;
  wait(key: StreamWakeKey, observed: number, signal: AbortSignal, timeoutMs: number): Promise<WakeResult>;
  closeRole(roleId: string): void;
  close(): void;
}

interface WindowWake {
  generation: number;
  waiters: Set<() => void>;
}

/** 每个应用独享一份代际。只传变化提示，正文始终从已提交的事件表读取。 */
export class ConversationStreamWake implements StreamWakePort {
  private readonly roles = new Map<string, Map<string, WindowWake>>();
  private closed = false;

  private window({ roleId, windowId }: StreamWakeKey): WindowWake {
    let windows = this.roles.get(roleId);
    if (!windows) this.roles.set(roleId, windows = new Map());
    let entry = windows.get(windowId);
    if (!entry) windows.set(windowId, entry = { generation: 0, waiters: new Set() });
    return entry;
  }

  generation(key: StreamWakeKey): number {
    return this.closed ? 0 : this.window(key).generation;
  }

  notify(key: StreamWakeKey): void {
    if (this.closed) return;
    const entry = this.window(key);
    entry.generation++;
    for (const wake of entry.waiters) wake();
  }

  wait(key: StreamWakeKey, observed: number, signal: AbortSignal, timeoutMs: number): Promise<WakeResult> {
    if (this.closed || signal.aborted) return Promise.resolve("changed");
    const entry = this.window(key);
    return new Promise(resolve => {
      const done = (result: WakeResult) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        entry.waiters.delete(wake);
        resolve(result);
      };
      const wake = () => done("changed");
      const timer = setTimeout(() => done("timeout"), timeoutMs);
      timer.unref();
      entry.waiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
      // 先订阅再复核，覆盖空读之后、等待之前到达的提交。
      if (entry.generation !== observed || signal.aborted) wake();
    });
  }

  closeRole(roleId: string): void {
    const windows = this.roles.get(roleId);
    this.roles.delete(roleId);
    if (windows) for (const entry of windows.values()) for (const wake of entry.waiters) wake();
  }

  close(): void {
    this.closed = true;
    for (const roleId of this.roles.keys()) this.closeRole(roleId);
  }
}
