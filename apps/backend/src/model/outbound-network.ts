import { execFile } from "node:child_process";
import type { Socket } from "node:net";
import tls from "node:tls";
import { promisify } from "node:util";
import { SocksClient } from "socks";
import { Agent, ProxyAgent, type Dispatcher } from "undici";

/**
 * 出站网络策略（DL-209）。
 *
 * 模型请求原先一律直连：既忽略 Windows 系统代理，也忽略 `HTTPS_PROXY` 之类的
 * 环境变量，于是“浏览器能开、角色对话超时”会成为常态。这里把出站路径收敛成
 * 三档策略，并统一把连接阶段的上限放宽到 30 秒——undici 缺省的 10 秒会把
 * 握手慢但可用的链路直接判死。
 */

/** 连接阶段上限。与 90 秒的响应头超时分属两个阶段，互不替代。 */
export const OUTBOUND_CONNECT_TIMEOUT_MS = 30_000;

const SYSTEM_PROXY_TTL_MS = 30_000;

export type OutboundProxyMode = "auto" | "manual" | "off";

export interface OutboundProxySettings {
  /** auto：环境变量优先，其次系统代理；manual：只用填写的地址；off：强制直连。 */
  mode: OutboundProxyMode;
  /** manual 档使用；auto 档也允许填写作显式覆盖。 */
  proxyUrl: string | null;
  /** 追加的绕过列表，逗号分隔；与 NO_PROXY、回环地址合并。 */
  noProxy: string | null;
}

export const DEFAULT_OUTBOUND_PROXY_SETTINGS: OutboundProxySettings = {
  mode: "auto",
  proxyUrl: null,
  noProxy: null,
};

export type OutboundProxySource = "manual" | "environment" | "system";

export type OutboundRoute =
  | { kind: "direct"; reason: "off" | "bypass" | "unresolved" }
  | { kind: "proxy"; url: string; source: OutboundProxySource };

export interface OutboundRequestRoute {
  dispatcher: Dispatcher;
  route: OutboundRoute;
}

export interface OutboundNetworkOptions {
  settings?: OutboundProxySettings;
  /** 默认读 `process.env`；测试注入固定环境。 */
  env?: NodeJS.ProcessEnv;
  /** 默认读 Windows 系统代理；测试注入固定值。 */
  readSystemProxy?: () => Promise<string | null>;
  connectTimeoutMs?: number;
}

/** 允许的代理协议。SOCKS 由自定义 connector 打隧道，undici 本身只认 HTTP(S) 代理。 */
const PROXY_PROTOCOLS = new Set([
  "http:",
  "https:",
  "socks:",
  "socks4:",
  "socks4a:",
  "socks5:",
  "socks5h:",
]);

/**
 * 显式代理地址的规范化。保留用户名与密码（HTTP 基本认证与 SOCKS 认证都要用到），
 * 拒绝路径与查询串；未写协议时按 HTTP 代理处理，与酒馆的 `--requestProxyUrl` 一致。
 */
export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") throw new Error("PROXY_URL_EMPTY");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("PROXY_URL_INVALID");
  }
  if (!PROXY_PROTOCOLS.has(url.protocol)) {
    throw new Error("PROXY_URL_UNSUPPORTED_SCHEME");
  }
  if (url.hostname === "") throw new Error("PROXY_URL_INVALID");
  const path = url.pathname === "/" ? "" : url.pathname;
  if (path !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("PROXY_URL_INVALID");
  }
  // url.origin 会丢掉凭据，这里手动拼装。
  const auth = url.username === ""
    ? ""
    : `${url.username}${url.password === "" ? "" : `:${url.password}`}@`;
  return `${url.protocol}//${auth}${url.host}`;
}

export function isSocksProxyUrl(proxyUrl: string): boolean {
  try {
    return new URL(proxyUrl).protocol.startsWith("socks");
  } catch {
    return false;
  }
}

type ConnectorOptions = {
  hostname: string;
  protocol: string;
  port: string;
  servername?: string;
};

/** undici connector 的回调形态：成功给 socket，失败给 Error。 */
type ConnectorCallback = (...args: [null, Socket] | [Error, null]) => void;

/**
 * undici 传进来的 `port` 是 WHATWG URL 的字符串端口，默认端口（443/80）会被省成空串，
 * 必须按协议补齐，否则会向代理请求 `host:0`。
 */
export function connectorTargetPort(protocol: string, port: string): number {
  if (port !== "") return Number(port);
  return protocol === "https:" ? 443 : 80;
}

