import { setImmediate as yieldBatch } from "node:timers/promises";
import type { StreamCursor, StreamResetRequired } from "../../domain/conversation-stream.js";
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
    let start: number | StreamCursor | StreamResetRequired;
    try {
      if (input.protocol === 2) {
        start = store.resumeV2(input.windowId, input.cursors);
      } else {
        start = input.after ?? store.latestEventId(input.windowId);
        if (input.after !== null) store.validateCursor(input.windowId, input.after);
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
      const reset = (frame: StreamResetRequired) => {
        response.end(`event: reset_required\ndata: ${JSON.stringify(frame)}\n\n`);
      };
      if (typeof start !== "number" && "type" in start) return reset(start);
      const streamEpoch = typeof start === "number" ? undefined : start.streamEpoch;
      let cursor = typeof start === "number" ? start : start.eventId;
      const key = { roleId: input.roleId, windowId: input.windowId };
      const wake = this.ctx.streamWake;
      let lastHeartbeat = Date.now();
      while (active()) {
        const generation = wake.generation(key);
        const events = streamEpoch === undefined
          ? store.listStreamEventsAfter(input.windowId, cursor, 200)
          : store.readV2(input.windowId, { streamEpoch, eventId: cursor });
        if (!Array.isArray(events)) return reset(events);
        for (const event of events) {
          if (!active()) return;
          const id = streamEpoch === undefined ? event.streamEventId : `${streamEpoch}:${event.streamEventId}`;
          const data = streamEpoch === undefined
            ? { streamEventId: event.streamEventId, type: event.type, ...event.payload }
            : { ...event.payload, type: event.type, streamEventId: event.streamEventId, streamEpoch };
          const writable = response.write(
            `id: ${id}\nevent: execution\ndata: ${JSON.stringify(data)}\n\n`,
          );
          // false 表示此帧已接收，继续读取前须等 drain 或关闭。
          cursor = event.streamEventId;
          if (!writable) {
            await waitForDrain();
            if (!active()) return;
            // 等待期间可能换代或推进保留线。先复核，仍有效时直接继续当前批，避免逐帧重读整批。
            if (streamEpoch !== undefined) {
              const required = store.checkBoundary(input.windowId, { streamEpoch, eventId: cursor });
              if (required) return reset(required);
            }
          }
        }
        if (!active()) break;
        if (events.length) {
          await yieldBatch(undefined, { signal });
          continue;
        }
        if (Date.now() - lastHeartbeat >= 15_000) {
          lastHeartbeat = Date.now();
          if (!response.write(": heartbeat\n\n")) {
            await waitForDrain();
            continue;
          }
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
