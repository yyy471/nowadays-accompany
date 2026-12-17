/**
 * DL-206 舞台角色帧预加载：区分「当前句直出帧」与「后续句段预热帧」。
 *
 * 只有当前帧在短窗口内解码完成才允许直出；预热帧只解码、不展示。
 * 当前句无差分时不会产生 current 目标，调用方走默认立绘回退链，而不会把
 * 后续句段的差分误当成当前帧提前切换。超时/失败立即回退，本纪元不再重试，
 * 避免新句出现后再迟到切换到差分图。
 */
import { useEffect, useRef, useState } from 'react';
import type { StageCharacterFrame } from './ConversationStage';
import type { PerfRow } from './history';
import { spriteForRow } from './window-model';

export interface StageFrameTarget {
  /** 差分素材标识；用于定位 React 图片元素和区分缓存项。 */
  key: string;
  url: string;
  /**
   * true：当前可见句段应直出的帧；false：后续句段的预热帧。
   * 当前句无差分时列表里不会出现 current 目标，调用方据此走默认回退链。
   */
  current: boolean;
}

/** 冷缓存最多等这么久；超时即判失败并回退，之后不再补播晚到的切换。 */
export const STAGE_FRAME_DECODE_TIMEOUT_MS = 200;
/** 一次预留当前句和接下来的两段可见句段。 */
export const STAGE_FRAME_LOOKAHEAD = 3;

/**
 * 计算当前可见句段与后续待推进句段的差分图计划。
 *
 * 当前句永远先计算并带 current 标记；无差分时不产生 current 目标，
 * 因此后续句段的差分只会进入预热列表，不会被舞台当作当前帧。
 */
export function stageFrameTargets(
  rows: readonly PerfRow[],
  current: PerfRow | null,
  upcoming: readonly PerfRow[],
  resolveSprite: (assetId: string) => string,
  limit = STAGE_FRAME_LOOKAHEAD
): StageFrameTarget[] {
  const lookahead = upcoming.slice(0, Math.max(0, limit - 1));
  const all = lookahead.length ? [...rows, ...lookahead] : rows;
  const seen = new Set<string>();
  const targets: StageFrameTarget[] = [];
  const push = (row: PerfRow | null, isCurrent: boolean) => {
    if (!row || row.role !== 'assistant') return;
    const assetId = spriteForRow(all, row);
    if (!assetId) return;
    const url = resolveSprite(assetId);
    if (!url || seen.has(url)) return;
    seen.add(url);
    targets.push({ key: `${row.messageId}:${row.ordinal}:${assetId}`, url, current: isCurrent });
  };
  push(current, true);
  for (const row of lookahead) {
    if (targets.length >= limit) break;
    push(row, false);
  }
  return targets;
}

/**
 * 作用域纪元 + 有界解码账本。
 *
 * - 切角色/窗口/服饰时 {@link reset} 递增纪元并清空缓存，旧 Promise 与等待者立即失效。
 * - {@link begin} 阻止同一地址在同一纪元重复解码；{@link hasFailed} 记录超时/坏图，
 *   本纪元内不再重试。
 * - {@link waitFor} 是可供下一批 performance publish 复用的可 await 短窗口门。
 */
export class StageFrameGate {
  private epoch = 0;
  private scope: string;
  private ready = new Set<string>();
  private failed = new Set<string>();
  private inflight = new Map<string, AbortController>();
  private listeners = new Set<() => void>();

  constructor(scope = '') {
    this.scope = scope;
  }

  /** 切换作用域并清空本纪元缓存；返回递增后的纪元号。 */
  reset(scope?: string): number {
    if (scope !== undefined) this.scope = scope;
    this.epoch += 1;
    this.ready.clear();
    this.failed.clear();
    for (const job of this.inflight.values()) job.abort();
    this.inflight.clear();
    this.notify();
    return this.epoch;
  }

  currentEpoch(): number {
    return this.epoch;
  }

  /** 当前缓存的就绪/失败结果是否属于给定作用域；作用域变化后、reset 生效前返回 false。 */
  matchesScope(scope: string): boolean {
    return this.scope === scope;
  }

  isReady(url: string): boolean {
    return this.ready.has(url);
  }

  /** 本纪元内已判定失败或超时；不再重复解码，避免迟到补播。 */
  hasFailed(url: string): boolean {
    return this.failed.has(url);
  }

