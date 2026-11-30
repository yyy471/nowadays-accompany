import { useEffect, useState } from 'react';
import { api } from '../../api';
import { healthPollInterval } from '../../live-refresh';

const HEALTH_TIMEOUT_MS = 4_000;

export async function backendReachable(signal: AbortSignal) {
  try {
    const health = await api<{ status: string }>('/v1/health', { signal });
    return health?.status === 'ok';
  } catch {
    return false;
  }
}

export function BackendConnection() {
  const [reachable, setReachable] = useState<boolean | null>(null);
  useEffect(() => {
    const lifetime = new AbortController();
    let pending = false;
    let timer = 0;
    let disposed = false;
    const stop = () => {
      if (!timer) return;
      window.clearInterval(timer);
      timer = 0;
    };
    const check = async () => {
      // 只保留一次在途健康检查：隐藏或已有请求时不重复发起。
      if (disposed || document.hidden || pending) return;
      pending = true;
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]);
        const ok = await backendReachable(signal);
        if (!disposed && !lifetime.signal.aborted) setReachable(ok);
      } finally {
        pending = false;
      }
    };
    // 可见才轮询；隐藏时停表，避免后台无意义地每 5s 触发一次。
    const schedule = () => {
      stop();
      if (disposed) return;
      const interval = healthPollInterval(!document.hidden);
      if (interval !== null) timer = window.setInterval(() => { void check(); }, interval);
    };
    const onVisibilityChange = () => {
      schedule();
      if (!document.hidden) void check();
    };
    // 回到前台立即对齐一次；失焦但文档可见时仍按 5s 轮询。
    const onFocus = () => { if (!document.hidden) void check(); };
    schedule();
    if (!document.hidden) void check();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    return () => {
      disposed = true;
      stop();
      lifetime.abort();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
    };
  }, []);
  const label = reachable === null ? '正在检查本机服务' : reachable ? '本机服务已连接' : '本机服务暂不可用';
  return <span className="studio-connection" data-state={reachable === null ? 'checking' : reachable ? 'online' : 'offline'}
    role="img" aria-label={label} title={label}/>;
}
