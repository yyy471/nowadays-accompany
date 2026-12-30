import type { MessageChannel } from "./conversation-records.js";
import type { SceneBackground } from "./scene-background.js";
import type { MessageSegmentDraft } from "./message-segments.js";
import type { SpriteMotion } from "./appearance.js";

export const OUTPUT_PARSER_VERSION = 1;

export interface ExecutionOutputIdentity {
  executionId: string;
  outputEpoch: number;
  windowId: string;
  channel: MessageChannel;
  /** 首次发布前不占用消息序号。删除消息也不回收代际。 */
  messageId: string | null;
}

export interface ExecutionDraft extends ExecutionOutputIdentity {
  revision: number;
  cleanText: string;
  publishedEnd: number;
  parserVersion: number;
  updatedAt: string;
}

export interface PublishedPerformance {
  /** 仅宿主恢复演出时读取，不进入消息正文和前端投影。 */
  performanceV1?: import("./performance-seed.js").PerformanceSeed;
  outfitId: string | null;
  homeAssetId: string | null;
  spriteAssetId: string | null;
  spriteMotion?: SpriteMotion | null;
  voiceEmotion: string | null;
  otherSpeaker?: string;
  background?: SceneBackground;
}

export interface PublishedUnit {
  executionId: string;
  outputEpoch: number;
  ordinal: number;
  segmentId: string | null;
  startOffset: number;
  endOffset: number;
  kind: MessageSegmentDraft["kind"] | "bubble" | "literal";
  publicationEventId: number;
  performance: PublishedPerformance | null;
}

export interface PublishedOutputView extends ExecutionOutputIdentity {
  state: "open" | "completed" | "interrupted" | "failed" | "discarded";
  publishedText: string;
  publishedEnd: number;
  publishedOrdinal: number;
  parserVersion: number;
  units: readonly PublishedUnit[];
}

export type { PresentationAck } from "./conversation-stream.js";

export interface OutputCheckpoint {
  outputEpoch: number;
  draftRevision: number;
  publishedOrdinal: number;
  parserVersion: number;
}

export function isOutputCheckpoint(value: unknown): value is OutputCheckpoint {
  if (!value || typeof value !== "object") return false;
  const hint = value as Partial<OutputCheckpoint>;
  const valid = (n: unknown, min: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= min;
  return valid(hint.outputEpoch, 1) && valid(hint.parserVersion, 1) &&
    valid(hint.draftRevision, 0) && valid(hint.publishedOrdinal, 0);
}

/** 与 String.slice 一致的 UTF-16 左闭右开区间，不得截断代理对。 */
export function assertOutputRange(text: string, start: number, end: number): void {
  const splitsPair = (i: number) => /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(i));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end ||
      end > text.length || splitsPair(start) || splitsPair(end)) throw new Error("OUTPUT_RANGE_INVALID");
}

/** 句段不含包裹原话的结束定界符，其他正文必须由发布单元覆盖。 */
export function assertPublishedEnd(text: string, end: number, channel: MessageChannel): void {
  if (channel === "phone" ? end !== text.length : /[^\s”’」』"')）】*]/u.test(text.slice(end))) {
    throw new Error("OUTPUT_SEGMENT_INVALID");
  }
}

export interface InterruptedObservation {
  sourceEvidenceIds: readonly string[];
  kind: "utterance" | "visible_action";
  text: string;
  status: "interrupted";
}

/** 只投影闭合原话和明确的可见动作，不推演承诺的履行结果，也不向提取器提供写入能力。 */
type ObservationSource = {
  /** 群聊另可接续已发生的物件交接和离场，不扩大单聊可观察动作范围。 */
  room?: boolean;
  publishedText: string;
  units: readonly (Pick<PublishedUnit, "startOffset" | "endOffset" | "kind"> & {
    performance: Pick<PublishedPerformance, "otherSpeaker"> | null;
  })[];
};
function* closedObservations(output: ObservationSource): Generator<Omit<InterruptedObservation, "sourceEvidenceIds">> {
  for (const unit of output.units) {
    if (unit.kind === "literal" || unit.performance?.otherSpeaker) continue;
    const text = output.publishedText.slice(unit.startOffset, unit.endOffset).trim();
    if (!text || /(?:…|\.{2,})[。！？!?~～]*[”’」』"]*$/u.test(text)) continue;
    if (unit.kind === "narration") {
      // 叙述还可包含想法、预期或引文。只接纳明确完成的动作描写。
      if (/(?:想|觉得|准备|打算|将要|可能|似乎|如果|假如|没有|并未|并不|不会|还没|要是|[“「『])/u.test(text) ||
          !/(?:点头|点了点头|摇头|摇了摇头|挥手|挥了挥手|挥挥手|递给|递过|放下|拿起|站起|坐下|推开|关上|走进|走到|转身|抬手|抬起|低头|笑了)/u.test(text) &&
          !(output.room && /放进|装进|收起|交给|接过|离开了|走出了|独自(?:去了|进入|前往了)/u.test(text))) continue;
    } else if (!/[。？！.!?~～][”’」』"]*$/u.test(text)) continue;
    yield { kind: unit.kind === "narration" ? "visible_action" : "utterance", text, status: "interrupted" };
  }
}

export function hasInterruptedObservation(output: ObservationSource): boolean {
  return !closedObservations(output).next().done;
}

export function interruptedObservations(output: ObservationSource, evidenceId: string): InterruptedObservation[] {
  return Array.from(closedObservations(output), item => ({ ...item, sourceEvidenceIds: [evidenceId] }));
}
