import { setTimeout as delay } from "node:timers/promises";
import { AppError } from "../../domain/errors.js";
import type { McpToolCallResult } from "../client.js";
import type { Cdp, Params } from "./cdp.js";
import type { WebPolicy } from "./network.js";
import { inputs, interactScript, snapshotScript, type Action, type BrowserTool } from "./tools.js";

type Target = { type: string; targetId: string; title: string; url: string };
type Snapshot = { title: string; url: string; ready: string; blocked: string; text: string; elements: string[] };
const invalid = () => new AppError(400, "BROWSER_ARGUMENTS_INVALID", "请核对操作、标签编号及 browser_read 最近返回的元素编号");
const result = (data: unknown): McpToolCallResult => ({ isError: false, content: [{ type: "text", text: JSON.stringify(data) }] });
const blocked = (reason: string) => {
  throw new AppError(409, "BROWSER_BLOCKED", reason + "，请停止重试并告知用户，在「角色配置 → 工具与技能 → MCP」打开该角色的浏览器，亲自处理网站验证");
};

export class BrowserPages {
  private current = "";
  private readonly ids = new Map<string, number>();
  private sequence = 0;
  private world?: { session: string; loader: string; contextId: number };
  private snapshot: { target: string; url: string } | undefined;

  constructor(private readonly cdp: Cdp, private readonly policy: WebPolicy) {}

  async tabs() {
    const { targetInfos } = await this.cdp.send("Target.getTargets");
    const tabs = [];
    for (const t of targetInfos as Target[]) {
      if (t.type !== "page") continue;
      if (!t.url) t.url = "about:blank";
      if (t.url !== "about:blank") {
        try { await this.policy.target(t.url); }
        catch { continue; }
      }
      if (!this.ids.has(t.targetId)) this.ids.set(t.targetId, ++this.sequence);
      tabs.push({ tab: this.ids.get(t.targetId)!, target: t.targetId, title: t.title.slice(0, 200), url: t.url });
    }
    return tabs.sort((a, b) => a.tab - b.tab);
  }

  private async select(tab?: number, create = false, checkDispatch?: () => void) {
    const tabs = await this.tabs();
    const choice = tab ? tabs.find(t => t.tab === tab) : tabs.find(t => t.target === this.current) ?? tabs[0];
    if (tab && !choice) throw invalid();
    checkDispatch?.();
    if (create || !choice) {
      const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank" });
      checkDispatch?.();
      this.current = String(targetId);
    } else this.current = choice.target;
    await this.cdp.send("Target.activateTarget", { targetId: this.current });
    return this.cdp.session(this.current);
  }

  async restore(urls: string[], closing: () => boolean) {
    let restored = 0;
    for (const url of urls) {
      if (closing()) break;
      if (!await this.policy.target(url).catch(() => null)) continue;
      const id = await this.select(undefined, restored++ > 0);
      // 某个旧标签超时不应堵住其它网页或阻止用户接管。
      await this.cdp.send("Page.navigate", { url }, id, 5000).catch(() => {});
    }
  }

  async savedTabs() {
    const tabs = await this.tabs();
    return tabs.filter(t => t.url !== "about:blank").sort((a, b) =>
      Number(a.target === this.current) - Number(b.target === this.current)).map(t => t.url);
  }

  private async evaluate<T>(id: string, expression: string, checkDispatch?: () => void) {
    this.cdp.check(id);
    const { frameTree } = await this.cdp.send("Page.getFrameTree", {}, id);
    const { frame } = frameTree as { frame: { id: string; loaderId: string; url: string; unreachableUrl?: string } };
    if (frame.unreachableUrl) throw new AppError(422, "BROWSER_LOAD_FAILED", "页面加载失败，请检查网络或网址");
    if (frame.url !== "about:blank") await this.policy.target(frame.url);
    // 同一文档复用隔离世界中的引用。跨页后即使 URL 相同也不能重用旧编号。
    if (this.world?.session !== id || this.world.loader !== frame.loaderId) {
      const { executionContextId } = await this.cdp.send("Page.createIsolatedWorld", {
        frameId: frame.id, worldName: "nowadays-browser",
      }, id);
      this.world = { session: id, loader: frame.loaderId, contextId: Number(executionContextId) };
      this.snapshot = undefined;
    }
    // 查帧、校验网址和创建隔离世界都可能等待。执行交互脚本前只复查，不重复派发计量。
    checkDispatch?.();
    const reply = await this.cdp.send("Runtime.evaluate", {
      expression, contextId: this.world.contextId, returnByValue: true, timeout: 3000,
    }, id);
    if (reply.exceptionDetails) throw new Error("BROWSER_EVALUATION_FAILED");
    return (reply.result as { value: T }).value;
  }

  private async inspect(id: string, read = false, navigating = false) {
    const expression = snapshotScript.replace("READ_ELEMENTS", String(read)).replace("READ_TEXT", String(read));
    const deadline = Date.now() + 8000;
    for (;;) {
      const page = await this.evaluate<Snapshot>(id, expression);
      if (page.url !== "about:blank") await this.policy.target(page.url);
      if (page.blocked) blocked(page.blocked);
      if (page.ready !== "loading" && !(navigating && page.url === "about:blank")) return page;
      if (Date.now() >= deadline) {
        throw new AppError(408, "BROWSER_PAGE_PENDING", "页面仍在加载，稍后请读取当前页");
      }
      await delay(100);
    }
  }

