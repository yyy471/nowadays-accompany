import { WebSocket, type Dispatcher } from "undici";
import { LiveRejected, type LiveControl, type LiveSignal, type LiveTransport } from "../domain/mobile-live.js";
import { outboundFetch } from "./outbound-fetch.js";
import { OUTBOUND_CONNECT_TIMEOUT_MS, type OutboundNetwork } from "./outbound-network.js";
import { boundedBody } from "./response-body.js";
import { isRecord } from "./sse-reader.js";

const sessions = "https://api.openai.com/v1/live/sessions";
const maxResponseBytes = 256 * 1024;

interface SidebandSocket extends EventTarget {
  readonly readyState: number;
  send(text: string): void;
  close(): void;
}

interface TransportOptions {
  timeoutMs?: number;
  openSocket?: (url: string, init: { dispatcher: Dispatcher; headers: { authorization: string } }) => SidebandSocket;
}

// 只接受单条音轨和可选的 WebRTC 数据通道。视频即便只是预留轨道也要拒绝。
function audioSdp(value: unknown): value is string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 64 * 1024 || !/^v=0\r?\n/.test(value)) return false;
  let audio = false, data = false;
  const tracks = new Set<string>();
  for (const line of value.split(/\r?\n/)) {
    if (!line) continue;
    if (!/^[a-z]=[^\r\n\0]*$/.test(line)) return false;
    if (line.startsWith("m=")) {
      const media = /^m=(audio|application) ([1-9]\d{0,4}) (.+)$/.exec(line);
      if (!media || Number(media[2]) > 65535) return false;
      const params = media[3] ?? "";
      if (media[1] === "audio") {
        if (audio || !/^\S+ \S+/.test(params)) return false;
        audio = true;
      } else {
        if (data || !/^(?:UDP\/|TCP\/)?DTLS\/SCTP (?:webrtc-datachannel|\d+)$/.test(params)) return false;
        data = true;
      }
    }
    const track = /^a=(?:ssrc:\d+\s+)?msid:\S+\s+(\S+)/.exec(line)?.[1];
    if (track) tracks.add(track);
  }
  return audio && tracks.size <= 1;
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(id);
}

function validKey(key: unknown): key is string {
  return typeof key === "string" && /^[!-~]+$/.test(key);
}

