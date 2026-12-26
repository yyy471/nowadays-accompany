import { createHash } from "node:crypto";
import http from "node:http";
import vm from "node:vm";
import type { Duplex } from "node:stream";
import sharp from "sharp";
import type { Launch } from "../../src/mcp/browser/launch.js";
import { deferred } from "./conversation-fixture.js";

// 只处理本机夹具中单帧、短于 64 KiB 的 JSON 消息。
function peer(socket: Duplex, read: (message: string) => void) {
  let pending = Buffer.alloc(0);
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 6) {
      if (pending[0] === 0x88) { socket.end(); return; }
      const size = pending[1]! & 127;
      const length = size === 126 ? pending.readUInt16BE(2) : size;
      const start = size === 126 ? 8 : 6;
      if (pending.length < length + start) return;
      const frame = pending.subarray(start, start + length);
      for (let i = 0; i < length; i++) frame[i] = frame[i]! ^ pending[start - 4 + i % 4]!;
      pending = pending.subarray(length + start);
      read(frame.toString());
    }
  });
  return (value: unknown) => {
    const data = Buffer.from(JSON.stringify(value));
    const header = data.length < 126 ? [129, data.length] : [129, 126, data.length >> 8, data.length & 255];
    socket.write(Buffer.concat([Buffer.from(header), data]));
  };
}

export async function browserFixture() {
  const png = (await sharp({ create: { width: 12, height: 8, channels: 3, background: "blue" } }).png().toBuffer()).toString("base64");
  const sockets = new Set<Duplex>();
  const launches: { args: string[]; profile: string; visible: boolean; close(): void; stopped: boolean }[] = [];
  const log: string[] = [];
  const server = http.createServer((req, res) => {
    res.end(req.url === "/verify" ? "请完成人机验证" : req.url === "/login" ? "请先登录" : "第一段正文\n\n第二段正文");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("NO_FIXTURE_PORT");
  const origin = "http://127.0.0.1:" + address.port;
  server.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const key = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: " + key + "\r\n\r\n");
    const pages = new Map<string, { url: string; context: vm.Context }>();
    let seq = 0;
    const send = peer(socket, raw => void respond(raw));
    function attach() {
      const targetId = String(++seq);
      pages.set(targetId, { url: "about:blank", context: vm.createContext({}) });
      send({ method: "Target.attachedToTarget", params: { sessionId: targetId, targetInfo: { type: "page", targetId } } });
      return targetId;
    }
    let redirect = 0;
    async function respond(raw: string) {
      const { id, method, sessionId, params } = JSON.parse(raw);
      const page = pages.get(sessionId);
      log.push(method);
      let result: unknown = {};
      switch (method) {
        case "Target.setAutoAttach": attach(); break;
        case "Target.getTargets": result = { targetInfos: [...pages].map(([targetId, p]) => ({ type: "page", targetId, url: p.url, title: "夹具" })) }; break;
        case "Target.createTarget": result = { targetId: attach() }; break;
        case "Target.closeTarget": pages.delete(params.targetId); break;
        case "Browser.close": launches[Number(request.url?.slice(1))]?.close(); break;
        case "Browser.setDownloadBehavior": log.push(params.behavior); break;
        case "Page.navigate":
          if (params.url.endsWith("/redirect")) {
            redirect = id;
            send({ method: "Fetch.requestPaused", sessionId, params: { requestId: "redirect", resourceType: "Document",
              frameId: "main", request: { url: "http://169.254.169.254/" } } });
            return;
          }
          if (params.url.endsWith("/download")) { result = { isDownload: true }; break; }
          page!.url = params.url;
          break;
        case "Fetch.failRequest": send({ id: redirect, result: { errorText: "blocked" } }); break;
        case "Input.dispatchKeyEvent":
          if (page!.url.endsWith("/submit-offline") && params.type === "keyDown") page!.url = origin + "/unreachable";
          break;
        case "Page.getFrameTree": result = { frameTree: { frame: { url: page!.url, id: "main", loaderId: page!.url,
          ...(page!.url.endsWith("/unreachable") && { unreachableUrl: page!.url }) } } }; break;
        case "Page.createIsolatedWorld": result = { executionContextId: 9 }; break;
        case "Page.getNavigationHistory": result = { currentIndex: 1, entries: [0,1,2].map(id => ({ id, url: origin })) }; break;
        case "Page.captureScreenshot": result = { data: png }; break;
        case "Runtime.evaluate": {
          const { url, context } = page!;
          if (params.expression.includes("document.body")) {
            const body = url.startsWith(origin) ? await (await fetch(url)).text() : "";
            const field = context.document?.activeElement ?? {
              isConnected: true, localName: "input", placeholder: "站内搜索",
              matches: (selector: string) => selector === "input,textarea", closest: () => null, getAttribute: () => "",
              checkVisibility: () => true, getBoundingClientRect: () => ({ width: 20, height: 12, left: 1, top: 1, right: 21, bottom: 13 }),
              click: () => log.push("clicked"), focus() {}, select() {},
            };
            Object.assign(context, { document: { body: { innerText: body }, title: "夹具", activeElement: field, readyState: "complete",
              querySelectorAll: (selector: string) => selector.startsWith("a[href]") ? [field] : [] },
              innerWidth: 800, innerHeight: 600, location: { href: url }, window: { scrollBy: () => log.push("scroll") } });
          }
          result = { result: { value: vm.runInContext(params.expression, context, { timeout: 500 }) } };
          break;
        }
      }
      send({ id, result });
    }
  });
  const launch: Launch = (_, args, profile, visible) => {
    const exit = deferred<void>();
    const target = { args, profile, visible, stopped: false, close() { target.stopped = true; exit.resolve(); } };
    launches.push(target);
    return { ready: Promise.resolve(origin.replace("http", "ws") + "/" + (launches.length - 1)), exited: exit.promise, stop: target.close };
  };
  return { origin, launch, launches, log, png, close() {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
  } };
}
