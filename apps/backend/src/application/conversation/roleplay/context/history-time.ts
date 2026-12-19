import type { ModelMessage } from "../../../../domain/model.js";

type Clock = (iso: string) => { localDate: string; localTime: string } | undefined;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 只换算宿主生成的消息时间。保持同一瞬间，夏令时回拨的两个本地钟点仍能区分。 */
function localStamp(iso: string, clock: Clock): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(iso)) return iso;
  const instant = Date.parse(iso);
  if (!Number.isFinite(instant)) return iso;
  const local = clock(iso);
  if (!local) return iso;
  const stamp = local.localDate + "T" + local.localTime + iso.slice(16, -1);
  const delta = (Date.parse(stamp + "Z") - instant) / 60_000;
  if (!delta || !Number.isInteger(delta) || Math.abs(delta) > 14 * 60) return iso;
  const two = (n: number) => String(n).padStart(2, "0");
  const minutes = Math.abs(delta);
  const offset = (delta < 0 ? "-" : "+") + two(Math.floor(minutes / 60)) + ":" + two(minutes % 60);
  return Date.parse(stamp + offset) === instant ? stamp + offset : iso;
}

/** 只处理最终完整的回查结果，不改原始回执、读权限、正文和 UTF-16 摘录位置。 */
export function historyTimeProjection(clock: Clock) {
  const projected = new WeakMap<ModelMessage, ModelMessage>();
  return (message: ModelMessage): ModelMessage => {
    if (message.role !== "tool" || message.source?.summary ||
        (message.toolName !== "history_lookup" && message.toolName !== "memory_query")) return message;
    const known = projected.get(message);
    if (known) return known;
    projected.set(message, message);
    let body: unknown;
    try {
      body = JSON.parse(message.content);
    } catch {
      return message;
    }
    if (!object(body) || body.status !== "success" || !object(body.result)) return message;
    let changed = false;
    const adjust = (row: Record<string, unknown>) => {
      if (typeof row.occurredAt !== "string") return;
      const stamp = localStamp(row.occurredAt, clock);
      if (stamp === row.occurredAt) return;
      row.occurredAt = stamp;
      changed = true;
    };
    const messageRow = (row: unknown) => {
      if (!object(row) || typeof row.id !== "string" || (row.channel !== "scene" && row.channel !== "phone")) return;
      if (row.kind === "message" || (row.kind === undefined && (row.sender === "user" || row.sender === "assistant"))) adjust(row);
    };
    const evidence = (row: unknown) => {
      if (object(row) && row.sourceKind === "message" && typeof row.evidenceId === "string" &&
          (row.sender === "user" || row.sender === "assistant")) adjust(row);
    };
    const adjustList = (rows: unknown) => { if (Array.isArray(rows)) rows.forEach(messageRow); };
    const result = body.result;
    if (message.toolName === "history_lookup") {
      messageRow(result.entry);
      adjustList(result.entries);
      adjustList(result.nearby);
      adjustList(result.possibleCorrections);
    } else if (result.action === "evidence") {
      evidence(result);
    } else if (result.action === "summary_evidence" && Array.isArray(result.items)) {
      result.items.forEach(evidence);
    }
    if (object(result.recall)) {
      adjustList(result.recall.messages);
      adjustList(result.recall.corrections);
    }
    if (!changed) return message;
    const next = { ...message, content: JSON.stringify(body) };
    projected.set(message, next);
    return next;
  };
}
