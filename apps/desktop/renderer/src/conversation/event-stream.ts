import { backendBaseUrl, invalidateBackendBaseUrl } from './backend-base';

type StreamState = 'open' | 'retrying' | 'closed';
interface StreamOptions {
  path: () => string;
  initialBase?: string;
  events: Record<string, (data: unknown, event: MessageEvent<string>) => void>;
  connection?: (state: StreamState) => void;
}

/** 短断线交给浏览器带 Last-Event-ID 重试。终止后重读地址，按业务游标重建。 */
export function openEventStream(options: StreamOptions) {
  let source: EventSource | undefined;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;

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
      source?.close();
      source = undefined;
    }
  };
}
