import { backendBaseUrl, invalidateBackendBaseUrl } from './backend-base';

type StreamState = 'open' | 'retrying' | 'closed';
interface StreamOptions {
  path: () => string;
  initialBase?: string;
  events: Record<string, (data: unknown, event: MessageEvent<string>) => void>;
  connection?: (state: StreamState) => void;
  reset?: {
    accepts: (data: unknown) => boolean;
    begin: () => void;
    reload: (signal: AbortSignal) => Promise<void>;
  };
}

/** 短断线交给浏览器带 Last-Event-ID 重试。终止后重读地址，按业务游标重建。 */
export function openEventStream(options: StreamOptions) {
  let source: EventSource | undefined;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let resetDelay = 0;
  let restoredAt = 0;
  let recovery: AbortController | undefined;

  function recover() {
    const reset = options.reset;
    if (!reset || closed || recovery) return;
    source?.close();
    source = undefined;
    recovery = new AbortController();
    const { signal } = recovery;
    reset.begin();
    // 收到 200/open 并不保证已恢复，服务端可能紧接着再次重置。
    if (Date.now() - restoredAt >= 30_000) resetDelay = 0;
    const reload = async () => {
      timer = undefined;
      if (closed || signal.aborted) return;
      resetDelay = Math.min(30_000, resetDelay ? resetDelay * 2 : 1000);
      try {
        await reset.reload(signal);
      } catch {
        if (!closed && !signal.aborted) timer = setTimeout(reload, resetDelay);
        return;
      }
      if (closed || signal.aborted) return;
      recovery = undefined;
      restoredAt = Date.now();
      resolveAddress();
    };
    if (resetDelay) timer = setTimeout(reload, resetDelay);
    else void reload();
  }

  function retry() {
    if (closed || timer !== undefined) return;
    source?.close();
    source = undefined;
    invalidateBackendBaseUrl();
    timer = setTimeout(() => {
      timer = undefined;
      resolveAddress();
    }, delay);
    delay = Math.min(30_000, delay * 2);
    options.connection?.('closed');
  }
  function attach(base: string | null) {
    if (closed) return;
    let stream: EventSource;
    try {
      stream = new EventSource((base ?? '') + options.path());
    } catch {
      retry();
      return;
    }
    source = stream;
    const reset = options.reset;
    if (reset) {
      stream.addEventListener('reset_required', raw => {
        if (stream !== source || closed) return;
        const event = raw as MessageEvent<string>;
        try {
          if (reset.accepts(JSON.parse(event.data))) recover();
        } catch {
          console.warn('INVALID_STREAM_EVENT', 'reset_required');
        }
      });
    }
    for (const [name, receive] of Object.entries(options.events)) {
      stream.addEventListener(name, raw => {
        if (stream !== source || closed) return;
        const event = raw as MessageEvent<string>;
        try {
          receive(JSON.parse(event.data), event);
        } catch {
          // 不能把可能含私信或凭据的事件正文写入日志。
          console.warn('INVALID_STREAM_EVENT', name);
        }
      });
    }
    stream.onopen = () => {
      if (stream !== source || closed) return;
      delay = 1000;
      options.connection?.('open');
    };
    stream.onerror = () => {
      if (stream !== source || closed) return;
      if (stream.readyState === EventSource.CLOSED) retry();
      else options.connection?.('retrying');
    };
  }
  function resolveAddress() {
    void backendBaseUrl().then(attach, () => attach(null));
  }
  if (typeof EventSource !== 'undefined') {
    if (options.initialBase !== undefined) attach(options.initialBase);
    else resolveAddress();
  }
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      recovery?.abort();
      source?.close();
      source = undefined;
    }
  };
}
