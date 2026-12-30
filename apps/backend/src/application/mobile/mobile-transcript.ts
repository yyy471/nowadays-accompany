import { randomUUID } from "node:crypto";
import type { CallSegment, LiveSignal } from "../../domain/mobile-live.js";

type Delta = Extract<LiveSignal, { type: "transcript" }>;
type Line = CallSegment & { end: number };

// 仅在用户明确需要字幕或选择记忆时暂存。侧带中断后无法证明重放覆盖完整，不能归档。
export class MobileTranscript {
  private lines: Line[] = [];
  private parts: Delta[] = [];
  private discarded = false;
  private seen = new Set<string>();
  private size = 0;
  private valid = true;
  constructor(readonly captions: boolean, readonly remember: boolean) {}

  receive(item: Delta) {
    if (this.discarded || this.seen.has(item.eventId)) return;
    if (!item.eventId || this.seen.size >= 16384 || item.endMs < item.startMs || item.delta.length > 4096 ||
        item.delta.includes("\0")) {
      this.invalidate();
      return;
    }
    this.seen.add(item.eventId);
    this.size += item.delta.length;
    if (this.size > 64_000) this.invalidate();
    if (this.remember && this.valid) this.parts.push(item);
    if (this.captions) {
      this.append(this.lines, item);
      if (this.lines.length > 3) this.lines.shift();
    }
    return true;
  }

  private append(lines: Line[], item: Delta) {
    let line = lines.at(-1);
    if (!line || line.speaker !== item.speaker || item.startMs - line.end > 1300 ||
        line.text.length + item.delta.length > 4096) {
      line = { id: randomUUID(), speaker: item.speaker, text: "", end: item.endMs };
      lines.push(line);
    }
    line.end = Math.max(line.end, item.endMs);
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

  private projection(lines: Line[]) {
    return lines.filter(line => line.text.trim()).map(({ id, speaker, text }) => ({ id, speaker, text: text.trim() }));
  }

  recent() {
    return this.captions ? this.projection(this.lines.slice(-3)) : [];
  }

  finish() {
    if (!this.remember || !this.valid || this.discarded) {
      this.discard();
      return [];
    }
    // 两种说话人的片段可能交错迟到。按起点稳定排序，相同时间保留接收次序与词间空格。
    const ordered: Line[] = [];
    for (const item of this.parts.sort((a, b) => a.startMs - b.startMs)) this.append(ordered, item);
    const segments = ordered.length <= 512 ? this.projection(ordered) : [];
    this.discard();
    return segments.some(line => line.speaker === "user") && segments.some(line => line.speaker === "role") ? segments : [];
  }
}
