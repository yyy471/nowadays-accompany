import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AppError } from "../../domain/errors.js";
import { browserPathKey, isManagedBrowserResource, managedBrowserCommand } from "../../domain/resource.js";
import { Cdp, type Params } from "../../mcp/browser/cdp.js";
import { browserArgs, detectBrowser, executable, launchBrowser, profileDirectory, type Launch, type BrowserProcess } from "../../mcp/browser/launch.js";
import { browserProxy, WebPolicy, type BrowserNetwork } from "../../mcp/browser/network.js";
import { BrowserPages } from "../../mcp/browser/pages.js";
import { inputs, type BrowserTool } from "../../mcp/browser/tools.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { RoleAccess } from "../role/role-access.js";
import type { RoleExternalRuntimes, RuntimeHandle } from "../role/role-external-runtimes.js";

export interface BrowserFixture {
  launch: Launch;
  origin: string;
  idleMs?: number;
}

type Instance = {
  visible: boolean;
  handle: RuntimeHandle;
  process?: BrowserProcess;
  pages?: BrowserPages;
  cdp?: Cdp;
  proxy?: Awaited<ReturnType<typeof browserProxy>>;
  closing: boolean;
  profile: string;
  started: Promise<void>;
};

const occupied = () => new AppError(409, "BROWSER_LOGIN_ACTIVE", "用户正在浏览器窗口中操作，请稍后再试");
const unavailable = () => new AppError(409, "BROWSER_ROLE_INACTIVE", "角色已停机或正在释放浏览器，请在角色活动时重试");
const tabFile = "nowadays-tabs.json";

function savedUrls(profile: string): string[] {
  try {
    const file = path.join(profile, tabFile);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) return [];
    const urls: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(urls) ? urls.filter(url => typeof url === "string" && /^https?:\/\//i.test(url)) : [];
  } catch { return []; }
}

export class ManagedBrowser {
  private readonly sessions = new Map<string, Instance>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly opening = new Set<string>();
  private readonly policy: WebPolicy;

  constructor(private readonly app: AppStore, private readonly roles: RoleAccess,
    private readonly runtimes: RoleExternalRuntimes, private readonly root: string,
    private readonly network: BrowserNetwork, private readonly fixture?: BrowserFixture) {
    this.policy = new WebPolicy(fixture?.origin);
  }

  private resource() {
    const resource = this.app.listResources("mcp").find(isManagedBrowserResource);
    if (!resource) throw new AppError(404, "BROWSER_NOT_INSTALLED", "未找到内置角色浏览器");
    return resource;
  }

  private settings() {
    const { resourceId } = this.resource();
    const customPath = this.app.getMeta(browserPathKey(resourceId)) || null;
    const detectedPath = detectBrowser();
    let effectivePath = detectedPath;
    if (customPath) {
      try { effectivePath = executable(customPath); } catch { effectivePath = null; }
    }
    return { resourceId, customPath, detectedPath, effectivePath };
  }

  private binding(roleId: string, resourceId: string) {
    return this.roles.withStore(roleId, ({ business }) => business.listRoleBindings(roleId)
      .find(b => b.resourceId === resourceId && b.capability === "mcp"));
  }

  status(roleId?: string) {
    const settings = this.settings();
    const roles = (roleId ? [this.roles.requireReady(roleId)] : this.app.listRoleIndexes()).flatMap(index => {
      if (index.initStatus !== "ready") return [];
      const id = index.roleId;
      const binding = this.binding(id, settings.resourceId);
      if (!binding && !roleId) return [];
      const instance = this.sessions.get(id);
      const login = this.opening.has(id) ? "opening" : instance?.visible ? "open" : "closed";
      const name = this.roles.withStore(id, ({ business }) => business.getRole(id).displayName);
      return [{ roleId: id, name, bound: !!binding, enabled: !!binding?.enabled, login }];
    });
    return { ...settings, roles };
  }

  savePath(resourceId: string, file: string | null) {
    if (this.resource().resourceId !== resourceId) throw new AppError(409, "BROWSER_CHANGED", "资源已更新，请刷新");
    const value = file ? executable(file) : "";
    this.app.setMeta(browserPathKey(resourceId), value);
    return this.status();
  }

  // 同角色的调用串行，登录请求在排队前即占位。不同角色不相互等待。
  private async serial<T>(id: string, action: () => Promise<T>) {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(action);
    const done = result.then(() => {}, () => {});
    this.queues.set(id, done);
    try { return await result; }
    finally { if (this.queues.get(id) === done) this.queues.delete(id); }
  }

