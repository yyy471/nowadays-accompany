import { api } from '../api';
import type { PresentationAck } from '../../../../backend/src/domain/conversation-stream';
import type { PerfRow } from './history';

type Progress = Pick<PresentationAck, 'executionId' | 'outputEpoch' | 'throughOrdinal' | 'lastAudioOrdinal'>;
type Output = Pick<Progress, 'executionId' | 'outputEpoch'> & { messageId: string };

/** 每次打开窗口独享。保留最后一轮的身份，末句并入历史后才触发的 onplaying 也能对账。 */
export class PresentationProgress {
  private current?: Output & Progress;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly roleId: string, private readonly windowId: string, readonly clientId: string) {}

  private bind(output: Output): Output & Progress {
    const previous = this.current;
    if (previous && previous.messageId === output.messageId && previous.executionId === output.executionId &&
        previous.outputEpoch === output.outputEpoch) return previous;
    this.flush();
    return this.current = { ...output, throughOrdinal: 0 };
  }

  /** ACK 可能还在防抖或传输中。同一输出保留本地更靠前的真实进度。 */
  restore(output: Output, count: number, ack?: PresentationAck | null) {
    const previous = this.current;
    const progress = this.bind(output);
    const valid = ack && ack.clientId === this.clientId && ack.windowId === this.windowId &&
      ack.executionId === output.executionId && ack.outputEpoch === output.outputEpoch &&
      Number.isSafeInteger(ack.throughOrdinal) && ack.throughOrdinal >= 0 && ack.throughOrdinal <= count;
    // 首次打开仅揭示首句，快照本身不触发自动播报。
    const shown = valid ? ack.throughOrdinal : previous === progress ? 0 : Math.min(1, count);
    progress.throughOrdinal = Math.min(count, Math.max(progress.throughOrdinal, shown));
    if (valid && ack.lastAudioOrdinal !== undefined && Number.isSafeInteger(ack.lastAudioOrdinal) &&
        ack.lastAudioOrdinal <= ack.throughOrdinal && ack.lastAudioOrdinal > (progress.lastAudioOrdinal ?? 0)) {
      progress.lastAudioOrdinal = ack.lastAudioOrdinal;
    }
    return progress.throughOrdinal;
  }

  shown(output: Output, through: number) {
    const progress = this.bind(output);
    if (through <= progress.throughOrdinal) return;
    progress.throughOrdinal = through;
    this.schedule();
  }

  canAutoPlay(row: PerfRow) {
    const progress = this.current;
    return !progress || progress.messageId !== row.messageId || row.ordinal + 1 > (progress.lastAudioOrdinal ?? 0);
  }

  audioStarted(row: PerfRow) {
    const progress = this.current;
    // 界面句段从 0 编号，发布单元及两种确认从 1 编号。
    const ordinal = row.ordinal + 1;
    if (!progress || progress.messageId !== row.messageId || !Number.isSafeInteger(ordinal) ||
        ordinal <= (progress.lastAudioOrdinal ?? 0) || ordinal > progress.throughOrdinal) return;
    progress.lastAudioOrdinal = ordinal;
    this.schedule();
  }

  private schedule() {
    if (this.timer === undefined) this.timer = setTimeout(() => this.flush(), 100);
  }

  flush() {
    if (this.timer === undefined || !this.current) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const { executionId, outputEpoch, throughOrdinal, lastAudioOrdinal } = this.current;
    const path = `/v1/roles/${encodeURIComponent(this.roleId)}/windows/${encodeURIComponent(this.windowId)}/presentation-ack`;
    void api(path, { method: 'POST', body: { clientId: this.clientId, executionId, outputEpoch, throughOrdinal, lastAudioOrdinal } })
      .catch(() => { /* 阅读与播报不等待回执，后续推进会携带完整进度。 */ });
  }
}
