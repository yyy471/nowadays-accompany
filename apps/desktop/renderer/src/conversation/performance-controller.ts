import type { PerfRow } from './history';
import type { StageRevealBridge, StageRevealRequest } from './stage-reveal';
import { spriteForRow } from './window-model';

export interface PerformanceAnchor {
  readonly scopeId: string;
  readonly epoch: number;
  readonly messageId: string;
  readonly segmentId: string;
  readonly ordinal: number;
  readonly revision: number;
}

function matches(a: PerformanceAnchor | null | undefined, b: PerformanceAnchor) {
  return a?.scopeId === b.scopeId && a.epoch === b.epoch && a.messageId === b.messageId &&
    a.segmentId === b.segmentId && a.ordinal === b.ordinal && a.revision === b.revision;
}

function rowKey(row: PerfRow) {
  return JSON.stringify([row.messageId, row.segmentId, row.ordinal, row.text, row.action, row.otherSpeaker,
    row.format, row.outfitId, row.homeAssetId, row.sprite, row.spriteMotion, row.background, row.voiceEmotion]);
}

type Frame = Omit<StageRevealRequest, 'key'>;
type Reading = { anchor: PerformanceAnchor; key: string };
type Preparation = Reading & { sprite: string | null; ready: boolean; done: Promise<void>; finish: () => void };

/** 一次开窗一份。只有揭示闸和恢复阅读能移动阅读指针，音频只能开关当前句的演出。 */
export class PerformanceController {
  private serial = 0;
  private reading: Reading | null = null;
  private preparing: Preparation | null = null;
  private speaking: PerformanceAnchor | null = null;
  private disposed = false;

  constructor(private readonly options: {
    scopeId: string;
    epoch: number;
    stage: StageRevealBridge;
    cancelPending: (messageId?: string) => void;
    onAudio: (anchor: PerformanceAnchor | null) => void;
  }) {}

  private anchor(row: PerfRow, epoch = this.options.epoch): PerformanceAnchor {
    return Object.freeze({ scopeId: this.options.scopeId, epoch, messageId: row.messageId,
      segmentId: row.segmentId, ordinal: row.ordinal, revision: ++this.serial });
  }

  /** 已经显示的快照不触发自动播报。补标换版时，旧音频仍可自然结束。 */
  restore(row: PerfRow | null, epoch?: number) {
    if (this.disposed || this.preparing) return;
    if (!row) {
      this.silence();
      this.reading = null;
      return;
    }
    const key = rowKey(row);
    if (this.reading?.key === key && (epoch === undefined || epoch === this.reading.anchor.epoch)) return;
    this.silence();
    this.reading = { key, anchor: this.anchor(row, epoch) };
  }

  /** 在领取播放意图时捕获，不能等 onplaying 到来才拿当时的阅读指针。 */
  capture(row: PerfRow): PerformanceAnchor | undefined {
    return !this.preparing && this.reading?.key === rowKey(row) ? this.reading.anchor : undefined;
  }

  present(frame: Frame, epoch?: number) {
    if (this.disposed) return;
    if (!frame.row) {
      this.cancel();
      frame.run();
      return;
    }
    const key = rowKey(frame.row);
    if (this.preparing?.key === key && this.preparing.anchor.epoch === (epoch ?? this.options.epoch) &&
        this.preparing.sprite === spriteForRow(frame.rows, frame.row)) {
      return this.preparing.done;
    }
    return this.prepare(this.anchor(frame.row, epoch), frame);
  }

  prepare(anchor: PerformanceAnchor, frame?: Frame): Promise<void> {
    if (this.disposed || anchor.scopeId !== this.options.scopeId) return Promise.resolve();
    if (this.preparing && matches(this.preparing.anchor, anchor)) return this.preparing.done;
    this.serial = Math.max(this.serial, anchor.revision);
    if (this.preparing || this.reading) this.cancel();
    else this.options.cancelPending();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const next: Preparation = { anchor, done, finish, key: frame?.row ? rowKey(frame.row) : '',
      sprite: frame ? spriteForRow(frame.rows, frame.row) : null, ready: !frame };
    this.preparing = next;
    if (!frame) {
      finish();
      return done;
    }
    // 热图/无图必须同步提交，不能用 await 人为推迟一个微任务。
    this.options.stage.request({ ...frame, key: JSON.stringify(anchor), run: () => {
      if (this.preparing !== next || this.disposed) return;
      next.ready = true;
      this.reveal(anchor);
      frame.run();
    } });
    return done;
  }

  reveal(anchor: PerformanceAnchor) {
    const next = this.preparing;
    if (!next?.ready || !matches(next.anchor, anchor) || this.disposed) return;
    this.preparing = null;
    this.reading = { anchor, key: next.key };
    next.finish();
  }

  audioStarted(anchor: PerformanceAnchor) {
    if (this.disposed || this.preparing || !matches(this.reading?.anchor, anchor)) return false;
    if (!matches(this.speaking, anchor)) {
      this.speaking = anchor;
      this.options.onAudio(anchor);
    }
    return true;
  }

  audioEnded(anchor: PerformanceAnchor) {
    if (matches(this.speaking, anchor)) this.silence();
  }

  private silence() {
    if (this.speaking) this.options.onAudio(null);
    this.speaking = null;
  }

  skip(anchor: PerformanceAnchor, messageId?: string) {
    const next = this.preparing;
    if (next && matches(next.anchor, anchor)) {
      this.options.stage.cancel();
      next.finish();
      this.preparing = null;
    } else if (matches(this.reading?.anchor, anchor)) {
      this.silence();
      this.reading = null;
    } else return;
    this.options.cancelPending(messageId);
  }

  cancel(messageId?: string) {
    for (const item of [this.preparing, this.reading]) {
      if (item && (!messageId || item.anchor.messageId === messageId)) this.skip(item.anchor, messageId);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
  }
}
