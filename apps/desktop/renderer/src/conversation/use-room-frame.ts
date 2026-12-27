import { useEffect, useState } from 'react';
import { portraitMetrics } from '../components/BustPortrait';
import { useRoleFaces } from '../components/use-role-faces';
import { appearanceAssetUrl } from '../types';
import { decodeStageFrame, STAGE_FRAME_DECODE_TIMEOUT_MS } from './stage-frame';
import { roomPortrait } from './room-performance';
import type { Seat, Turn } from './room-sync';

type Plan = { portraits: ReturnType<typeof roomPortrait>[]; place: string | null };
type Frame = { signature: string; portraits: Map<string, string>; place: string | null };

/** 同一批立绘跨句复用。换图时保留同一成员的上一帧，绝不按舞台左右位置借用另一人的图。 */
export function useRoomFrame(seats: Seat[], display: Turn | undefined, segment: Turn['segments'][number] | undefined, place: string | null) {
  const portraits = seats.map(seat => roomPortrait(seat, display, segment));
  // 老房间可能在角色配置立绘前创建。只补没有服饰或演出快照的席位，不替有明确换装的演员挑别的衣服。
  const missing = seats.filter((seat, index) => !portraits[index].asset && !seat.outfitId &&
    (seat.roleId !== display?.speakerRoleId || !segment?.outfitId && !display?.seatSnapshot?.outfitId));
  const faces = useRoleFaces(missing.map(seat => seat.roleId), missing.length > 0, true);
  const signature = JSON.stringify({ portraits, place });
  const [frame, setFrame] = useState<Frame>(() => ({ signature: '', portraits: new Map(), place: null }));
  const [cache] = useState(() => new Set<string>());
  useEffect(() => {
    const plan: Plan = JSON.parse(signature);
    const controller = new AbortController();
    const { signal } = controller;
    const targets = plan.portraits.map(({ roleId, asset, home }) => ({
      roleId, primary: asset && appearanceAssetUrl(roleId, asset), fallback: home && appearanceAssetUrl(roleId, home),
    }));
    const urls = new Set(targets.flatMap(target => [target.primary, target.fallback]));
    urls.add(plan.place);
    let committed = false;
    const publish = () => {
      if (signal.aborted) return;
      committed = true;
      const portraits = new Map<string, string>();
      for (const { roleId, primary, fallback } of targets) {
        if (primary && cache.has(primary)) portraits.set(roleId, primary);
        else if (fallback && cache.has(fallback)) portraits.set(roleId, fallback);
      }
      setFrame({ signature, portraits, place: plan.place && cache.has(plan.place) ? plan.place : null });
    };
    const pending: Promise<void>[] = [];
    for (const url of urls) {
      if (!url || cache.has(url)) continue;
      const isPlace = url === plan.place;
      const job = Promise.all([
        decodeStageFrame(url, 5000, signal),
        isPlace ? null : portraitMetrics(url).catch(() => null),
      ]).then(([ready]) => {
        if (!ready || signal.aborted) return;
        cache.add(url);
        if (committed && !isPlace) {
          // 慢图只能填补仍然缺图的席位，不能在对白中途替换已显示的回退图。
          const target = targets.find(t => t.fallback === url || t.primary === url);
          if (target) setFrame(current => {
            if (current.signature !== signature || current.portraits.has(target.roleId)) return current;
            return { ...current, portraits: new Map(current.portraits).set(target.roleId, url) };
          });
        }
      });
      pending.push(job);
    }
    const timer = window.setTimeout(publish, STAGE_FRAME_DECODE_TIMEOUT_MS);
    void Promise.all(pending).then(() => {
      window.clearTimeout(timer);
      if (!committed) publish();
    });
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [signature, cache]);
  const visible = new Map(frame.portraits);
  for (const seat of missing) {
    const face = faces[seat.roleId];
    if (face) visible.set(seat.roleId, face.url);
  }
  return { portraits: visible, backdrop: frame.place === place ? frame.place : null,
    ready: (!place && !seats.length) || frame.signature === signature };
}