  /** 登记一次解码；已就绪、已失败或本纪元仍在途时返回 false（避免重复解码）。 */
  begin(url: string): boolean {
    if (this.ready.has(url) || this.failed.has(url) || this.inflight.has(url)) return false;
    this.inflight.set(url, new AbortController());
    return true;
  }

  /** 只有启动该次解码的调用方能撤销它；等候共享预热的揭示闸仅取消自己的等待。 */
  async decode(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const job = this.inflight.get(url);
    if (!job) return false;
    const epoch = this.epoch;
    const cancel = () => {
      if (this.inflight.get(url) === job) this.inflight.delete(url);
      job.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const ok = await decodeStageFrame(url, timeoutMs, job.signal);
      if (job.signal.aborted || this.inflight.get(url) !== job) return false;
      return this.settle(epoch, url, ok) && ok;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** 仅在启动解码时的纪元未失效时落账；返回是否被接受。 */
  settle(epoch: number, url: string, ok: boolean): boolean {
    if (epoch !== this.epoch) return false;
    this.inflight.get(url)?.abort();
    this.inflight.delete(url);
    if (ok) {
      // 本纪元已判失败（超时/坏图）的帧不接受迟到成功，避免揭示后补播切换。
      if (this.failed.has(url)) return true;
      this.ready.add(url);
    } else {
      this.failed.add(url);
      this.ready.delete(url);
    }
    this.notify();
    return true;
  }

  /**
   * 可 await 的短窗口门：等待这些帧全部就绪或失败，超时或作用域纠正即结束。
   * 返回窗口结束时是否全部就绪。调用方需通过 begin/settle 驱动解码。
   */
  waitFor(urls: readonly string[], timeoutMs = STAGE_FRAME_DECODE_TIMEOUT_MS, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    const pending = urls.filter(url => !this.ready.has(url) && !this.failed.has(url));
    if (pending.length === 0) return Promise.resolve(urls.every(url => this.ready.has(url)));
    const epoch = this.epoch;
    return new Promise<boolean>(resolve => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finish: (value: boolean) => void = () => {};
      const listener = () => {
        if (this.epoch !== epoch) {
          finish(false);
          return;
        }
        if (pending.every(url => this.ready.has(url) || this.failed.has(url))) {
          finish(pending.every(url => this.ready.has(url)));
        }
      };
      const abort = () => finish(false);
      finish = (value: boolean) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        this.listeners.delete(listener);
        signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      this.listeners.add(listener);
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => finish(false), timeoutMs);
      // 注册前可能已落账，立即检查一次。
      listener();
    });
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** 短时有界解码；超时、坏图或缺少 DOM 图片能力都返回 false。 */
export function decodeStageFrame(url: string, timeoutMs = STAGE_FRAME_DECODE_TIMEOUT_MS, signal?: AbortSignal): Promise<boolean> {
  if (typeof Image === 'undefined' || signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const image = new Image();
    const abort = () => finish(false);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      image.onload = image.onerror = null;
      if (!ok) image.removeAttribute?.('src');
      resolve(ok);
    };
    signal?.addEventListener('abort', abort, { once: true });
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    timer = setTimeout(() => finish(false), timeoutMs);
    image.src = url;
    try {
      void image.decode().then(() => finish(true), () => { /* onload 兜底 */ });
    } catch {
      /* 旧环境没有 decode() 时只依赖 onload/onerror。 */
    }
  });
}

/**
 * 组合原语：按当前纪元启动一次受控解码。
 * 已就绪直接返回，已失败/超时不再重试，在途则交给短窗口门等待。
 * 供非 React 调用方（下一批 performance publish）复用同一套门与作用域纠正。
 */
export async function loadStageFrame(
  gate: StageFrameGate,
  url: string,
  timeoutMs = STAGE_FRAME_DECODE_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (gate.isReady(url)) return true;
  if (gate.hasFailed(url)) return false;
  if (gate.begin(url)) return gate.decode(url, timeoutMs, signal);
  return gate.waitFor([url], timeoutMs, signal);
}

/**
 * 纯展示决策：
 * - 实时只展示「作用域有效且当前帧已就绪」的帧；未就绪/无差分/失效都返回 null，交给回退链。
 * - 非实时只认离开实时时的冻结帧，且必须与当前句标识和作用域一致；迟到落账无权换图。
 */
