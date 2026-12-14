import { AppError } from "../../domain/errors.js";
import type { WebPolicy } from "./network.js";

export type Params = Record<string, unknown>;
type Event = { method: string; sessionId?: string; params: Params };
type Reply = { id: number; result: Params; error?: unknown };
type Pending = { resolve(value: Params): void; reject(error: Error): void; timer: NodeJS.Timeout };
const disconnected = () => new Error("BROWSER_CDP_DISCONNECTED");

export class Cdp {
  private readonly calls = new Map<number, Pending>();
  private sequence = 0;
  private readonly active = new Map<string, string>();
  private readonly sessions = new Map<string, Promise<string>>();
  private readonly denied = new Set<string>();
  private constructor(private readonly socket: WebSocket, private readonly policy: WebPolicy) {
    socket.addEventListener("message", event => {
      try {
        const data: Reply | Event = JSON.parse(String(event.data));
        if ("id" in data) {
          const pending = this.calls.get(data.id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.calls.delete(data.id);
          if (data.error) pending.reject(new Error("BROWSER_CDP_FAILED"));
          else pending.resolve(data.result);
        } else void this.event(data).catch(() => this.close());
      } catch { this.close(); }
    });
    socket.addEventListener("close", () => this.close());
    socket.addEventListener("error", () => this.close());
  }

  static async connect(url: string, policy: WebPolicy, onDisconnect: () => void) {
    const socket = new WebSocket(url);
    const cdp = new Cdp(socket, policy);
    // 失去请求拦截和下载控制时，不能让无头进程留在后台继续运行。
    socket.addEventListener("close", onDisconnect, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(disconnected()), 5000);
        socket.addEventListener("open", () => { clearTimeout(timer); resolve(); });
        socket.addEventListener("error", () => { clearTimeout(timer); reject(disconnected()); });
      });
      await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
      await cdp.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: true,
        filter: [{ type: "page" }, { exclude: true }] });
      await Promise.all(cdp.sessions.values());
      return cdp;
    } catch (error) { cdp.close(); throw error; }
  }

  private async event({ method, sessionId, params }: Event) {
    if (method === "Target.attachedToTarget") {
      const target = params.targetInfo as { targetId: string; type: string };
      if (target.type !== "page") return;
      const id = String(params.sessionId);
      this.active.set(id, target.targetId);
      const ready = this.configure(id);
      this.sessions.set(target.targetId, ready);
      await ready;
    } else if (method === "Target.detachedFromTarget") {
      const id = String(params.sessionId);
      const target = this.active.get(id);
      if (target) this.sessions.delete(target);
      this.active.delete(id);
      this.denied.delete(id);
    } else if (method === "Fetch.requestPaused" && sessionId) {
      const { requestId } = params;
      const { url } = params.request as { url: string };
      const safe = await this.policy.target(url).then(() => true, () => false);
      if (!this.active.has(sessionId)) return;
      if (!safe && params.resourceType === "Document" && (!params.frameId || await this.isMainFrame(sessionId, params.frameId))) {
        this.denied.add(sessionId);
      }
      await this.send(safe ? "Fetch.continueRequest" : "Fetch.failRequest",
        safe ? { requestId } : { requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {
        // 标签关闭或导航被另一请求取代后，此请求已不存在。绝不回退为放行。
      });
    } else if (method === "Page.javascriptDialogOpening" && sessionId) {
      await this.send("Page.handleJavaScriptDialog", { accept: false }, sessionId);
    }
  }

  private async isMainFrame(id: string, frameId: unknown) {
    const { frameTree } = await this.send("Page.getFrameTree", {}, id);
    return (frameTree as { frame: { id: string } }).frame.id === frameId;
  }

  private async configure(id: string) {
    await this.send("Page.enable", {}, id);
    await this.send("Network.setBypassServiceWorker", { bypass: true }, id);
    await this.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, id);
    await this.send("Runtime.runIfWaitingForDebugger", {}, id);
    return id;
  }

  session(target: string) {
    const id = this.sessions.get(target);
    if (!id) throw new AppError(409, "BROWSER_TAB_GONE", "标签已关闭，请重新查看标签");
    return id;
  }

  check(id: string) {
    if (this.denied.delete(id)) throw new AppError(403, "BROWSER_URL_BLOCKED", "已阻止跳转到本机、内网或不受支持的地址");
  }

  send(method: string, params: Params = {}, sessionId?: string, timeout = 15_000): Promise<Params> {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) return reject(disconnected());
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error("BROWSER_CDP_TIMEOUT"));
      }, timeout);
      this.calls.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close() {
    for (const pending of this.calls.values()) {
      clearTimeout(pending.timer);
      pending.reject(disconnected());
    }
    this.calls.clear();
    if (this.socket.readyState < WebSocket.CLOSING) this.socket.close();
  }
}