  private async act(id: string, args: Action, checkDispatch?: () => void) {
    const { action, ref, text, key } = args;
    const page = await this.inspect(id);
    if (action === "forward" || action === "back") {
      const history = await this.cdp.send("Page.getNavigationHistory", {}, id);
      const entry = (history.entries as { url: string; id: number }[])[Number(history.currentIndex) + (action === "back" ? -1 : 1)];
      if (!entry) throw invalid();
      await this.policy.target(entry.url);
      checkDispatch?.();
      await this.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, id);
      return;
    }
    if (((action === "type" || action === "click") && !ref) || (action === "type" && !text) ||
        (action === "press" && !key) || (ref && (this.snapshot?.target !== this.current || this.snapshot.url !== page.url))) throw invalid();
    const expression = interactScript.replace("ACTION", JSON.stringify({ action, ref, delta: args.delta }));
    if (!await this.evaluate<boolean>(id, expression, checkDispatch)) throw invalid();
    // 聚焦后任务可能已取消。按键一旦按下仍须发出对应的抬起事件。
    if (action === "type" || action === "press") checkDispatch?.();
    if (action === "type") await this.cdp.send("Input.insertText", { text }, id);
    if (action === "press" && key) {
      const codes = { Enter: 13, Tab: 9, Escape: 27, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, Space: 32 };
      const params = { key: key === "Space" ? " " : key, code: key, windowsVirtualKeyCode: codes[key] };
      await this.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyDown",
        ...(key === "Enter" ? { text: "\r" } : key === "Space" ? { text: " " } : {}) }, id);
      await this.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" }, id);
    }
  }

  async call(name: BrowserTool, args: Params, dispatch: () => void, checkDispatch?: () => void): Promise<McpToolCallResult> {
    if (name === "browser_tabs") {
      const { tab, action = "list" } = inputs.browser_tabs.parse(args);
      if (action !== "list" && !tab) throw invalid();
      dispatch();
      if (action === "switch") await this.select(tab, false, checkDispatch);
      if (action === "close") {
        const open = await this.tabs();
        const chosen = open.find(t => t.tab === tab);
        if (!chosen) throw invalid();
        // 最后一页关闭前保留空白页，避免浏览器自行退出抢先断开协议。
        if (open.length === 1) await this.select(undefined, true, checkDispatch);
        checkDispatch?.();
        await this.cdp.send("Target.closeTarget", { targetId: chosen.target });
        if (chosen.target === this.current) this.current = "";
      }
      const tabs = await this.tabs();
      if (!tabs.some(t => t.target === this.current)) this.current = tabs[0]?.target ?? "";
      return result(tabs.map(({ target, ...t }) => ({ ...t, current: this.current === target })));
    }
    let id: string;
    if (name === "browser_open") {
      const { tab, newTab, url } = inputs.browser_open.parse(args);
      if ((!url && !tab) || (newTab && tab)) throw invalid();
      if (url) await this.policy.target(url);
      dispatch();
      id = await this.select(tab, newTab, checkDispatch);
      if (url) {
        checkDispatch?.();
        const response = await this.cdp.send("Page.navigate", { url }, id);
        this.cdp.check(id);
        if (response.isDownload) throw new AppError(403, "BROWSER_DOWNLOAD_DENIED", "已禁止下载文件");
        if (response.errorText) throw new AppError(422, "BROWSER_LOAD_FAILED", "页面加载失败，请检查网址或网络");
        await delay(100);
      }
    } else {
      dispatch();
      id = await this.select(undefined, false, checkDispatch);
      if (name === "browser_act") {
        await this.act(id, inputs.browser_act.parse(args), checkDispatch);
        await delay(120);
      }
    }
    const page = await this.inspect(id, name === "browser_read", name === "browser_open" && !!args.url).catch(error => {
      // 前置检查失败时没有交互。发出按键或点击后，结果页不可达不能证明操作失败。
      if (name === "browser_act" && error instanceof AppError &&
          (error.code === "BROWSER_PAGE_PENDING" || error.code === "BROWSER_LOAD_FAILED")) {
        throw new AppError(408, "BROWSER_ACTION_UNCONFIRMED", "操作结果未确认，请先读取当前页再决定是否重试");
      }
      throw error;
    });
    const { url, title, text, elements } = page;
    if (name === "browser_screenshot") {
      checkDispatch?.();
      const { data } = await this.cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, id);
      return { isError: false, content: [{ type: "image", mimeType: "image/png", data }] };
    }
    if (name === "browser_read") {
      this.snapshot = { url, target: this.current };
      return { ...result({ title, url, elements }), structuredContent: { webReading: { url, text }, title, elements } };
    }
    return result({ title, url, summary: text, hint: "用 browser_read 获取正文与可操作编号" });
  }
}
