/**
 * DL-206 / DL-242 揭示闸：把「首句 / 终态直出 / 手动下一句」的文字揭示与舞台帧解码
 * 绑定到同一次 React 视图提交。
 *
 * 只有目标帧尚未就绪时才短暂等待；超时、坏图或无差分立即放行，由舞台走默认
 * 立绘和背景的回退链，并让解码账本记住失败，旧纪元 Promise 无权再补播晚到切换。
 * 闸按会话实例隔离，切角色/窗口/换装时 {@link StageRevealBridge.cancel} 丢弃在途。
 */
import type { PerfRow } from './history';
import type { SegmentBackground } from './api-types';
import { spriteForRow } from './window-model';
import { STAGE_FRAME_DECODE_TIMEOUT_MS, StageFrameGate, loadStageFrame } from './stage-frame';

export interface StageRevealRequest {
  /** 目标去重键：同一目标在途时不重复启动等待，避免流式分片反复推迟首句。 */
  key: string;
  /** 揭示后成为当前句的行；null 表示无差分，直接放行默认回退链。 */
  row: PerfRow | null;
  /** 该轮截至目标句的行，用于阶段差分的向前回退。 */
  rows: readonly PerfRow[];
  /** 在最新状态上提交揭示；必须可重复调用并自行校验是否仍然有效。 */
  run: () => void;
}

export interface StageRevealBridge {
  request(input: StageRevealRequest): void;
  /** 作用域纠正（切角色/窗口/换装）时丢弃在途揭示，旧 Promise 无权提交。 */
  cancel(): void;
}

/**
 * 建立一扇按会话实例隔离的揭示闸。
 *
 * - 帧已就绪/已失败/无差分：同步放行，快速推进不用为缓存命中付代价。
 * - 冷缓存：启动一次有界解码，解析后提交；超时/坏图同样提交，只是舞台回退。
 * - 同一 key 在途时不重启；新目标覆盖旧目标，旧 Promise 迟到不提交。
 */
export function createStageRevealBridge(options: {
  gate: StageFrameGate;
  resolveSprite: (assetId: string) => string;
  resolveBackground?: (background: SegmentBackground) => readonly string[];
  preparePortrait?: (assetId: string) => Promise<unknown> | undefined;
  timeoutMs?: number;
  /** 测试注入；缺省使用真实有界解码。 */
  decode?: (gate: StageFrameGate, url: string, timeoutMs: number, signal: AbortSignal) => Promise<boolean>;
}): StageRevealBridge {
  const timeoutMs = options.timeoutMs ?? STAGE_FRAME_DECODE_TIMEOUT_MS;
  const decode = options.decode ?? loadStageFrame;
  let active: { key: string; controller: AbortController; timer?: ReturnType<typeof setTimeout> } | null = null;
  function cancel() {
    const previous = active;
    active = null;
    if (!previous) return;
    clearTimeout(previous.timer);
    previous.controller.abort();
  }

  const frameUrls = (input: StageRevealRequest): string[] => {
    if (input.row === null) return [];
    const assetId = spriteForRow(input.rows, input.row);
    const sprite = assetId === null ? '' : options.resolveSprite(assetId);
    const background = input.row.channel !== 'phone' && input.row.background
      ? options.resolveBackground?.(input.row.background) ?? []
      : [];
    return [...new Set([sprite, ...background].filter(Boolean))];
  };

  return {
    request(input) {
      const targets = frameUrls(input);
      const key = JSON.stringify([input.key, input.row?.segmentId, input.row?.outfitId, targets]);
      if (active?.key === key) return;
      cancel();
      const urls = targets.filter(url => !options.gate.isReady(url) && !options.gate.hasFailed(url));
      const portraits = new Set([input.row?.homeAssetId, spriteForRow(input.rows, input.row)]);
      const jobs = [...portraits].flatMap(asset => {
        const job = asset && options.preparePortrait?.(asset);
        return job ? [job.catch(() => undefined)] : [];
      });
      if (urls.length === 0 && !jobs.length) {
        input.run();
        return;
      }
      const epoch = options.gate.currentEpoch();
      const controller = new AbortController();
      const { signal } = controller;
      const outstanding = new Set(urls);
      const finish = () => {
        if (active?.controller !== controller) return;
        // 测量与图片共用一个截止时间。超时后不再接受该地址的迟到成功。
        if (options.gate.currentEpoch() !== epoch) { cancel(); return; }
        for (const url of outstanding) options.gate.settle(epoch, url, false);
        cancel();
        input.run();
      };
      active = { key, controller, timer: setTimeout(finish, timeoutMs) };
      for (const url of urls) {
        jobs.push(decode(options.gate, url, timeoutMs, signal).catch(() => false).then(ok => {
          if (signal.aborted || options.gate.currentEpoch() !== epoch) return;
          outstanding.delete(url);
          if (!ok) options.gate.settle(epoch, url, false);
        }));
      }
      void Promise.all(jobs).then(finish);
    },
    cancel
  };
}
