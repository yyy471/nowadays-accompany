import { setImmediate as yieldBatch } from "node:timers/promises";
import { StreamReplay } from "../../storage/conversation/stream-replay.js";
import type { ConversationContext, StreamEventsInput } from "./conversation-internal-types.js";

interface StreamHubDeps extends Pick<ConversationContext, "timeZone" | "schedule" | "streamWake"> {
  readonly state: Pick<ConversationContext["state"], "activeStreams" | "closed">;
  readonly roleAccess: Pick<ConversationContext["roleAccess"], "borrow">;
  readonly inputStates: Pick<ConversationContext["inputStates"], "clearClient">;
}

/**
 * SSE 订阅与游标补读：持有活动流清理表，广播窗口事件直到客户端断开。
 */
export class ConversationStreamHub {
  constructor(private readonly ctx: StreamHubDeps) {}

  /** 关闭该角色的事件流：删除角色目录前释放角色库句柄。 */
  closeStreams(roleId: string): void {
    for (const [cleanup, streamRoleId] of [...this.ctx.state.activeStreams]) {
      if (streamRoleId === roleId) {
        cleanup();
      }
    }
    this.ctx.streamWake.closeRole(roleId);
  }

  async streamEvents(input: StreamEventsInput): Promise<void> {
    const lease = this.ctx.roleAccess.borrow(input.roleId);
    const store = new StreamReplay(lease.storage.business.db, input.roleId);
    let cursor: number;
    try {
      cursor = input.after ?? store.latestEventId(input.windowId);
      if (input.after !== null) {
        store.validateCursor(input.windowId, input.after);
      }
    } catch (error) {
      lease.release();
      throw error;
    }
    const { request, response } = input;
    const abort = new AbortController();
    const { signal } = abort;
    let resume: (() => void) | undefined;
    function drain() {
      response.off("drain", drain);
      resume?.();
      resume = undefined;
    }
    const cleanup = () => {
      if (signal.aborted) return;
      abort.abort();
      drain();
      request.off("close", cleanup);
      request.off("aborted", cleanup);
      response.off("close", cleanup);
      response.off("error", cleanup);
      response.off("finish", cleanup);
      this.ctx.state.activeStreams.delete(cleanup);
      lease.release();
      if (!response.writableEnded && !response.destroyed) {
        try {
          if (this.ctx.state.closed || response.writableNeedDrain) response.destroy();
          else response.end();
        } catch {
          // 客户端已经断开。
        }
      }
      if (input.clientId) {
        this.ctx.inputStates.clearClient(input.roleId, input.windowId, input.clientId);
        this.ctx.schedule(input.roleId);
      }
    };
    function waitForDrain() {
      if (signal.aborted) return;
      return new Promise<void>(resolve => {
        resume = resolve;
        response.once("drain", drain);
      });
    }
    this.ctx.state.activeStreams.set(cleanup, input.roleId);
    request.once("close", cleanup);
    request.once("aborted", cleanup);
    response.once("close", cleanup);
    response.once("error", cleanup);
    response.once("finish", cleanup);
    const active = () => !signal.aborted && !this.ctx.state.closed && !response.destroyed && !response.writableEnded;
    try {
      if (!active() || request.aborted) return;
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
      });
      response.flushHeaders?.();
      const key = { roleId: input.roleId, windowId: input.windowId };
      const wake = this.ctx.streamWake;
      let lastHeartbeat = Date.now();
      while (active()) {
        const generation = wake.generation(key);
        const events = store.listStreamEventsAfter(input.windowId, cursor, 200);
        for (const event of events) {
          if (!active()) return;
          const data = { streamEventId: event.streamEventId, type: event.type, ...event.payload };
          const writable = response.write(
            `id: ${event.streamEventId}\nevent: execution\ndata: ${JSON.stringify(data)}\n\n`,
          );
          // false 表示此帧已接收，继续读取前须等 drain 或关闭。
          cursor = event.streamEventId;
          if (!writable) await waitForDrain();
        }
        if (!active()) break;
        if (events.length) {
          await yieldBatch(undefined, { signal });
          continue;
        }
        if (Date.now() - lastHeartbeat >= 15_000) {
          lastHeartbeat = Date.now();
          if (!response.write(": heartbeat\n\n")) await waitForDrain();
        }
        if (active()) await wake.wait(key, generation, signal, Math.max(0, lastHeartbeat + 15_000 - Date.now()));
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      cleanup();
    }
  }
}
