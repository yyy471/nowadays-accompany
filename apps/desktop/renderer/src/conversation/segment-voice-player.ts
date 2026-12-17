import { apiBinary, ApiError } from '../api';
import { errorText } from '../lib/error-text';
import type { PerfRow } from './history';
import { canAutoSpeak, isSpeakable, normalizeVoiceEmotion, segmentSpeechKey } from './segment-voice-key';
import type { PerformanceAnchor } from './performance-controller';

const MAX_CACHE = 48;
export const AUTO_DEBOUNCE_MS = 220;
const DISABLED_MESSAGE = '角色语音已停用，启用后才能播放对话语音。';

type SpeechResult = { url: string } | { error: string } | null;
type Request = {
  segmentId: string;
  messageId: string;
  controller: AbortController;
  promise: Promise<SpeechResult>;
};
type Playback = { key: string; element: HTMLAudioElement; anchor?: PerformanceAnchor };
type Intent = { key: string; row: PerfRow; automatic: boolean; anchor?: PerformanceAnchor };

function releasePlayer({ element }: Playback) {
  element.onplaying = element.onended = element.onerror = null;
  element.pause();
  element.removeAttribute('src');
  element.load();
}

function fetchSpeech(roleId: string, windowId: string, row: PerfRow, signal: AbortSignal) {
  const emotion = normalizeVoiceEmotion(row.voiceEmotion);
  return apiBinary(
    `/v1/roles/${encodeURIComponent(roleId)}/windows/${encodeURIComponent(windowId)}/segments/${encodeURIComponent(row.segmentId)}/speech`,
    { method: 'POST', signal, body: emotion ? { emotion } : {} },
  );
}

/** 每个会话独立持有音频、请求及播放意图。只有 onplaying 才把候选切为在播。 */
export class SegmentVoicePlayer {
  private roleId = '';
  private windowId: string | null = null;
  private revision = 'unknown';
  private available: boolean | null = null;
  private readonly cache = new Map<string, { url: string; messageId: string }>();
  private readonly requests = new Map<string, Request>();
  private playing: Playback | null = null;
  private candidate: Playback | null = null;
  private intent: Intent | null = null;
  private timer: number | undefined;

  constructor(private readonly events: {
    availability(value: boolean | null, reason: string | null): void;
    pending(id: number | null): void;
    playing(id: number | null): void;
    capture?(row: PerfRow): PerformanceAnchor | undefined;
    started?(row: PerfRow, anchor?: PerformanceAnchor): void;
    ended?(anchor: PerformanceAnchor): void;
    notify(message: string): void;
  }) {}

  private setAvailable(value: boolean | null, reason = '服务暂不可用') {
    this.available = value;
    this.events.availability(value, value === false ? reason : null);
  }

  reset(roleId: string, windowId: string | null) {
    this.release();
    this.roleId = roleId;
    this.windowId = windowId;
    this.revision = 'unknown';
    this.setAvailable(null);
  }

  configure(revision: string, enabled: boolean, reason?: string) {
    if (this.revision !== revision || !enabled) {
      // 首次配置读取与用户点播可能交叠，按新配置重新领取未开始的请求。
      const waiting = this.revision === 'unknown' ? this.intent : null;
      this.release();
      this.revision = revision;
      this.setAvailable(enabled, reason);
      if (waiting && enabled) this.play(waiting.row, waiting.automatic);
    } else {
      this.setAvailable(true);
    }
  }

  private key(row: PerfRow) {
    return segmentSpeechKey({ roleId: this.roleId, windowId: this.windowId ?? '', voiceRevision: this.revision,
      segmentId: row.segmentId, text: row.text, emotion: row.voiceEmotion });
  }

  private remove(key: string) {
    const entry = this.cache.get(key);
    if (entry) URL.revokeObjectURL(entry.url);
    this.cache.delete(key);
    const request = this.requests.get(key);
    this.requests.delete(key);
    request?.controller.abort();
  }

  private ensure(row: PerfRow, manual = false): Promise<SpeechResult> {
    if (!this.roleId || !this.windowId || (!manual && !this.available)) return Promise.resolve(null);
    const key = this.key(row);
    const cached = this.cache.get(key);
    if (cached && this.available) return Promise.resolve({ url: cached.url });
    const running = this.requests.get(key);
    if (running) return running.promise;
    const controller = new AbortController();
    // 移除或替换请求时同步撤销所有权，即使传输忽略 abort，也不能回填或改写可用性。
    const current = () => this.requests.get(key)?.controller === controller;
    const promise = fetchSpeech(this.roleId, this.windowId, row, controller.signal).then(blob => {
      if (!current()) return null;
      if (!blob.size) throw new Error('这段语音暂时是空的。');
      if (manual) this.setAvailable(true);
      const url = URL.createObjectURL(blob);
      if (cached) URL.revokeObjectURL(cached.url);
      this.cache.set(key, { url, messageId: row.messageId });
      if (this.cache.size > MAX_CACHE) {
        for (const old of this.cache.keys()) {
          if (old !== this.playing?.key && old !== this.intent?.key) {
            this.remove(old);
            break;
          }
        }
      }
      return { url };
    }).catch(error => {
      if (!current()) return null;
      if (error instanceof ApiError && (error.code === 'VOICE_DISABLED' || error.code === 'VOICE_NOT_CONFIGURED')) {
        const disabled = error.code === 'VOICE_DISABLED';
        this.setAvailable(false, disabled ? '语音已停用' : '尚未配置音色');
        return { error: disabled ? DISABLED_MESSAGE : errorText(error) };
      }
      this.setAvailable(false);
      return { error: '服务暂不可用。' + errorText(error) };
    }).finally(() => { if (current()) this.requests.delete(key); });
    this.requests.set(key, { controller, promise, segmentId: row.segmentId, messageId: row.messageId });
    return promise;
  }

