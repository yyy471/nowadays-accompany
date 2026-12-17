import { assertOutputRange, type PublishedOutputView } from "../domain/execution-output.js";
import type { SynthesizedAudio } from "../domain/voice.js";
import type { SpeechCapabilities, StreamingSpeechSession } from "./speech-capabilities.js";
import { MAX_TTS_AUDIO_BYTES } from "./transport.js";

export interface SpeechTarget {
  readonly executionId: string;
  readonly outputEpoch: number;
  readonly segmentId: string;
  readonly generationId: number;
}

export interface SpeechFrame extends SynthesizedAudio {
  /** 流式适配器按音频帧上报时长，绝不能把累计时长重复相加。 */
  durationMs: number;
  hallucination?: boolean;
  /** 若适配器能确证已发声的正文前缀，用于拒绝越出本段的额外词句。 */
  spokenPrefix?: string;
}

export type SpeechSkipReason = "short_interjection" | "empty_audio" | "excessive_audio" |
  "hallucination" | "synthesis_failed" | "cancel_failed";

export interface SpeechPlayback {
  enqueue(generationId: number, audio: SynthesizedAudio): void;
  /** 只清理待播缓冲，已经开始的语音仍由演出端控制。 */
  clearBuffered(generationId: number): void;
  onSkip(generationId: number, reason: SpeechSkipReason): void;
}

export interface PublishedSpeechPorts extends SpeechPlayback {
  capabilities: Readonly<SpeechCapabilities>;
  readPublished(executionId: string, outputEpoch: number, segmentId: string): PublishedOutputView | null;
  synthesizeSegment(segmentId: string, signal: AbortSignal): Promise<SynthesizedAudio>;
  openSession?(input: {
    target: SpeechTarget; signal: AbortSignal; emotion: string | null; onAudio(frame: SpeechFrame): void;
  }): StreamingSpeechSession;
}

