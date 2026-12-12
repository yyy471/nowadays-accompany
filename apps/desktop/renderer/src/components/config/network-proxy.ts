/** 出站代理策略：设置快照、草稿转换、提交前校验与生效状态文案（DL-209）。 */

export type NetworkProxyMode = 'auto' | 'manual' | 'off';

export type NetworkProxySettings = {
  mode: NetworkProxyMode;
  proxyUrl: string | null;
  noProxy: string | null;
  effective: {
    kind: 'direct' | 'proxy';
    source: string;
    proxyUrl: string | null;
  };
  systemProxyUrl: string | null;
};

export type NetworkProxyDraft = {
  mode: NetworkProxyMode;
  proxyUrl: string;
  noProxy: string;
};

export type NetworkProxyPayload = {
  mode: NetworkProxyMode;
  proxyUrl: string | null;
  noProxy: string | null;
};

export type NetworkProxyValidation =
  | { ok: true; payload: NetworkProxyPayload }
  | { ok: false; message: string; field: 'proxyUrl' | null };

export const NETWORK_PROXY_MODES: ReadonlyArray<{
  value: NetworkProxyMode;
  label: string;
  hint: string;
}> = [
  { value: 'auto', label: '跟随系统代理', hint: '先看环境变量，再看 Windows 系统代理；都没有就直连' },
  { value: 'manual', label: '手动填写', hint: '固定使用下面填写的地址' },
  { value: 'off', label: '直接连接', hint: '不使用任何代理，适合不需要代理的网络' },
];

/** 后端快照 → 可编辑草稿；null 统一转为空串，便于受控输入。 */
export function toNetworkProxyDraft(settings: NetworkProxySettings): NetworkProxyDraft {
  return {
    mode: settings.mode,
    proxyUrl: settings.proxyUrl ?? '',
    noProxy: settings.noProxy ?? '',
  };
}

export function isNetworkProxyDirty(
  draft: NetworkProxyDraft,
  settings: NetworkProxySettings | null,
): boolean {
  if (settings === null) return false;
  const baseline = toNetworkProxyDraft(settings);
  return draft.mode !== baseline.mode
    || (draft.mode === 'manual' && (draft.proxyUrl !== baseline.proxyUrl || draft.noProxy !== baseline.noProxy));
}

/** 与后端 `normalizeProxyUrl` 对齐的轻量校验：http/https/socks4/socks5，保留认证信息。 */
export function normalizeProxyInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(url.protocol)) return null;
  if (!url.hostname) return null;
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return null;
  const auth = url.username === '' ? '' : `${url.username}${url.password === '' ? '' : `:${url.password}`}@`;
  return `${url.protocol}//${auth}${url.host}`;
}

export function validateNetworkProxyDraft(
  draft: NetworkProxyDraft,
  settings: NetworkProxySettings | null = null,
): NetworkProxyValidation {
  // 隐藏的手动草稿仅供切回时继续编辑。保留已保存的绕过规则，避免误用未提交的改动。
  if (draft.mode !== 'manual') {
    return { ok: true, payload: { mode: draft.mode, proxyUrl: null, noProxy: settings?.noProxy ?? null } };
  }
  const proxyUrl = normalizeProxyInput(draft.proxyUrl);
  if (proxyUrl === null) {
    return {
      ok: false,
      field: 'proxyUrl',
      message: '请填写有效的 HTTP 或 SOCKS 代理地址。',
    };
  }
  return { ok: true, payload: { mode: 'manual', proxyUrl, noProxy: draft.noProxy.trim() || null } };
}

const DIRECT_REASONS: Record<string, string> = {
  off: '已选择直接连接',
  bypass: '目标地址在绕过列表中',
  unresolved: '未找到可用代理，直接连接',
};

const PROXY_SOURCES: Record<string, string> = {
  manual: '手动填写',
  environment: '环境变量',
  system: '系统代理',
};

/** 状态点三态：走代理为正常，直连按原因区分普通与提示。 */
export function networkProxyStatusLabel(settings: NetworkProxySettings | null): {
  tone: 'ok' | 'dirty' | 'off';
  label: string;
} {
  if (settings === null) return { tone: 'off', label: '正在读取…' };
  const { effective } = settings;
  if (effective.kind === 'proxy') {
    return {
      tone: 'ok',
      label: `经代理连接（${PROXY_SOURCES[effective.source] ?? effective.source}）`,
    };
  }
  if (settings.mode === 'manual') return { tone: 'dirty', label: '手动档未填写地址，暂时直连' };
  return {
    tone: effective.source === 'off' ? 'off' : 'dirty',
    label: DIRECT_REASONS[effective.source] ?? '直接连接',
  };
}

/** 只读摘要只展示主机和端口，避免把手动或系统代理的登录信息带到页面。 */
function displayProxyAddress(value: string): string {
  if (!value.includes('@')) return value;
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '已配置的地址';
  }
}

/** 生效路由的一行摘要，直接回答“现在到底走哪条路”。 */
export function networkProxyEffectiveText(settings: NetworkProxySettings): string {
  const { effective } = settings;
  if (effective.kind === 'proxy' && effective.proxyUrl !== null) {
    return `当前生效：经 ${displayProxyAddress(effective.proxyUrl)} 代理（${PROXY_SOURCES[effective.source] ?? effective.source}）`;
  }
  return `当前生效：直连（${DIRECT_REASONS[effective.source] ?? '未使用代理'}）`;
}

/** 跟随档但探测不到系统代理时的提示；无需代理的用户看到这条即可安心。 */
export function networkProxySystemHint(settings: NetworkProxySettings): string | null {
  if (settings.mode !== 'auto') return null;
  if (settings.proxyUrl !== null) return null;
  if (settings.effective.kind === 'proxy') return null;
  return settings.systemProxyUrl === null
    ? '未检测到系统代理，当前直接连接。'
    : `本机系统代理为 ${displayProxyAddress(settings.systemProxyUrl)}。`;
}