/**
 * undici 自定义 connector：先经 SOCKS 代理建隧道，需要 HTTPS 时再在隧道上做 TLS。
 * 路径与酒馆的 `socks-proxy-agent` 等价，只是接到 undici 的 Dispatcher 上。
 * 不用 undici 自带的 `Socks5ProxyAgent`：它只认 `socks5:`、每次启动打一条
 * 实验性告警，且不便于统一按 30 秒收口连接阶段。
 */
export function socksConnector(
  proxyUrl: string,
  connectTimeoutMs: number,
): (options: ConnectorOptions, callback: ConnectorCallback) => void {
  const proxy = new URL(proxyUrl);
  const proxyType = proxy.protocol.startsWith("socks4") ? 4 : 5;
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
  const proxyPort = proxy.port === "" ? 1080 : Number(proxy.port);
  const userId = proxy.username === "" ? undefined : decodeURIComponent(proxy.username);
  const password = proxy.password === "" ? undefined : decodeURIComponent(proxy.password);
  return (options, callback) => {
    const host = options.hostname.replace(/^\[|\]$/g, "");
    SocksClient.createConnection({
      command: "connect",
      proxy: {
        host: proxyHost,
        port: proxyPort,
        type: proxyType as 4 | 5,
        ...(userId === undefined ? {} : { userId }),
        ...(password === undefined ? {} : { password }),
      },
      destination: { host, port: connectorTargetPort(options.protocol, options.port) },
      timeout: connectTimeoutMs,
    }).then(({ socket }) => {
      if (options.protocol !== "https:") {
        callback(null, socket);
        return;
      }
      const secure = tls.connect({
        socket,
        servername: options.servername ?? host,
        // 模型接口都是 HTTP/1.1 SSE，显式声明避免协商到 h2 后流解析失败。
        ALPNProtocols: ["http/1.1"],
      });
      const timer = setTimeout(() => {
        secure.destroy(Object.assign(new Error("SOCKS_TLS_HANDSHAKE_TIMEOUT"), { code: "ETIMEDOUT" }));
      }, connectTimeoutMs);
      const failed = (error: Error) => {
        clearTimeout(timer);
        secure.off("secureConnect", connected);
        secure.destroy();
        callback(error, null);
      };
      const connected = () => {
        clearTimeout(timer);
        secure.off("error", failed);
        callback(null, secure);
      };
      secure.once("secureConnect", connected);
      secure.once("error", failed);
    }).catch((error: unknown) => {
      callback(error instanceof Error ? error : new Error(String(error)), null);
    });
  };
}

function targetPort(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function normalizeHost(hostname: string): string {
  const host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) return host.slice(1, -1);
  return host;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

/** 拆出 `host:port` 形式的绕过项；IPv6 字面量按方括号处理。 */
function splitHostPort(entry: string): { host: string; port: number | null } {
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    if (end > 0) {
      const rest = entry.slice(end + 1);
      const port = rest.startsWith(":") ? Number(rest.slice(1)) : null;
      return {
        host: entry.slice(1, end),
        port: Number.isInteger(port) ? port : null,
      };
    }
  }
  const parts = entry.split(":");
  if (parts.length === 2 && /^\d+$/.test(parts[1] ?? "")) {
    return { host: parts[0] ?? entry, port: Number(parts[1]) };
  }
  return { host: entry, port: null };
}

/**
 * 目标主机是否绕过代理。回环地址永远直连，其余按 `NO_PROXY` 与用户列表判断；
 * `*` 表示全部绕过，前导点与裸域名都按后缀匹配。
 */
