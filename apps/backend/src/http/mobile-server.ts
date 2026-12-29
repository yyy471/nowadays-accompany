import { X509Certificate } from "node:crypto";
import { createServer, type Server } from "node:https";
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { AppError } from "../domain/errors.js";
import { MOBILE_EVENT_HEARTBEAT_MS, type MobileAddress, type MobileEventStream, type MobileListener, type MobilePacket } from "../domain/mobile-link.js";
import { canonicalIPv6, publicIPv6, sameMobileNetwork } from "../infra/mobile-tls.js";
import { readRequestBytes } from "../infra/http-input.js";
import { writeJson } from "./errors.js";

const badRequest = () => new AppError(400, "MOBILE_INVALID_REQUEST", "手机请求格式不正确");
const denied = () => new AppError(403, "MOBILE_ACCESS_DENIED", "此连接未获授权");

function matchesHost(req: IncomingMessage, address: string, port: number, ipv6: boolean) {
  const host = req.headers.host;
  if (!host || req.headersDistinct.host?.length !== 1 ||
      Object.keys(req.headers).some(key => /^(?:x-forwarded(?:-|$)|forwarded$|via$|x-real-ip$|proxy-)/.test(key))) return false;
  if (!ipv6) return host === address + ":" + port;
  const parts = /^\[([a-f\d:]{2,39})\]:(\d{1,5})$/i.exec(host);
  return !!parts && parts[2] === String(port) && canonicalIPv6(parts[1]!) === address;
}

async function packet(req: IncomingMessage, upgrade?: MobilePacket["upgrade"]): Promise<MobilePacket> {
  const { headers, method, url } = req;
  if (headers.origin !== undefined || headers["content-encoding"] !== undefined) throw denied();
  if (!method || !url || !["POST", "GET", "DELETE"].includes(method) ||
      !url.startsWith("/mobile/v1/") || url.length > 1024 || /[\\#\s]|\.\./.test(url)) throw badRequest();
  // 只放宽图片上传与本次语音 SDP 的签名请求体。
  const image = /^\/mobile\/v1\/chats\/[a-f0-9-]{36}\/images$/.test(url);
  const max = method === "POST" ? (image ? 900 : url === "/mobile/v1/calls" ? 64 : 16) * 1024 : 0;
  if (Number(headers["content-length"] ?? "0") > max) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "请求内容过大");
  }
  // 升级请求不再是普通请求流，只允许无正文的事件入口。签名仍覆盖未经改写的完整路径。
  if (upgrade && (method !== "GET" || !url.startsWith("/mobile/v1/events?") ||
      headers.upgrade?.toLowerCase() !== "websocket" || headers["sec-websocket-version"] !== "13" ||
      headers["sec-websocket-protocol"] !== undefined || headers["transfer-encoding"] !== undefined ||
      (headers["content-length"] ?? "0") !== "0")) throw badRequest();
  const raw = upgrade ? Buffer.alloc(0) : await readRequestBytes(req, max, "请求内容过大");
  let body: unknown;
  if (method === "POST") {
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers["content-type"] ?? "")) throw badRequest();
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
    catch { throw badRequest(); }
  }
  const header = (key: string) => {
    const value = headers[key];
    return typeof value === "string" ? value : "";
  };
  return {
    method, path: url, raw, body, ...(upgrade && { upgrade }),
    bearer: /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header("authorization"))?.[1] ?? "",
    auth: { deviceId: header("x-mobile-device"), nonce: header("x-mobile-nonce"), signature: header("x-mobile-signature") },
  };
}

function eventStream(ws: WebSocket): MobileEventStream {
  const controller = new AbortController();
  let pending = false;
  let heartbeat: (() => void) | undefined;
  const close = () => {
    clearInterval(timer);
    controller.abort();
    ws.terminate();
  };
  const timer = setInterval(() => {
    if (pending || ws.readyState !== WebSocket.OPEN) return close();
    pending = true;
    ws.ping();
  }, MOBILE_EVENT_HEARTBEAT_MS);
  timer.unref();
  ws.on("pong", data => {
    if (!pending || data.length || controller.signal.aborted) return;
    pending = false;
    heartbeat?.();
  });
  // 控制帧由 ws 处理。客户端不得通过此连接提交数据。
  ws.once("message", close).once("error", close).once("close", close);
  return {
    signal: controller.signal, close,
    onHeartbeat(listener) { heartbeat = listener; },
    changed() {
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 1024) return close();
      ws.send("changed");
    },
  };
}

function failure(res: ServerResponse, error: unknown) {
  if (res.destroyed || res.headersSent) return;
  const visible = error instanceof AppError && /^(?:MOBILE_[A-Z_]+|PAYLOAD_TOO_LARGE)$/.test(error.code);
  const { status, code, message } = visible ? error : new AppError(500, "MOBILE_UNAVAILABLE", "暂时无法完成操作");
  res.setHeader("connection", "close");
  writeJson(res, { status, body: { error: { code, message } } });
}

// 独立监听器没有桌面路由、CORS 或代理入口。关闭时连未完成握手的连接一起回收。
export class MobileServer implements MobileListener {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly streams = new Set<MobileEventStream>();

  constructor(private readonly mode: "home" | "ipv6" = "home") {}

  get listening() { return this.server?.listening === true; }

