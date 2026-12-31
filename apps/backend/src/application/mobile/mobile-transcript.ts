import { randomUUID } from "node:crypto";
import type { CallRecord, CallSegment, LiveSignal } from "../../domain/mobile-live.js";

type Delta = Extract<LiveSignal, { type: "transcript" }>;
type Line = CallSegment & { start: number; end: number; bounded: boolean };

/** 本机暂存和加密选留可以携带校验过的时间，字幕、选留界面和桌面列表只返回原有字段。 */
export function publicSegment({ id, speaker, text }: CallSegment): CallSegment {
  return { id, speaker, text };
}

// 仅在用户明确需要字幕或选择记忆时暂存。侧带中断后无法证明重放覆盖完整，不能归档。
export class MobileTranscript {
  private lines: Line[] = [];
  private parts: (Delta & { elapsed: number })[] = [];
  private discarded = false;
  private seen = new Set<string>();
  private size = 0;
  private valid = true;
  constructor(readonly captions: boolean, readonly remember: boolean) {}

  receive(item: Delta, elapsed = 0) {
    if (this.discarded || this.seen.has(item.eventId)) return;
    if (!item.eventId || this.seen.size >= 16384 || item.endMs < item.startMs || item.delta.length > 4096 ||
        item.delta.includes("\0")) {
      this.invalidate();
      return;
    }
    this.seen.add(item.eventId);
    this.size += item.delta.length;
    if (this.size > 64_000) this.invalidate();
    if (this.remember && this.valid) this.parts.push({ ...item, elapsed });
    if (this.captions) {
      this.append(this.lines, item);
      if (this.lines.length > 3) this.lines.shift();
    }
    return true;
  }

  private append(lines: Line[], item: Delta, bounded = false) {
    let line = lines.at(-1);
    if (!line || line.speaker !== item.speaker || item.startMs - line.end > 1300 ||
        line.text.length + item.delta.length > 4096) {
      line = { id: randomUUID(), speaker: item.speaker, text: "", start: item.startMs, end: item.endMs, bounded };
      lines.push(line);
    }
    line.end = Math.max(line.end, item.endMs);
    line.bounded &&= bounded;
    line.text += item.delta;
  }

  invalidate() {
    this.valid = false;
    this.parts = [];
  }

  discard() {
    this.discarded = true;
    this.invalidate();
    this.lines = [];
    this.seen.clear();
  }

  private projection(lines: Line[], registered?: number) {
    return lines.filter(line => line.text.trim()).map(({ id, speaker, text, start, bounded }) => ({
      id, speaker, text: text.trim(),
      ...(speaker === "user" && bounded && registered !== undefined && { spokenAt: registered + start }),
    }));
  }

  recent() {
    return this.captions ? this.projection(this.lines.slice(-3)) : [];
  }

  finish(record?: CallRecord) {
    if (!this.remember || !this.valid || this.discarded) {
      this.discard();
      return [];
    }
    // 两种说话人的片段可能交错迟到。按起点稳定排序，相同时间保留接收次序与词间空格。
    const ordered: Line[] = [];
    // 电脑先登记再建会，登记时刻加上游起点是整句最早可能的发言时间。
    // 每个增量都必须在接收时已经发生，并落在电脑实测时长、通话限额和最终用量内。
    const duration = record?.status === "ended" && record.usageFinal && record.finishedAt !== undefined
      ? Math.min(record.finishedAt - record.registered, record.limitSeconds * 1000, record.usageSeconds * 1000) : -1;
    for (const item of this.parts.sort((a, b) => a.startMs - b.startMs)) {
      this.append(ordered, item, Number.isSafeInteger(item.startMs) && item.startMs >= 0 &&
        Number.isSafeInteger(item.endMs) && item.endMs <= Math.min(item.elapsed, duration));
    }
    const segments = ordered.length <= 512 ? this.projection(ordered, record?.registered) : [];
    this.discard();
    return segments.some(line => line.speaker === "user") && segments.some(line => line.speaker === "role") ? segments : [];
  }
}