  private discardSuperseded(segmentId: string, key: string | null) {
    for (const [old, request] of this.requests) {
      if (request.segmentId === segmentId && old !== key) this.remove(old);
    }
  }

  /** 补标可能发生在防抖、合成或浏览器缓冲期间。已经开始的播放不再持有 intent。 */
  sync = (rows: readonly PerfRow[]) => {
    for (const row of rows) {
      const key = isSpeakable(row) ? this.key(row) : null;
      this.discardSuperseded(row.segmentId, key);
      const intent = this.intent;
      if (intent?.row.segmentId !== row.segmentId) continue;
      if (intent.key === key) {
        // 同一语音键只补齐当前行演出修订，历史点播不能借新指针取得舞台所有权。
        if (intent.anchor) intent.anchor = this.events.capture?.(row);
        intent.row = row;
        continue;
      }
      if (key && (!intent.automatic || canAutoSpeak(row))) this.play(row, intent.automatic);
      else this.cancelPending();
    }
  };

  prefetch = (rows: readonly PerfRow[]) => {
    this.sync(rows);
    const candidates = rows.filter(canAutoSpeak);
    const keep = new Set(candidates.map(row => this.key(row)));
    // 快进越过的预取即使还没成为待播意图，也不再占用合成槽或回写服务状态。
    for (const key of this.requests.keys()) {
      if (!keep.has(key) && key !== this.intent?.key) this.remove(key);
    }
    for (const row of candidates) void this.ensure(row);
  };

  cancelPending = () => {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    const key = this.intent?.key;
    this.intent = null;
    if (key && this.requests.has(key)) this.remove(key);
    if (this.candidate) releasePlayer(this.candidate);
    this.candidate = null;
    this.events.pending(null);
  };

  private stopPlaying() {
    const previous = this.playing;
    if (!previous) return;
    this.playing = null;
    releasePlayer(previous);
    if (previous.anchor) this.events.ended?.(previous.anchor);
    this.events.playing(null);
  }

  stop = () => {
    this.cancelPending();
    this.stopPlaying();
  };

  invalidateMessage = (messageId: string) => {
    if (this.playing && this.cache.get(this.playing.key)?.messageId === messageId) this.stopPlaying();
    if (this.intent?.row.messageId === messageId) this.cancelPending();
    for (const [key, item] of this.requests) if (item.messageId === messageId) this.remove(key);
    for (const [key, item] of this.cache) if (item.messageId === messageId) this.remove(key);
  };

  release = () => {
    this.stop();
    for (const key of this.requests.keys()) this.remove(key);
    for (const key of this.cache.keys()) this.remove(key);
  };

  play = (row: PerfRow, automatic = false) => {
    if (!(automatic ? canAutoSpeak(row) : isSpeakable(row))) return;
    const anchor = this.events.capture?.(row);
    if (automatic && this.events.capture && !anchor) return;
    this.cancelPending();
    const intent: Intent = this.intent = { key: this.key(row), row, automatic, anchor };
    this.discardSuperseded(row.segmentId, intent.key);
    const start = () => {
      this.timer = undefined;
      if (this.intent !== intent) return;
      if (automatic && !this.available) {
        if (this.available === false) this.cancelPending();
        return;
      }
      this.events.pending(row.id);
      void this.ensure(row, !automatic).then(result => {
        if (this.intent !== intent) return;
        if (!result || 'error' in result) {
          this.cancelPending();
          if (result && !automatic) this.events.notify(result.error);
          return;
        }
        const element = new Audio(result.url);
        const next: Playback = this.candidate = { element, key: intent.key };
        element.onplaying = () => {
          if (this.intent !== intent || this.candidate !== next) return;
          if (automatic && this.events.capture && (!intent.anchor || this.events.capture(intent.row) !== intent.anchor)) {
            this.cancelPending();
            return;
          }
          this.candidate = this.intent = null;
          this.stopPlaying();
          next.anchor = intent.anchor;
          this.playing = next;
          this.events.pending(null);
          this.events.playing(row.id);
          this.events.started?.(intent.row, next.anchor);
        };
        const finish = (failed: boolean) => {
          if (this.candidate === next) this.cancelPending();
          else if (this.playing === next) this.stopPlaying();
          else return;
          if (failed && !automatic) this.events.notify('这句语音暂时播不出来。');
        };
        element.onended = () => finish(false);
        element.onerror = () => finish(true);
        void element.play().catch(() => finish(true));
      });
    };
    if (automatic) this.timer = window.setTimeout(start, AUTO_DEBOUNCE_MS);
    else start();
  };
}