export function cleanSpeechTextForTts(text: string): string {
  return text.trim()
    .replace(/^(?:“([^”]*)”|「([^」]*)」|『([^』]*)』|"([^"]*)")$/u, (_match, ...groups: unknown[]) =>
      groups.slice(0, 4).find((value): value is string => typeof value === "string") ?? "")
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__|`([^`\n]+)`|\[([^\]\n]+)\]\([^\s)\n]+\)/gu, "$1$2$3$4")
    .replace(/\s+/gu, " ")
    .trim();
}

const interjection = /^[嗯啊哦唉哎呀诶咦哈哼噢欸]{1,2}[，、,。！？!?…~～.]*$/u;

/** 只在第一句考虑短停顿，停顿后的长句不按逗号拆碎，也不拆开小数和连续标点。 */
export function speechPhrases(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/(?:[。！？!?；;…]+|\.+(?!\d)|[，,](?!\d))[”’」』)）"]*/gu)) {
    const end = match.index + match[0].length;
    const part = text.slice(start, end);
    if (/^[，,]/u.test(match[0]) && (parts.length || [...part.trim()].length < 4)) continue;
    if (interjection.test(part.trim())) continue;
    parts.push(part);
    start = end;
  }
  if (text.slice(start).trim()) parts.push(text.slice(start));
  else if (start < text.length && parts.length) parts[parts.length - 1] += text.slice(start);
  return parts;
}

interface Playback {
  id: number;
  controller: AbortController;
  session?: StreamingSpeechSession;
  closed: boolean;
  started: boolean;
  bytes: number;
  duration: number;
}

/** 每个播放窗口独享。只按发布锚点取回原文，调用方没有直接提交模型分片的入口。 */
export class PublishedSpeechStreamer {
  private current?: Playback;
  private generation = -1;

  constructor(private readonly ports: PublishedSpeechPorts) {}

  private stop(play: Playback, reason?: SpeechSkipReason): Promise<void> {
    if (play.controller.signal.aborted) return Promise.resolve();
    play.controller.abort();
    this.ports.clearBuffered(play.id);
    if (reason) this.ports.onSkip(play.id, reason);
    if (play.closed || !play.session) return Promise.resolve();
    return this.cancelSession(play, play.session);
  }

  private async cancelSession(play: Playback, session: StreamingSpeechSession) {
    try { await session.cancel(); }
    catch { this.ports.onSkip(play.id, "cancel_failed"); }
  }

  /** 入队不代表已经实播。迟到的播放通知不能在动作期间重新开声。 */
  audioStarted(generationId: number): boolean {
    const play = this.current;
    if (!play || play.id !== generationId || !play.bytes || play.controller.signal.aborted) return false;
    play.started = true;
    return true;
  }

  cancel(generationId = this.current?.id): Promise<void> {
    const play = this.current;
    return play && play.id === generationId ? this.stop(play) : Promise.resolve();
  }

  async play(target: SpeechTarget): Promise<void> {
    const { generationId: id, executionId, outputEpoch, segmentId } = target;
    if (!Number.isSafeInteger(id) || id < 0) throw Error("SPEECH_GENERATION_INVALID");
    if (id <= this.generation) return;
    const source = this.ports.readPublished(executionId, outputEpoch, segmentId);
    const unit = source?.units?.find(u => u.segmentId === segmentId);
    if (!source || !unit || !segmentId || !source.messageId || source.channel !== "scene" ||
        !executionId || !Number.isSafeInteger(outputEpoch) || typeof source.publishedText !== "string" ||
        !Number.isSafeInteger(source.publishedOrdinal) || !Number.isSafeInteger(unit.ordinal) ||
        !["open", "completed", "interrupted"].includes(source.state) || source.publishedEnd !== source.publishedText.length ||
        source.executionId !== executionId || source.outputEpoch !== outputEpoch || unit.executionId !== executionId ||
        unit.outputEpoch !== outputEpoch || unit.ordinal < 1 || unit.ordinal > source.publishedOrdinal ||
        !Number.isSafeInteger(unit.publicationEventId) || unit.publicationEventId < 1) throw Error("SPEECH_NOT_PUBLISHED");
    // 动作、旁白与配角不会取代本角色已经开始的语音。
    if (unit.kind !== "speech" || unit.performance?.otherSpeaker) {
      this.generation = id;
      if (this.current && !this.current.started) await this.stop(this.current);
      return;
    }
    assertOutputRange(source.publishedText, unit.startOffset, unit.endOffset);
    const text = cleanSpeechTextForTts(source.publishedText.slice(unit.startOffset, unit.endOffset));
    if (!text) throw Error("SPEECH_EMPTY_TEXT");
    const old = this.current;
    const play: Playback = { id, controller: new AbortController(), closed: false, started: false, bytes: 0, duration: 0 };
    this.current = play;
    this.generation = id;
    // 旧连接的取消确认不能阻塞新句。先换代，再撤销，连同步触发的尾帧也会失效。
    if (old) void this.stop(old);
    const signal = play.controller.signal;
    const active = () => this.current === play && !signal.aborted && !play.closed;
    const durationLimit = Math.min(180_000, 3_000 + [...text].length * 1_200);
    const accept = (audio: SynthesizedAudio, frame?: SpeechFrame) => {
      if (!active()) return;
      play.bytes += audio.data.byteLength;
      play.duration += frame?.durationMs ?? 0;
      if (frame?.hallucination || (frame?.spokenPrefix !== undefined && !text.startsWith(frame.spokenPrefix))) {
        return void this.stop(play, "hallucination");
      }
      if (!audio.data.byteLength) return void this.stop(play, "empty_audio");
      if (play.bytes > MAX_TTS_AUDIO_BYTES || !Number.isFinite(play.duration) ||
          (frame && frame.durationMs <= 0) || play.duration > durationLimit) return void this.stop(play, "excessive_audio");
      this.ports.enqueue(id, audio);
    };
    const caps = this.ports.capabilities;
    try {
      if (!caps.streamingInput || !caps.streamingAudio || !caps.cancellation || !this.ports.openSession) {
        accept(await this.ports.synthesizeSegment(segmentId, signal));
      } else {
        if (interjection.test(text)) return this.stop(play, "short_interjection");
        const session = this.ports.openSession({ target: { generationId: id, executionId, outputEpoch, segmentId }, signal,
          emotion: caps.emotionControl ? unit.performance?.voiceEmotion ?? null : null, onAudio: frame => accept(frame, frame) });
        play.session = session;
        if (!active()) return this.cancelSession(play, session);
        for (const phrase of speechPhrases(text)) {
          if (!active()) return;
          await session.appendPublishedText(phrase);
        }
        if (!active()) return;
        await session.finish();
      }
      if (active() && !play.bytes) await this.stop(play, "empty_audio");
    } catch {
      // 可能已有帧实播，失败时不自动整段重播。
      if (active()) await this.stop(play, "synthesis_failed");
    } finally { play.closed = true; }
  }
}
