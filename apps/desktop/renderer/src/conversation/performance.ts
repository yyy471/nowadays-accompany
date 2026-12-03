/**
 * 对话演出状态机（FE-01 演示引擎）。
 * 维护消息句段、推进游标与过场图任务；真实联调由数据接入层替换，页面只读快照。
 */
import type { PerfRow } from './history';
import { seedMessages, replyFor, cleanAction } from './fixtures';

export type SceneLayerMode = 'background' | 'full_scene';
export type SceneStatus = 'generating' | 'succeeded' | 'failed';

export interface PerfScene {
  id: string;
  messageId: string;
  mode: SceneLayerMode;
  start: number;
  end: number;
  startSegmentId: string;
  endSegmentId: string;
  status: SceneStatus;
  source: 'manual' | 'auto';
  /** 真实后端任务的原始状态；演示引擎不填。 */
  taskStatus?: string;
  /** 实际送往生图服务的完整正向提示词（重生成弹窗预填使用）。 */
  prompt?: string | null;
  negativePrompt?: string;
  negativePromptSource?: 'snapshot' | 'role';
  planDescription?: string | null;
  rawPrompt?: boolean;
  errorCode?: string | null;
  errorSummary?: string | null;
  assetId?: string | null;
  assetUrl?: string | null;
}

export type PerformanceEventReason = 'initial' | 'send' | 'ready' | 'failed' | 'segment' | 'scene';

export interface PerformanceEvent {
  reason: PerformanceEventReason;
  id?: number;
  row?: PerfRow;
}

export interface PerformanceSnapshot {
  messages: PerfRow[];
  activeId: string | null;
  canAdvance: boolean;
  current: PerfRow | null;
  error: string;
  scenes: PerfScene[];
  availableRounds: Set<string>;
  /** 当前回复后续已就绪、等待推进的句段（真实接入层提供，演示引擎为空）。 */
  upcoming?: PerfRow[];
  /** 已发送但尚无任何可展示句段。 */
  awaiting?: boolean;
}

export interface PerformanceEngine {
  snapshot(): PerformanceSnapshot;
  send(value: string): boolean;
  advance(): boolean;
  requestScene(messageId: string, mode?: SceneLayerMode, source?: 'manual' | 'auto'): boolean;
  autoScene: boolean;
  dispose(): void;
}

interface PerformanceLine {
  text?: string;
  action?: string;
  sprite?: string;
  ordinal?: number;
}

interface ActiveRun {
  id: string;
  lines: PerformanceLine[];
  createdAt: number;
  ready: number;
  shown: number;
  finished: boolean;
  interrupted: boolean;
}

type TimerHandle = ReturnType<typeof setTimeout>;

export class ConversationPerformance implements PerformanceEngine {
  scenario: string | null;
  onChange: (snapshot: PerformanceSnapshot, event: PerformanceEvent) => void;
  clock: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
  messages: PerfRow[];
  scenes: Map<string, PerfScene>;
  timers: Set<TimerHandle>;
  turn: number;
  serial: number;
  active: ActiveRun | null;
  current: PerfRow | null;
  error: string;
  autoScene: boolean;

  constructor({
    scenario = null,
    onChange = () => {},
    clock = globalThis,
  }: {
    scenario?: string | null;
    onChange?: (snapshot: PerformanceSnapshot, event: PerformanceEvent) => void;
    clock?: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
  } = {}) {
    this.scenario = scenario;
    this.onChange = onChange;
    this.clock = clock;
    this.messages = [];
    this.scenes = new Map();
    this.timers = new Set();
    this.turn = 0;
    this.serial = 0;
    this.active = null;
    this.current = null;
    this.error = '';
    this.autoScene = false;
    if (scenario !== 'empty') {
      for (const message of seedMessages(Date.now(), scenario === 'long')) {
        const messageId = `history-${message.id}`;
        let ordinal = 0;
        if (message.action) {
          this.addRow(messageId, { action: message.action, ordinal: ordinal++ }, message.createdAt);
        }
        const paragraphs = message.role === 'assistant' ? message.text.split(/\n\s*\n/u) : [message.text];
        for (const text of paragraphs) {
          this.addRow(messageId, { text, ordinal: ordinal++ }, message.createdAt, message.role);
        }
      }
    }
  }

  addRow(messageId: string, content: PerformanceLine, createdAt: number, role: 'user' | 'assistant' = 'assistant'): PerfRow {
    const ordinal = content.ordinal ?? 0;
    const row: PerfRow = {
      id: ++this.serial,
      messageId,
      segmentId: `${messageId}-${ordinal}`,
      ordinal,
      role,
      text: content.text ?? '',
      action: content.action ?? '',
      actionVisible: Boolean(content.action),
      sprite: content.sprite ?? null,
      status: 'completed',
      createdAt
    };
    this.messages.push(row);
    return row;
  }

