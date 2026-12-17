import { useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { VoiceResponse } from './api-types';
import type { PerfRow } from './history';
import type { PerformanceAnchor } from './performance-controller';
import { SegmentVoicePlayer } from './segment-voice-player';

export interface SegmentVoiceHandle extends Pick<SegmentVoicePlayer,
  'play' | 'cancelPending' | 'stop' | 'prefetch' | 'sync' | 'invalidateMessage'> {
  available: boolean | null;
  unavailableReason: string | null;
  pendingId: number | null;
  playingId: number | null;
  revision: string;
}

/** 同窗重载会复用行号。切换输出代际时同步撤销旧请求和播放器，迟到响应不再持有写入权。 */
export function useSegmentVoice({ roleId, windowId, outputGeneration, onToast, capture, onStarted, onEnded }: {
  roleId: string;
  windowId: string | null;
  outputGeneration: number;
  onToast: (message: string) => void;
  capture: (row: PerfRow) => PerformanceAnchor | undefined;
  onStarted: (row: PerfRow, anchor?: PerformanceAnchor) => void;
  onEnded: (anchor: PerformanceAnchor) => void;
}): SegmentVoiceHandle {
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [revision, setRevision] = useState('unknown');
  const toast = useRef(onToast);
  toast.current = onToast;
  const [player] = useState(() => new SegmentVoicePlayer({
    pending: setPendingId,
    playing: setPlayingId,
    capture,
    started: onStarted,
    ended: onEnded,
    notify: message => toast.current(message),
    availability: (value, reason) => {
      setAvailable(value);
      setUnavailableReason(reason);
    },
  }));

  useLayoutEffect(() => {
    player.reset(roleId, windowId);
    setRevision('unknown');
    if (!roleId || !windowId) return;
    let controller: AbortController | undefined;
    let loaded = false;
    const refresh = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void api<VoiceResponse>(`/v1/roles/${encodeURIComponent(roleId)}/voice`, { signal }).then(({ voice }) => {
        if (signal.aborted) return;
        const version = voice?.updatedAt ?? 'none';
        loaded = true;
        setRevision(version);
        player.configure(version, !!voice && voice.enabled !== false, voice ? '语音已停用' : '尚未配置音色');
      }).catch(() => {
        if (!signal.aborted && !loaded) player.configure('unknown', false);
      });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      controller?.abort();
      window.removeEventListener('focus', refresh);
      player.release();
    };
  }, [roleId, windowId, outputGeneration, player]);

  return { available, unavailableReason, pendingId, playingId, revision,
    play: player.play, cancelPending: player.cancelPending, stop: player.stop,
    sync: player.sync, prefetch: player.prefetch, invalidateMessage: player.invalidateMessage };
}
