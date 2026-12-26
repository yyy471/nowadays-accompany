import { useEffect, useEffectEvent } from 'react';
import { backendBaseUrl, invalidateBackendBaseUrl } from '../conversation/backend-base';
import { FEED_EVENT_DEBOUNCE_MS, FEED_EVENT_RECONNECT_MS } from '../live-refresh';

export type FeedChanges = ReadonlyMap<string, ReadonlySet<string | undefined>>;

/** 窗口只维护一条变更流。断线重连时无法补发缺失的通知，用 null 要求刷新当前视图。 */
export function useFeedEvents(enabled: boolean, onChanges: (changes: FeedChanges | null) => void) {
  const notify = useEffectEvent(onChanges);
  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    let disposed = false;
    let stream: EventSource | null = null;
    let reconnectPending = false;
    let lastSeq: number | undefined;
    let reconnectTimer = 0;
    let flushTimer = 0;
    let topics = new Map<string, Set<string | undefined>>();
    const flush = () => {
      flushTimer = 0;
      const changes = topics;
      topics = new Map();
      if (changes.size) notify(changes);
    };
    const onChange = (event: Event) => {
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as { topic?: unknown; roleId?: unknown; seq?: unknown };
        if (typeof payload.topic !== 'string') return;
        if (typeof payload.seq === 'number') lastSeq = payload.seq;
        const roleIds = topics.get(payload.topic) ?? new Set<string | undefined>();
        roleIds.add(typeof payload.roleId === 'string' ? payload.roleId : undefined);
        topics.set(payload.topic, roleIds);
      } catch { return; }
      // 持续高频写入时也定期交付，不让每条新事件都推迟刷新。
      if (!flushTimer) flushTimer = window.setTimeout(flush, FEED_EVENT_DEBOUNCE_MS);
    };
    const close = () => {
      window.clearTimeout(flushTimer);
      window.clearTimeout(reconnectTimer);
      flushTimer = reconnectTimer = 0;
      stream?.close();
      stream = null;
      topics.clear();
    };
    const connect = (refresh = false) => {
      if (disposed || document.hidden || stream || reconnectTimer) return;
      void backendBaseUrl(refresh ? { refresh: true } : undefined).then(base => {
        if (disposed || document.hidden || stream) return;
        const es = new EventSource(`${base ?? ''}/v1/feed-events`);
        stream = es;
        es.addEventListener('change', event => { if (stream === es) onChange(event); });
        es.addEventListener('ready', event => {
          if (stream !== es) return;
          // 从隐藏恢复时，视图补读与重新订阅之间仍可能有写入。序号变化才补读这段缺口。
          let seq: unknown;
          try { seq = JSON.parse((event as MessageEvent<string>).data)?.seq; } catch { /* 兼容无序号的服务 */ }
          if (reconnectPending || (lastSeq !== undefined && lastSeq !== seq)) notify(null);
          lastSeq = typeof seq === 'number' ? seq : undefined;
          reconnectPending = false;
        });
        es.onerror = () => {
          if (disposed || stream !== es) return;
          reconnectPending = true;
          if (es.readyState !== EventSource.CLOSED) return;
          stream = null;
          invalidateBackendBaseUrl();
          reconnectTimer = window.setTimeout(() => { reconnectTimer = 0; connect(true); }, FEED_EVENT_RECONNECT_MS);
        };
      });
    };
    const onReturn = () => { if (document.hidden) close(); else connect(); };
    connect();
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return () => {
      disposed = true;
      close();
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [enabled]);
}