export function proxyBypassed(
  hostname: string,
  noProxy: string | null,
  port: number,
): boolean {
  const host = normalizeHost(hostname);
  if (isLoopbackHost(host)) return true;
  if (noProxy === null || noProxy.trim() === "") return false;
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (entry === "*") return true;
    const parsed = splitHostPort(entry);
    if (parsed.port !== null && parsed.port !== port) continue;
    const suffix = parsed.host.startsWith(".")
      ? parsed.host.slice(1)
      : parsed.host;
    if (suffix === "") continue;
    if (host === suffix || host.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

const ENV_PROXY_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "HTTP_PROXY",
  "http_proxy",
] as const;

function proxyFromEnv(env: NodeJS.ProcessEnv): string | null {
  for (const key of ENV_PROXY_KEYS) {
    const raw = env[key];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    try {
      return normalizeProxyUrl(raw);
    } catch {
      // 单个键非法时继续看下一个，不让一条坏配置顶掉整条链路。
    }
  }
  return null;
}

function noProxyFromEnv(env: NodeJS.ProcessEnv): string | null {
  for (const key of ["NO_PROXY", "no_proxy"] as const) {
    const raw = env[key];
    if (typeof raw === "string" && raw.trim() !== "") return raw;
  }
  return null;
}

export interface OutboundRouteInput {
  settings: OutboundProxySettings;
  url: URL;
  env: NodeJS.ProcessEnv;
  systemProxy: string | null;
}

/** 纯函数：给定策略、目标与外部环境，算出这条请求实际走哪条路。 */
export function resolveOutboundRoute(input: OutboundRouteInput): OutboundRoute {
  const { settings, url, env, systemProxy } = input;
  const bypassList = [noProxyFromEnv(env), settings.noProxy]
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .join(",");
  const bypass = bypassList === "" ? null : bypassList;
  if (settings.mode === "off") return { kind: "direct", reason: "off" };
  if (proxyBypassed(url.hostname, bypass, targetPort(url))) {
    return { kind: "direct", reason: "bypass" };
  }
  if (settings.mode === "manual") {
    const manual = settings.proxyUrl === null
      ? null
      : safeNormalize(settings.proxyUrl);
    return manual === null
      ? { kind: "direct", reason: "unresolved" }
      : { kind: "proxy", url: manual, source: "manual" };
  }
  // auto：手动填写的地址视为显式覆盖，其次环境变量，最后系统代理。
  const manual = settings.proxyUrl === null
    ? null
    : safeNormalize(settings.proxyUrl);
  if (manual !== null) return { kind: "proxy", url: manual, source: "manual" };
  const fromEnv = proxyFromEnv(env);
  if (fromEnv !== null) {
    return { kind: "proxy", url: fromEnv, source: "environment" };
  }
  if (systemProxy !== null) {
    const normalized = safeNormalize(systemProxy);
    if (normalized !== null) {
      return { kind: "proxy", url: normalized, source: "system" };
    }
  }
  return { kind: "direct", reason: "unresolved" };
}

function safeNormalize(raw: string): string | null {
  try {
    return normalizeProxyUrl(raw);
  } catch {
    return null;
  }
}

/** 解析 `reg query` 的输出；独立导出以便用固定文本验证各种系统代理写法。 */
export function parseWindowsProxyOutput(output: string): string | null {
  const enable = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(output);
  if (enable === null || Number.parseInt(enable[1] ?? "0", 16) !== 1) {
    return null;
  }
  const server = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(output);
  if (server === null) return null;
  const raw = server[1] ?? "";
  // 形如 `http=127.0.0.1:10808;https=127.0.0.1:10808` 或直接 `127.0.0.1:10808`。
  if (raw.includes("=")) {
    const parts = new Map<string, string>();
    for (const item of raw.split(";")) {
      const [scheme, value] = item.split("=");
      if (scheme !== undefined && value !== undefined && value.trim() !== "") {
        parts.set(scheme.trim().toLowerCase(), value.trim());
      }
    }
    return parts.get("https") ?? parts.get("http") ?? null;
  }
  return raw === "" ? null : raw;
}

/**
 * 读取 Windows 系统代理（Internet 选项）。只认固定的 HTTP/HTTPS 代理地址；
 * PAC（AutoConfigURL）需要脚本解释器，这里明确不支持，交由用户改用手动档。
 */
export async function readWindowsSystemProxy(): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  let output: string;
  try {
    output = await promisify(execFile)("reg", ["query", key], {
      encoding: "latin1",
      windowsHide: true,
    }).then((result) => result.stdout);
  } catch {
    return null;
  }
  return parseWindowsProxyOutput(output);
}

/**
 * 分派器的超时三元组。走代理时 undici 把「连代理」和「经隧道对目标做 TLS 握手」
 * 拆成两段超时：connect 只管到代理的 TCP，requestTls 才是常被 10 秒默认值掐断
 * 的那一段，三者必须一起放宽，否则对话仍会在 10 秒处失败。
 */
export function outboundDispatcherTimeouts(connectTimeoutMs: number): {
  connect: { timeout: number };
  requestTls: { timeout: number };
  proxyTls: { timeout: number };
} {
  const connect = { timeout: connectTimeoutMs };
  return { connect, requestTls: connect, proxyTls: connect };
}

/**
 * 每个应用独立持有出站策略和连接。分派器按“直连/代理地址”缓存，设置变更时优雅关闭
 * 旧分派器（进行中的请求不受影响），新请求立刻使用新策略。
 */
