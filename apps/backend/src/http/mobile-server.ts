import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { AppError } from "../domain/errors.js";
import type { MobileAddress, MobileListener, MobilePacket } from "../domain/mobile-link.js";
import { sameMobileNetwork } from "../infra/mobile-tls.js";
import { readRequestBytes } from "../infra/http-input.js";
import { writeJson } from "./errors.js";

const badRequest = () => new AppError(400, "MOBILE_INVALID_REQUEST", "手机请求格式不正确");
const denied = () => new AppError(403, "MOBILE_ACCESS_DENIED", "此连接未获授权");

async function packet(req: IncomingMessage, host: string): Promise<MobilePacket> {
  const { headers, method, url } = req;
  if (headers.host !== host || headers.origin !== undefined || headers["content-encoding"] ||
      headers["x-forwarded-for"] || headers.forwarded) throw denied();
  if (!method || !url || !["POST", "GET", "DELETE"].includes(method) ||
      !url.startsWith("/mobile/v1/") || url.length > 1024 || /[\\#\s]|\.\./.test(url)) throw badRequest();
  // 只放宽图片上传与本次语音 SDP 的签名请求体。
  const image = /^\/mobile\/v1\/chats\/[a-f0-9-]{36}\/images$/.test(url);
  const max = method === "POST" ? (image ? 900 : url === "/mobile/v1/calls" ? 64 : 16) * 1024 : 0;
  if (Number(headers["content-length"] ?? "0") > max) {
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "请求内容过大");
  }
  const raw = await readRequestBytes(req, max, "请求内容过大");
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
    method, path: url, raw, body,
    bearer: /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header("authorization"))?.[1] ?? "",
    auth: { deviceId: header("x-mobile-device"), nonce: header("x-mobile-nonce"), signature: header("x-mobile-signature") },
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

  get listening() { return this.server?.listening === true; }

  async start(local: MobileAddress, port: number, tls: { key: string; cert: string },
    handler: (data: MobilePacket) => Promise<unknown>) {
    if (this.server) throw new Error("MOBILE_ALREADY_RUNNING");
    const counts = new Map<string, number>();
    let until = Date.now() + 10_000;
    const server = createServer({
      ...tls, minVersion: "TLSv1.2", handshakeTimeout: 5000, headersTimeout: 6000,
      requestTimeout: 12_000, keepAliveTimeout: 4000, maxHeaderSize: 8192,
    }, async (req, res) => {
      try {
        const peer = req.socket.remoteAddress;
        if (this.server !== server || !peer || !sameMobileNetwork(local, peer)) throw denied();
        if (Date.now() >= until) { counts.clear(); until = Date.now() + 10_000; }
        const count = (counts.get(peer) ?? 0) + 1;
        if (count > 120 || (!counts.has(peer) && counts.size >= 128)) {
          throw new AppError(429, "MOBILE_TRY_LATER", "请求过于频繁，请稍后再试");
        }
        counts.set(peer, count);
        const data = await packet(req, local.address + ":" + port);
        if (this.server !== server) throw denied();
        const body = await handler(data);
        if (!res.destroyed && this.server === server) writeJson(res, { status: 200, body });
      } catch (error) { failure(res, error); }
    });
    server.maxConnections = 24;
    server.maxRequestsPerSocket = 80;
    server.setTimeout(15_000);
    server.on("connection", socket => {
      if (!(socket instanceof Socket) || this.server !== server || !sameMobileNetwork(local, socket.remoteAddress)) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: local.address, port, exclusive: true }, () => {
          server.removeListener("error", reject);
          // 已经运行的监听器出错时停止接受连接，交给主机的网络检查按原地址恢复。
          server.on("error", () => { if (this.server === server) void this.stop().catch(() => {}); });
          resolve();
        });
      });
    } catch (error) { await this.stop(); throw error; }
  }

  async stop() {
    const current = this.server;
    if (!current) return;
    this.server = undefined;
    await new Promise<void>(resolve => {
      current.close(() => resolve());
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
    });
  }
}