export function resolveStageFrame(options: {
  live: boolean;
  scoped: boolean;
  scope: string;
  current: StageFrameTarget | null;
  isReady: (url: string) => boolean;
  frozen: { scope: string; key: string; url: string } | null;
}): StageCharacterFrame | null {
  const { live, scoped, scope, current, isReady, frozen } = options;
  if (live) {
    return scoped && current && isReady(current.url) ? { url: current.url, key: current.key } : null;
  }
  return frozen && frozen.scope === scope && frozen.key === current?.key
    ? { url: frozen.url, key: frozen.key }
    : null;
}

/**
 * 维护当前可见帧的预解码与直出状态。
 *
 * - targets 中 `current: true` 的一项是当前句应直出的帧；没有则当前句无差分，返回 null 走回退链。
 * - `current: false` 的帧只预热解码，绝不会被当作当前帧提前展示。
 * - 当前帧在短窗口内解码成功才返回；超时/失败立即返回 null（回退），本纪元不再重试。
 * - 离开实时位置时冻结最后一帧；作用域变化或旧纪元 Promise 无权换图。
 *
 * 纪元只在 effect 中推进，render 期间不修改；解码账本阻止重复解码。
 */
export function useStageFrame(options: {
  /** 角色、窗口与服饰的组合作用域；变化时清空预解码缓存并纠正作用域。 */
  scope: string;
  live: boolean;
  targets: readonly StageFrameTarget[];
  /**
   * 可选：复用调用方的解码门（需为稳定实例）。下一批 performance publish 可用同一个门
   * `await waitFor(...)`，与 hook 共享纪元/在途账本，避免各自重复解码。缺省时 hook 内部创建。
   */
  gate?: StageFrameGate;
  /** 可供下一批 publish 复用的当前展示帧回调；仅在帧地址/标识变化时触发。 */
  onFrame?: (frame: StageCharacterFrame | null) => void;
}): StageCharacterFrame | null {
  const { scope, live, targets, gate: externalGate, onFrame } = options;
  const gateRef = useRef<StageFrameGate | null>(null);
  if (gateRef.current === null) gateRef.current = externalGate ?? new StageFrameGate(scope);
  const gate = gateRef.current;
  const [frozen, setFrozen] = useState<{ scope: string; key: string; url: string } | null>(null);
  const [, bump] = useState(0);

  // 作用域纠正：在 render 之后、解码 effect 之前推进纪元并清空旧缓存。
  // 首次挂载 gate 已绑定当前作用域，无需重置；只有真正的 scope 变化才换纪元。
  useEffect(() => {
    if (gate.matchesScope(scope)) return;
    gate.reset(scope);
    setFrozen(null);
    bump(value => value + 1);
  }, [gate, scope]);

  const scoped = gate.matchesScope(scope);
  const currentTarget = targets.find(target => target.current) ?? null;
  const currentReady = scoped && currentTarget !== null && gate.isReady(currentTarget.url);

  // 预热当前句与后续句段；账本保证同帧不重复解码，超时/失败不重试。
  const targetSignature = targets
    .map(target => `${target.current ? 'c' : 'p'}:${target.key}|${target.url}`)
    .join('\n');
  useEffect(() => {
    if (!live || !gate.matchesScope(scope)) return;
    const epoch = gate.currentEpoch();
    for (const target of targets) {
      if (!gate.begin(target.url)) continue;
      void gate.decode(target.url, STAGE_FRAME_DECODE_TIMEOUT_MS).then(() => {
        if (gate.currentEpoch() === epoch) bump(value => value + 1);
      });
    }
    // targetSignature 覆盖标记、键、地址与顺序；避免数组身份变化导致重复解码。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gate, scope, live, targetSignature]);

  // 只在实时且当前帧就绪时更新冻结帧；离开实时后保留最后一次直出画面。
  useEffect(() => {
    if (!live || !currentReady || !currentTarget) return;
    const next = { scope, key: currentTarget.key, url: currentTarget.url };
    setFrozen(previous => previous && previous.scope === next.scope &&
      previous.key === next.key && previous.url === next.url ? previous : next);
    // currentTarget 的内容由 key/url 决定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, scope, currentReady, currentTarget?.key, currentTarget?.url]);

  const frame = resolveStageFrame({
    live,
    scoped,
    scope,
    current: currentTarget,
    isReady: url => scoped && gate.isReady(url),
    frozen,
  });

  const onFrameRef = useRef(onFrame);
  useEffect(() => { onFrameRef.current = onFrame; }, [onFrame]);
  useEffect(() => {
    onFrameRef.current?.(frame);
    // 只按帧身份触发，避免回调身份变化造成重复 publish。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame?.url, frame?.key]);

  return frame;
}