export class OutboundNetwork {
  private settings: OutboundProxySettings;
  private readonly env: NodeJS.ProcessEnv;
  private readonly readSystemProxy: () => Promise<string | null>;
  private readonly connectTimeoutMs: number;
  private readonly dispatchers = new Map<string, Dispatcher>();
  private readonly retiring = new Set<Promise<void>>();
  private closing: Promise<void> | undefined;
  private systemProxyCache: { value: string | null; readAt: number } | null = null;

  constructor(options: OutboundNetworkOptions = {}) {
    this.settings = options.settings ?? { ...DEFAULT_OUTBOUND_PROXY_SETTINGS };
    this.env = options.env ?? process.env;
    this.readSystemProxy = options.readSystemProxy ?? readWindowsSystemProxy;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? OUTBOUND_CONNECT_TIMEOUT_MS;
  }

  /** 应用新策略；旧分派器进入优雅关闭，不会中断在途请求。 */
  setSettings(settings: OutboundProxySettings): void {
    this.settings = settings;
    this.systemProxyCache = null;
    for (const dispatcher of this.dispatchers.values()) {
      const pending = dispatcher.close().catch(() => undefined);
      this.retiring.add(pending);
      void pending.finally(() => this.retiring.delete(pending));
    }
    this.dispatchers.clear();
  }

  async routeFor(target: string): Promise<OutboundRoute> {
    const url = new URL(target);
    const input = { settings: this.settings, url, env: this.env };
    const route = resolveOutboundRoute({ ...input, systemProxy: null });
    // 回环与显式策略已有确定路由，无需为这次请求等待系统代理探测。
    if (this.settings.mode !== "auto" || route.kind !== "direct" || route.reason !== "unresolved") return route;
    return resolveOutboundRoute({ ...input, systemProxy: await this.systemProxy() });
  }

  /** 供请求层使用：一次解析出分派器与路由（路由用于失败诊断）。 */
  async resolve(target: string): Promise<OutboundRequestRoute> {
    const route = await this.routeFor(target);
    if (this.closing) throw new Error("OUTBOUND_NETWORK_CLOSED");
    return { dispatcher: this.dispatcherFor(route), route };
  }

  close(): Promise<void> {
    if (!this.closing) {
      const pending = [...this.dispatchers.values()].map(dispatcher => dispatcher.close());
      this.dispatchers.clear();
      this.closing = Promise.allSettled([...pending, ...this.retiring]).then(() => undefined);
    }
    return this.closing;
  }

  private dispatcherFor(route: OutboundRoute): Dispatcher {
    const key = route.kind === "proxy" ? `proxy:${route.url}` : "direct";
    const cached = this.dispatchers.get(key);
    if (cached !== undefined) return cached;
    const connect = { timeout: this.connectTimeoutMs };
    // 走代理时 connect 只管到代理的 TCP，requestTls 才是常被 10 秒默认值掐断的那一段。
    const timeoutOptions = outboundDispatcherTimeouts(this.connectTimeoutMs);
    let created: Dispatcher;
    if (route.kind !== "proxy") {
      created = new Agent({ connect });
    } else if (isSocksProxyUrl(route.url)) {
      // SOCKS 只能走自定义 connector：超时由 connector 自己按 connectTimeoutMs 收口。
      created = new Agent({
        connect: socksConnector(route.url, this.connectTimeoutMs),
      });
    } else {
      created = new ProxyAgent({
        uri: route.url,
        connect,
        requestTls: timeoutOptions.requestTls,
        proxyTls: timeoutOptions.proxyTls,
      });
    }
    this.dispatchers.set(key, created);
    return created;
  }

  private async systemProxy(): Promise<string | null> {
    if (this.settings.mode === "off") return null;
    const now = Date.now();
    if (
      this.systemProxyCache !== null &&
      now - this.systemProxyCache.readAt < SYSTEM_PROXY_TTL_MS
    ) {
      return this.systemProxyCache.value;
    }
    let value: string | null = null;
    try {
      value = await this.readSystemProxy();
    } catch {
      value = null;
    }
    this.systemProxyCache = { value, readAt: now };
    return value;
  }
}

let fallback: OutboundNetwork | null = null;

/** 未装配时的直连分派器，仍享受 30 秒连接上限。 */
export function fallbackOutboundNetwork(): OutboundNetwork {
  fallback ??= new OutboundNetwork({
    settings: { mode: "off", proxyUrl: null, noProxy: null },
  });
  return fallback;
}
