import { createHash } from "node:crypto";
import { assertOutputRange, interruptedObservations } from "./execution-output.js";
import type { RoomPublishedSegment, RoomTurn } from "./room-turn.js";

export const roomSourceHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function observationHash(t: RoomTurn) {
  return roomSourceHash([t.turnId, t.revision, t.seq, t.kind, t.status, t.speakerRoleId, t.channel ?? "scene",
    t.witnesses, t.addressedTo, t.replyToTurnId, t.replyToRevision, t.audienceSnapshot, t.content,
    t.segments.map(s => [s.segmentId, s.kind, s.otherSpeaker, s.text, s.startOffset, s.endOffset])]);
}

export function publishedForHistory(t: RoomTurn) {
  return !t.deleted && (t.status === "completed" || (t.status === "interrupted" && t.publicationKind === "interrupted"));
}

export function validPublicationUnit(t: RoomTurn, unit: RoomPublishedSegment, ordinal: number, start: number, roomId: string) {
  if (!unit || unit.roomId !== roomId || unit.turnId !== t.turnId || unit.revision !== t.revision ||
      unit.speakerRoleId !== t.speakerRoleId || unit.ordinal !== ordinal || unit.segmentId !== [t.turnId, t.revision, ordinal].join("/") ||
      typeof unit.sourceText !== "string" || !unit.text || !["speech", "narration"].includes(unit.kind)) return false;
  const from = unit.startOffset - start, to = unit.endOffset - start;
  try { assertOutputRange(unit.sourceText, from, to); } catch { return false; }
  return unit.sourceText.slice(from, to) === unit.text;
}

/** 只接受当前版本逐段发表的原件。中断投影重新定位偏移，不透传席位、场记、演出指令或未获准的尾段。 */
export function projectPublishedObservation(t: RoomTurn, units: readonly RoomPublishedSegment[] = [],
    roomId = units[0]?.roomId): RoomTurn | undefined {
  if (t.deleted || !t.content.trim()) return;
  if (t.status === "completed") return t;
  if (t.status !== "interrupted" || !roomId || !units.length || units.length !== t.segments.length) return;
  let offset = 0, content = "";
  const segments: RoomTurn["segments"] = [];
  for (const [i, unit] of units.entries()) {
    const segment = t.segments[i];
    if (!validPublicationUnit(t, unit, i, offset, roomId) || segment?.segmentId !== unit.segmentId ||
        segment.startOffset !== unit.startOffset || segment.endOffset !== unit.endOffset || segment.kind !== unit.kind ||
        segment.otherSpeaker !== unit.otherSpeaker || segment.text !== unit.text || !t.content.startsWith(unit.sourceText, offset)) return;
    offset += unit.sourceText.length;
    try { assertOutputRange(t.content, unit.startOffset, unit.endOffset); } catch { return; }
    const [part] = interruptedObservations({ room: true, publishedText: t.content, units: [{ ...unit, performance: unit }] }, unit.segmentId);
    if (!part) continue;
    const action = part.kind === "visible_action";
    content += (content ? "\n" : "") + (action ? "（" : "");
    const startOffset = content.length;
    content += part.text;
    segments.push({ segmentId: unit.segmentId, text: part.text, kind: unit.kind, startOffset, endOffset: content.length });
    if (action) content += "）";
  }
  if (!segments.length || offset !== t.content.length) return;
  const { turnId, revision, seq, speakerRoleId, name, kind, trigger, witnesses, sealed, createdAt, deliveryPending } = t;
  return { turnId, revision, seq, speakerRoleId, name, kind, trigger, witnesses, sealed, createdAt, deliveryPending,
    content, segments, status: "interrupted", publicationKind: "interrupted", assetId: null, channel: t.channel ?? "scene",
    ...(t.addressedTo && { addressedTo: t.addressedTo }), ...(t.audienceSnapshot && { audienceSnapshot: t.audienceSnapshot }),
    ...(t.before && { before: { present: witnesses, background: null, cast: t.before.cast ?? [] } }) };
}