  snapshot(): PerformanceSnapshot {
    return {
      messages: this.messages.map(row => ({ ...row })),
      activeId: this.active?.id ?? null,
      canAdvance: this.active ? this.active.shown < this.active.ready : false,
      current: this.current,
      error: this.error,
      scenes: Array.from(this.scenes.values()),
      availableRounds: new Set(this.messages.filter(row => row.role === 'assistant' &&
        (row.messageId !== this.active?.id || this.active.finished)).map(row => row.messageId))
    };
  }

  emit(reason: PerformanceEventReason, row?: PerfRow): void {
    this.onChange(this.snapshot(), { reason, id: row?.id, row });
  }

  later(delay: number, callback: () => void): void {
    const timerId = this.clock.setTimeout(() => {
      this.timers.delete(timerId);
      callback();
    }, delay);
    this.timers.add(timerId);
  }

  send(value: string): boolean {
    const text = value.trim();
    if (!text || this.active) return false;
    const runId = `turn-${++this.turn}`;
    const createdAt = Date.now();
    this.error = '';
    this.current = null;
    this.addRow(`user-${this.turn}`, { text }, createdAt, 'user');
    const reply = replyFor(text, this.turn);
    const [first, ...rest] = reply.text.split(/\n\s*\n/u);
    const lines: PerformanceLine[] = [{ text: first, sprite: 'pose-1' }];
    if (this.scenario !== 'single') {
      if (reply.action) lines.push({ action: cleanAction(reply.action), sprite: 'pose-2' });
      for (const next of rest) lines.push({ text: next });
    }
    const run: ActiveRun = { id: runId, lines, createdAt, ready: 0, shown: 0, finished: false, interrupted: false };
    this.active = run;
    this.emit('send');
    if (this.scenario === 'failure') {
      this.later(480, () => {
        if (this.active !== run) return;
        this.active = null;
        this.error = '这轮回复暂时没有送达，可以再发一条。';
        this.emit('failed');
      });
      return true;
    }
    this.later(440, () => this.receive(run));
    return true;
  }

  receive(run: ActiveRun): void {
    if (this.active !== run) return;
    run.ready += 1;
    if (this.scenario === 'interrupted' && run.ready === 2) {
      run.lines.length = 2;
      run.interrupted = true;
    }
    run.finished = run.ready === run.lines.length;
    if (run.shown === 0) this.advance();
    else this.emit('ready');
    if (run.finished && this.autoScene && !run.interrupted) {
      this.requestScene(run.id, this.turn % 2 ? 'background' : 'full_scene', 'auto');
    }
    if (!run.finished) this.later(this.scenario === 'slow' ? 1550 : 700, () => this.receive(run));
  }

  advance(): boolean {
    const run = this.active;
    if (!run || run.shown >= run.ready) return false;
    const ordinal = run.shown++;
    const row = this.addRow(run.id, { ...run.lines[ordinal], ordinal }, run.createdAt);
    this.current = row;
    if (run.finished && run.shown === run.lines.length) {
      if (run.interrupted) row.status = 'interrupted';
      this.active = null;
    }
    this.emit('segment', row);
    return true;
  }

  requestScene(messageId: string, mode: SceneLayerMode = 'background', source: 'manual' | 'auto' = 'manual'): boolean {
    const rows = this.messages.filter(row => row.messageId === messageId && row.role === 'assistant');
    const run = this.active?.id === messageId ? this.active : null;
    if (rows.length === 0 || (run && !run.finished) || !['background', 'full_scene'].includes(mode)) return false;
    const id = `${messageId}:${mode}`;
    const existing = this.scenes.get(id);
    if (existing && existing.status !== 'failed') return true;
    const start = rows[0].ordinal;
    // 本轮仍在演出时以整轮句段数为终点，避免晚段超出区间后无法自动呈现。
    const end = Math.max(start, (run ? run.lines.length : rows.length) - 1);
    const scene: PerfScene = {
      id,
      messageId,
      mode,
      start,
      end,
      startSegmentId: `${messageId}-${start}`,
      endSegmentId: `${messageId}-${end}`,
      status: 'generating',
      source
    };
    this.scenes.set(id, scene);
    this.emit('scene');
    this.later(this.scenario === 'slow' ? 3200 : 1400, () => {
      this.scenes.set(id, { ...scene, status: this.scenario === 'scene-failure' ? 'failed' : 'succeeded' });
      this.emit('scene');
    });
    return true;
  }

  dispose(): void {
    for (const timerId of this.timers) this.clock.clearTimeout(timerId);
    this.timers.clear();
  }
}
