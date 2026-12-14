import type { ServerResponse } from "node:http";

/** 与 `conversation-stream-hub` 保持相同的 15 秒心跳节奏。 */
export const SSE_HEARTBEAT_MS = 15_000;

const maxPendingFrames = 64;
const maxPendingBytes = 256 * 1024;

export interface SseStream {
  /** 快照互相覆盖。背压时延迟构造，只保留最新一次更新。 */
  snapshot(build: () => string): void;
  /** 连接是否已结束（关闭、写入失败或主动释放）。 */
  readonly closed: boolean;
  /** 写入一帧已格式化的 SSE；返回 false 只代表背压或连接已关闭。 */
  write(frame: string): boolean;
  /**
   * 登记订阅清理。若流在登记前已关闭，立即执行清理，
   * 覆盖「响应已断开才开始订阅／登记」的竞态。
   */
  disposeWith(cleanup: () => void): void;
  /** 幂等释放订阅与心跳；关闭、结束、错误与写入失败共用同一出口。 */
  dispose(): void;
}

function runCleanup(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // 单个订阅者的清理异常不应阻断其他清理或路由返回。
  }
}

/**
 * 长连接 SSE 的统一写入守卫：
 * - 写入前检查 `destroyed` / `writableEnded`，写入异常时自动释放；
 * - 写入返回 false 只表示背压，不据此退订；
 * - 定时发送 `: heartbeat`，`unref()` 不阻止进程退出，背压时跳过；
 * - 在 `close` / `finish` / `error` 任一终态路径上恰好释放一次。
 */
export function startSse(
  response: ServerResponse,
  heartbeatMs = SSE_HEARTBEAT_MS,
): SseStream {
  let closed = false;
  let blocked = false;
  const pending: string[] = [];
  let bytes = 0;
  let latest: (() => string) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const cleanups = new Set<() => void>();

  const dispose = (): void => {
    if (closed) return;
    closed = true;
    pending.length = 0;
    latest = undefined;
    response.off("drain", drain);
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    response.off("close", dispose);
    response.off("finish", dispose);
    response.off("error", dispose);
    for (const cleanup of [...cleanups]) runCleanup(cleanup);
    cleanups.clear();
  };

  const write = (frame: string): boolean => {
    if (closed || response.destroyed || response.writableEnded) {
      dispose();
      return false;
    }
    try {
      if (blocked || response.writableNeedDrain) {
        blocked = true;
        bytes += Buffer.byteLength(frame);
        if (pending.length >= maxPendingFrames || bytes > maxPendingBytes) {
          // 增量事件不能任意丢弃。超限断开，让客户端按既有重连流程重新同步。
          dispose();
          response.destroy();
        } else pending.push(frame);
        return false;
      }
      blocked = !response.write(frame);
      return !blocked;
    } catch {
      dispose();
      // 写入抛错说明连接已不可用；主动销毁且不传错误，避免未处理的 error 事件。
      if (!response.destroyed && !response.writableEnded) response.destroy();
      return false;
    }
  };

  function snapshot(build: () => string) {
    if (closed) return;
    if (blocked || response.writableNeedDrain) {
      latest = build;
      return;
    }
    try {
      write(build());
    } catch {
      dispose();
      if (!response.destroyed && !response.writableEnded) response.destroy();
    }
  }

  function drain() {
    blocked = false;
    // 返回 false 的帧已经入缓冲，恢复时从下一帧开始。
    while (!closed && pending.length) {
      const frame = pending.shift()!;
      bytes -= Buffer.byteLength(frame);
      if (!write(frame)) return;
    }
    if (latest) {
      const build = latest;
      latest = undefined;
      snapshot(build);
    }
  }

  response.on("drain", drain);
  response.once("close", dispose);
  response.once("finish", dispose);
  response.once("error", dispose);
  // 监听器注册前响应可能已经关闭，`once` 不会再触发，需要立即释放。
  if (response.destroyed || response.writableEnded) {
    dispose();
  } else if (heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      if (closed || response.destroyed || response.writableEnded) {
        dispose();
        return;
      }
      if (blocked || response.writableNeedDrain) return;
      write(": heartbeat\n\n");
    }, heartbeatMs);
    heartbeat.unref?.();
  }

  return {
    get closed() {
      return closed;
    },
    write,
    snapshot,
    disposeWith(cleanup) {
      if (closed || response.destroyed || response.writableEnded) {
        dispose();
        runCleanup(cleanup);
        return;
      }
      cleanups.add(cleanup);
    },
    dispose,
  };
}