  async start(local: MobileAddress, port: number, tls: { key: string; cert: string },
    handler: (data: MobilePacket) => Promise<unknown>) {
    if (this.server) throw new Error("MOBILE_ALREADY_RUNNING");
    const ipv6 = this.mode === "ipv6";
    const address = ipv6 && local.address !== "::1" ? publicIPv6(local.address) : local.address;
    if (!address || (!ipv6 && !sameMobileNetwork(local, address)) ||
        !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("MOBILE_INVALID_ADDRESS");
    if (ipv6 && !new X509Certificate(tls.cert).checkIP(address)) throw new Error("MOBILE_INVALID_CERTIFICATE");

    // 建连及读取每个请求时都复核真实两端。仅显式注入的测试回环可以接收回环来源。
    const peerAddress = (socket: Socket) => {
      const peer = socket.remoteAddress;
      if (!peer || !socket.localAddress || socket.localPort !== port) return;
      if (!ipv6) return socket.localAddress === address && sameMobileNetwork(local, peer) ? peer : undefined;
      if (socket.remoteFamily !== "IPv6" || canonicalIPv6(socket.localAddress) !== address) return;
      if (address === "::1") return peer === "::1" ? peer : undefined;
      return publicIPv6(peer);
    };

    const counts = new Map<string, number>();
    let until = Date.now() + 10_000;
    let connections = 0;
    const refreshLimits = () => {
      const now = Date.now();
      if (now >= until || now < until - 10_000) {
        counts.clear();
        connections = 0;
        until = now + 10_000;
      }
    };
    const checkRequest = (req: IncomingMessage) => {
      const peer = peerAddress(req.socket);
      if (this.server !== server || !peer) throw denied();
      refreshLimits();
      const count = (counts.get(peer) ?? 0) + 1;
      if (count > 120 || (!counts.has(peer) && counts.size >= 128)) {
        throw new AppError(429, "MOBILE_TRY_LATER", "请求过于频繁，请稍后再试");
      }
      counts.set(peer, count);
      if (!matchesHost(req, address, port, ipv6)) throw denied();
    };
    const server = createServer({
      ...tls, minVersion: "TLSv1.2", handshakeTimeout: 5000, headersTimeout: 6000,
      requestTimeout: 12_000, keepAliveTimeout: 4000, maxHeaderSize: 8192,
    }, async (req, res) => {
      try {
        checkRequest(req);
        const data = await packet(req);
        if (this.server !== server || res.destroyed) throw denied();
        if (data.path.startsWith("/mobile/v1/changes?") || data.path.includes("/updates?")) {
          const connection = new AbortController();
          res.once("close", () => connection.abort());
          data.signal = connection.signal;
        }
        const body = await handler(data);
        if (!res.destroyed && this.server === server) writeJson(res, { status: 200, body });
      } catch (error) { failure(res, error); }
    });
    // 沿用同一证书、端口、来源检查和签名处理。业务层确认已领取的设备与授权后才允许 101。
    const events = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false,
      maxPayload: 125, maxFragments: 1, maxBufferedChunks: 32 });
    server.on("upgrade", async (req, socket, head) => {
      let accepted = false;
      const failed = () => socket.destroy();
      socket.once("error", failed);
      try {
        checkRequest(req);
        if (head.length) throw badRequest();
        const data = await packet(req, open => {
          if (accepted || this.server !== server || socket.destroyed) throw denied();
          accepted = true;
          socket.off("error", failed);
          events.handleUpgrade(req, socket, head, ws => {
            const stream = eventStream(ws);
            this.streams.add(stream);
            stream.signal.addEventListener("abort", () => this.streams.delete(stream), { once: true });
            try { open(stream); } catch { stream.close(); }
          });
        });
        if (this.server !== server || socket.destroyed) throw denied();
        await handler(data);
        if (!accepted) throw denied();
      } catch (error) {
        if (accepted || socket.destroyed) return socket.destroy();
        const status = error instanceof AppError ? error.status : 500;
        socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
    });
    server.once("close", () => events.close());
    server.maxConnections = 24;
    server.maxRequestsPerSocket = 80;
    server.setTimeout(15_000);
    server.on("connection", socket => {
      refreshLimits();
      // 公网入口另限每十秒握手总量，换来源地址也不能反复占用握手资源。
      if (!(socket instanceof Socket) || this.server !== server || !peerAddress(socket) || (ipv6 && ++connections > 240)) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        // 绑定完成前撤权时，Node 可能只触发 close，不再触发 listening 或 error。
        const cancelled = () => reject(new Error("MOBILE_LISTENER_STOPPED"));
        server.once("close", cancelled);
        server.once("error", reject);
        server.listen({ host: address, port, exclusive: true, ipv6Only: ipv6 }, () => {
          server.removeListener("close", cancelled);
          server.removeListener("error", reject);
          if (this.server !== server) {
            server.close();
            return cancelled();
          }
          // 已经运行的监听器出错时停止接受连接，交给主机的网络检查按原地址恢复。
          server.on("error", () => { if (this.server === server) void this.stop().catch(() => {}); });
          resolve();
        });
      });
    } catch (error) {
      if (this.server === server) await this.stop();
      throw error;
    }
  }

  async stop() {
    const current = this.server;
    if (!current) return;
    this.server = undefined;
    await new Promise<void>(resolve => {
      current.close(() => resolve());
      for (const stream of this.streams) stream.close();
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
    });
  }
}
