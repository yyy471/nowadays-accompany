import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import type { AppStore } from "../../storage/core/app-store.js";
import {
  DEFAULT_OUTBOUND_PROXY_SETTINGS,
  normalizeProxyUrl,
  readWindowsSystemProxy,
  type OutboundNetwork,
  type OutboundProxySettings,
  type OutboundRoute,
} from "../../model/outbound-network.js";

/**
 * 出站网络设置（DL-209）。
 *
 * 只保存策略本身，真正的连接复用与分派器缓存由 `OutboundNetwork` 持有；
 * 更新设置后立即失效旧分派器，进行中的请求不受影响。
 */
export interface NetworkProxySettings extends OutboundProxySettings {}

export interface NetworkProxySettingsView extends NetworkProxySettings {
  /** 当前实际生效的路由，供设置页直接展示，不必让用户自己猜。 */
  effective: {
    kind: "direct" | "proxy";
    /** 直连原因或代理来源。 */
    source: string;
    /** 生效的代理地址；直连时为 null。 */
    proxyUrl: string | null;
  };
  /** 系统代理探测结果（仅 Windows 有意义），用于提示“为什么没生效”。 */
  systemProxyUrl: string | null;
}

export const networkProxySettingsUpdateSchema = z
  .object({
    mode: z.enum(["auto", "manual", "off"]),
    proxyUrl: z.string().trim().max(300).nullable().optional(),
    noProxy: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

export type NetworkProxySettingsUpdate = z.infer<
  typeof networkProxySettingsUpdateSchema
>;

const SETTINGS_META_KEY = "network_proxy_settings";

/** 设置页展示用的探测地址：只用于算路由，不发出真实请求。 */
const PROBE_URL = "https://aiplatform.googleapis.com/";

export interface NetworkProxySettingsServiceOptions {
  appStore: AppStore;
  network: OutboundNetwork;
  /** 系统代理探测；缺省交给 OutboundNetwork 自己的读取器。 */
  probeSystemProxy?: () => Promise<string | null>;
  /** 路由探测目标，测试可覆盖。 */
  probeUrl?: string;
}

export class NetworkProxySettingsService {
  private readonly appStore: AppStore;
  private readonly network: OutboundNetwork;
  private readonly probeSystemProxy: () => Promise<string | null>;
  private readonly probeUrl: string;

  constructor(options: NetworkProxySettingsServiceOptions) {
    this.appStore = options.appStore;
    this.network = options.network;
    // 缺省读 Windows Internet 选项，设置页才能如实说明“为什么没走代理”。
    this.probeSystemProxy = options.probeSystemProxy ?? readWindowsSystemProxy;
    this.probeUrl = options.probeUrl ?? PROBE_URL;
    this.network.setSettings(this.read());
  }

  get outbound(): OutboundNetwork {
    return this.network;
  }

  async get(): Promise<NetworkProxySettingsView> {
    const settings = this.read();
    const route = await this.network.routeFor(this.probeUrl);
    let systemProxyUrl: string | null = null;
    try {
      systemProxyUrl = await this.probeSystemProxy();
    } catch {
      systemProxyUrl = null;
    }
    return { ...settings, effective: effectiveOf(route), systemProxyUrl };
  }

  async update(
    input: NetworkProxySettingsUpdate,
  ): Promise<NetworkProxySettingsView> {
    const current = this.read();
    const mode = input.mode;
    const proxyUrl = input.proxyUrl === undefined
      ? current.proxyUrl
      : normalizeOptional(input.proxyUrl);
    // 绕过列表是主机名清单，不能按代理地址规范化，否则 `internal.local` 会被写成 URL。
    const noProxy = input.noProxy === undefined
      ? current.noProxy
      : normalizeBypassList(input.noProxy);
    if (mode === "manual" && proxyUrl === null) {
      throw invalidSettings("手动代理需要填写代理地址，例如 http://127.0.0.1:10808");
    }
    const next: NetworkProxySettings = { mode, proxyUrl, noProxy };
    this.appStore.setMeta(SETTINGS_META_KEY, JSON.stringify(next));
    this.network.setSettings(next);
    return this.get();
  }

  private read(): NetworkProxySettings {
    const raw = this.appStore.getMeta(SETTINGS_META_KEY);
    if (raw === null) return { ...DEFAULT_OUTBOUND_PROXY_SETTINGS };
    try {
      const parsed = z
        .object({
          mode: z.enum(["auto", "manual", "off"]),
          proxyUrl: z.string().nullable(),
          noProxy: z.string().nullable(),
        })
        .parse(JSON.parse(raw));
      return { mode: parsed.mode, proxyUrl: parsed.proxyUrl, noProxy: parsed.noProxy };
    } catch {
      return { ...DEFAULT_OUTBOUND_PROXY_SETTINGS };
    }
  }
}

function normalizeOptional(value: string | null): string | null {
  if (value === null || value.trim() === "") return null;
  try {
    return normalizeProxyUrl(value);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "PROXY_URL_UNSUPPORTED_SCHEME") {
      throw invalidSettings(
        "代理地址只支持 http://、https://、socks:// 与 socks5://（或 socks4://）",
      );
    }
    throw invalidSettings("代理地址无效，请填写形如 http://127.0.0.1:10808 的地址");
  }
}

/** 绕过列表按逗号／空白切分后重新拼装，去掉空项与多余分隔符。 */
function normalizeBypassList(value: string | null): string | null {
  if (value === null) return null;
  const entries = value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return entries.length === 0 ? null : entries.join(",");
}

function effectiveOf(route: OutboundRoute): NetworkProxySettingsView["effective"] {
  return route.kind === "proxy"
    ? { kind: "proxy", source: route.source, proxyUrl: route.url }
    : { kind: "direct", source: route.reason, proxyUrl: null };
}

function invalidSettings(message: string): AppError {
  return new AppError(400, "NETWORK_SETTINGS_INVALID", message);
}