function seconds(usage: unknown): number | undefined {
  const value = isRecord(usage) ? usage.seconds : undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// 只投影业务使用的字段。反射音频、委托、嵌套响应和会话快照都不交给上层。
function project(data: unknown, sessionId: string): LiveSignal | undefined {
  if (typeof data !== "string" || Buffer.byteLength(data) > maxResponseBytes) return { type: "incomplete" };
  let event: unknown;
  try { event = JSON.parse(data); } catch { return { type: "incomplete" }; }
  if (!isRecord(event) || typeof event.type !== "string") return { type: "incomplete" };
  switch (event.type) {
    case "session.started":
    case "session.closed": {
      if (!isRecord(event.session) || event.session.id !== sessionId) return { type: "error" };
      if (event.type === "session.started") return { type: "started" };
      const total = seconds(event.usage);
      return total === undefined ? { type: "closed" } : { type: "closed", seconds: total };
    }
    case "session.usage.updated": {
      const total = seconds(event.usage);
      return total === undefined ? { type: "error" } : { type: "usage", seconds: total };
    }
    case "session.input_transcript.delta":
    case "session.output_transcript.delta": {
      const { event_id: eventId, delta, start_ms: startMs, end_ms: endMs } = event;
      if (!validId(eventId) || typeof delta !== "string" || !delta ||
          typeof startMs !== "number" || !Number.isSafeInteger(startMs) || startMs < 0 ||
          typeof endMs !== "number" || !Number.isSafeInteger(endMs) || endMs < startMs) {
        return { type: "incomplete" };
      }
      const speaker = event.type === "session.input_transcript.delta" ? "user" : "role";
      return { type: "transcript", eventId, speaker, delta, startMs, endMs };
    }
    case "error": return { type: "error" };
  }
}

// 代理解析本身不接受 signal，也必须计入建连上限。
async function within<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("MOBILE_CALL_CANCELLED"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([pending, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

function observe(socket: SidebandSocket, sessionId: string, signal: AbortSignal, deadline: AbortSignal,
    onEvent: (event: LiveSignal) => void): Promise<LiveControl> {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let opened = false, requested = false;
    function dispose() {
      if (listeners.signal.aborted) return;
      listeners.abort();
      try { socket.close(); } catch { /* 已断线，无需再关闭。 */ }
    }
    function disconnect() {
      if (listeners.signal.aborted) return;
      dispose();
      if (opened) onEvent({ type: "disconnected" });
      else reject(new Error("MOBILE_CALL_CONTROL_UNAVAILABLE"));
    }
    function requestClose() {
      if (listeners.signal.aborted || socket.readyState !== WebSocket.OPEN) return false;
      if (requested) return true;
      requested = true;
      // 保留控制连接，直到收到 session.closed 或调用方在截止时间释放。
      try { socket.send(JSON.stringify({ type: "session.close" })); return true; }
      catch { disconnect(); return false; }
    }
    socket.addEventListener("error", disconnect, options);
    socket.addEventListener("close", disconnect, options);
    socket.addEventListener("message", event => {
      const projected = project("data" in event ? event.data : undefined, sessionId);
      if (projected?.type === "closed") dispose();
      if (projected) onEvent(projected);
    }, options);
    socket.addEventListener("open", () => {
      opened = true;
      deadline.removeEventListener("abort", disconnect);
      signal.addEventListener("abort", disconnect, options);
      resolve({ requestClose, dispose });
    }, { ...options, once: true });
    deadline.addEventListener("abort", disconnect, options);
    if (deadline.aborted) disconnect();
  });
}

export class OpenAiLiveTransport implements LiveTransport {
  constructor(private readonly network: Pick<OutboundNetwork, "resolve">, private readonly options: TransportOptions = {}) {}

  async create({ apiKey, offer, instructions, signal, beforeDispatch }: Parameters<LiveTransport["create"]>[0]) {
    if (!audioSdp(offer)) throw new LiveRejected("MOBILE_CALL_OFFER_INVALID");
    if (!validKey(apiKey)) throw new LiveRejected("MOBILE_CALL_ACCESS_DENIED");
    if (signal.aborted) throw new LiveRejected("MOBILE_CALL_REJECTED");
    const timeout = this.options.timeoutMs ?? OUTBOUND_CONNECT_TIMEOUT_MS;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const body = JSON.stringify({
      session: {
        model: "gpt-live-1.2", instructions, store: false, delegation: { type: "client" },
        client: { data_channel: { allowed_client_events: ["session.close"], allowed_server_events: [] } },
      },
      transport: { type: "webrtc", sdp: offer },
    });
    // 代理解析失败时尚未发出 HTTP。跨过分发点后，仅明确拒绝的响应能按未建会处理。
    let dispatched = false;
    const response = await within(outboundFetch(sessions, {
      method: "POST", signal: deadline, redirect: "error", body,
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
    }, this.network, () => {
      if (deadline.aborted) throw new LiveRejected("MOBILE_CALL_CANCELLED");
      beforeDispatch?.();
      dispatched = true;
    }), deadline).catch(error => {
      if (!dispatched) {
        if (error instanceof LiveRejected) throw error;
        throw new LiveRejected("MOBILE_CALL_UNAVAILABLE");
      }
      throw new Error("MOBILE_CALL_CREATE_UNKNOWN");
    });
    if (response.status !== 201) {
      void response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) throw new LiveRejected("MOBILE_CALL_ACCESS_DENIED");
      if ([400, 404, 413, 415, 422, 429].includes(response.status)) throw new LiveRejected("MOBILE_CALL_REJECTED");
      throw new Error("MOBILE_CALL_CREATE_UNKNOWN");
    }
    let result: unknown;
    try { result = JSON.parse((await boundedBody(response, maxResponseBytes, deadline, timeout)).toString("utf8")); }
    catch { throw new Error("MOBILE_CALL_CREATE_UNKNOWN"); }
    if (!isRecord(result) || !isRecord(result.session) || !validId(result.session.id)) {
      throw new Error("MOBILE_CALL_CREATE_UNKNOWN");
    }
    // 有可信编号但应答损坏时，交给宿主挂接并终止原会话，绝不能把无效 SDP 交给手机。
    const transport = result.transport;
    const answer = isRecord(transport) && transport.type === "webrtc" && audioSdp(transport.sdp) ? transport.sdp : "";
    return { sessionId: result.session.id, answer };
  }

  async attach({ apiKey, sessionId, signal }: Parameters<LiveTransport["attach"]>[0], onEvent: (event: LiveSignal) => void) {
    if (!validId(sessionId) || !validKey(apiKey) || signal.aborted) throw new Error("MOBILE_CALL_CONTROL_UNAVAILABLE");
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs ?? OUTBOUND_CONNECT_TIMEOUT_MS)]);
    // 按升级前的 HTTPS 地址解析代理和 443 端口绕过规则，握手只向固定的官方 WSS 地址发送凭据。
    const target = sessions + "/" + sessionId + "/attach";
    try {
      const { dispatcher } = await within(this.network.resolve(target), deadline);
      deadline.throwIfAborted();
      const url = target.replace("https:", "wss:");
      const init = { dispatcher, headers: { authorization: "Bearer " + apiKey } };
      const socket = this.options.openSocket ? this.options.openSocket(url, init) : new WebSocket(url, init);
      return observe(socket, sessionId, signal, deadline, onEvent);
    } catch { throw new Error("MOBILE_CALL_CONTROL_UNAVAILABLE"); }
  }
}