  async login(roleId: string) {
    if (this.opening.has(roleId) || this.sessions.get(roleId)?.visible) throw occupied();
    this.opening.add(roleId);
    try {
      await this.serial(roleId, async () => {
        const check = () => {
          const resource = this.resource();
          if (!resource.enabled || !this.binding(roleId, resource.resourceId)?.enabled) {
            throw new AppError(409, "BROWSER_NOT_BOUND", "请先在角色配置中启用浏览器，并检查全局开关");
          }
        };
        check();
        await this.sessions.get(roleId)?.handle.release();
        check();
        await this.start(roleId, true);
      });
    } finally { this.opening.delete(roleId); }
    return this.status(roleId);
  }

  async call(roleId: string, name: BrowserTool, args: Params, dispatch: () => void, checkDispatch?: () => void) {
    if (this.opening.has(roleId) || this.sessions.get(roleId)?.visible) throw occupied();
    return this.serial(roleId, async () => {
      let instance = this.sessions.get(roleId);
      if (this.opening.has(roleId) || instance?.visible) throw occupied();
      if (!inputs[name].safeParse(args).success) throw new AppError(400, "BROWSER_ARGUMENTS_INVALID", "请核对浏览器操作参数");
      if (name === "browser_open" && typeof args.url === "string") await this.policy.target(args.url);
      checkDispatch?.();
      if (instance?.closing) { await instance.handle.release(); instance = undefined; }
      instance ??= await this.start(roleId, false);
      const done = instance.handle.hold();
      try {
        return await instance.pages!.call(name, args, dispatch, checkDispatch);
      } catch (error) {
        if (!(error instanceof AppError)) await instance.handle.release();
        throw error;
      } finally { done(); }
    });
  }

  private async start(id: string, visible: boolean) {
    const { effectivePath } = this.settings();
    if (!effectivePath && !this.fixture) throw new AppError(409, "BROWSER_NOT_FOUND", "未找到可用浏览器，请在「设置 → 工具与技能 → MCP」检查 Chrome 或 Edge 路径");
    let handle: RuntimeHandle;
    try {
      handle = this.runtimes.register(id, managedBrowserCommand, {
        ...(this.fixture?.idleMs && { idleMs: this.fixture.idleMs }),
        close: () => this.close(id, instance),
      });
    } catch { throw unavailable(); }
    const instance: Instance = { handle, visible, closing: false, profile: "", started: Promise.resolve() };
    this.sessions.set(id, instance);
    const done = handle.hold();
    instance.started = this.launch(id, instance, effectivePath);
    try {
      await instance.started;
      if (instance.closing) throw unavailable();
      return instance;
    } catch (error) {
      await handle.release();
      if (error instanceof AppError) throw error;
      throw new AppError(502, "BROWSER_START_FAILED", "浏览器启动失败，请检查程序和角色目录");
    } finally {
      if (!visible) done();
    }
  }

  private async launch(id: string, instance: Instance, file: string | null) {
    instance.proxy = await browserProxy(this.network, this.policy);
    if (instance.closing) throw unavailable();
    const profile = instance.profile = profileDirectory(this.root, id);
    const args = browserArgs(profile, instance.proxy.url, instance.visible);
    const urls = savedUrls(profile);
    if (instance.visible && urls.length) {
      const target = await this.policy.target(urls.at(-1)!).catch(() => null);
      if (target) args[args.length - 1] = target.url.href;
    }
    if (instance.closing) throw unavailable();
    const command = this.fixture ? "fixture" : executable(file!);
    const proc = instance.process = (this.fixture?.launch ?? launchBrowser)(command, args, profile, instance.visible);
    void proc.exited.then(() => instance.handle.release()).catch(() => console.warn("BROWSER_RELEASE_FAILED", id));
    const endpoint = await proc.ready;
    if (!instance.visible) {
      instance.cdp = await Cdp.connect(endpoint, this.policy, () => { if (!instance.closing) proc.stop(); });
      instance.pages = new BrowserPages(instance.cdp, this.policy);
      await instance.pages.restore(urls, () => instance.closing);
    }
  }

  private async close(id: string, instance: Instance) {
    instance.closing = true;
    const proc = instance.process;
    if (!instance.pages) proc?.stop();
    await instance.started.catch(() => {});
    if (instance.pages && instance.cdp) {
      try {
        const tabs = await Promise.race([instance.pages.savedTabs(), delay(1000, null, { ref: false })]);
        if (tabs && profileDirectory(this.root, id) === instance.profile) {
          const temp = path.join(instance.profile, randomUUID() + ".tmp");
          fs.writeFileSync(temp, JSON.stringify(tabs), { flag: "wx", mode: 0o600 });
          fs.renameSync(temp, path.join(instance.profile, tabFile));
        }
      } catch { /* 崩溃或断连时保留上次成功保存的标签 */ }
      await instance.cdp.send("Browser.close", {}, undefined, 1000).catch(() => {});
      await Promise.race([proc?.exited, delay(1500, undefined, { ref: false })]);
    }
    instance.cdp?.close();
    proc?.stop();
    await proc?.exited;
    instance.proxy?.close();
    if (this.sessions.get(id) === instance) this.sessions.delete(id);
  }
}
