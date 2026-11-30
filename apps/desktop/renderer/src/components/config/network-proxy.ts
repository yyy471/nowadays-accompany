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
    || draft.proxyUrl !== baseline.proxyUrl
    || draft.noProxy !== baseline.noProxy;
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

export function validateNetworkProxyDraft(draft: NetworkProxyDraft): NetworkProxyValidation {
  const noProxy = draft.noProxy.trim();
  // 直连档完全不看地址：历史填写一律清空，避免留下“看着像配了代理”的假象。
  if (draft.mode === 'off') {
    return { ok: true, payload: { mode: 'off', proxyUrl: null, noProxy: noProxy || null } };
  }
  if (draft.mode === 'manual') {
    const proxyUrl = normalizeProxyInput(draft.proxyUrl);
    if (proxyUrl === null) {
      return {
        ok: false,
        field: 'proxyUrl',
        message: '手动代理需要形如 http://127.0.0.1:10808 或 socks5://127.0.0.1:1080 的地址',
      };
    }
    return { ok: true, payload: { mode: 'manual', proxyUrl, noProxy: noProxy || null } };
  }
  // 跟随档允许预填地址作为显式覆盖；非法时不提交，避免把坏地址写进设置。
  const proxyUrl = draft.proxyUrl.trim() === '' ? null : normalizeProxyInput(draft.proxyUrl);
  if (draft.proxyUrl.trim() !== '' && proxyUrl === null) {
    return {
      ok: false,
      field: 'proxyUrl',
      message: '代理地址无法识别，请留空以自动判断，或填写 http://127.0.0.1:10808 这类地址',
    };
  }
  return { ok: true, payload: { mode: draft.mode, proxyUrl, noProxy: noProxy || null } };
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

/** 生效路由的一行摘要，直接回答“现在到底走哪条路”。 */
export function networkProxyEffectiveText(settings: NetworkProxySettings): string {
  const { effective } = settings;
  if (effective.kind === 'proxy' && effective.proxyUrl !== null) {
    return `当前生效：经 ${effective.proxyUrl} 代理（${PROXY_SOURCES[effective.source] ?? effective.source}）`;
  }
  return `当前生效：直连（${DIRECT_REASONS[effective.source] ?? '未使用代理'}）`;
}

/** 跟随档但探测不到系统代理时的提示；无需代理的用户看到这条即可安心。 */
export function networkProxySystemHint(settings: NetworkProxySettings): string | null {
  if (settings.mode !== 'auto') return null;
  if (settings.proxyUrl !== null) return null;
  if (settings.effective.kind === 'proxy') return null;
  return settings.systemProxyUrl === null
    ? '本机未检测到系统代理，将直接连接；需要代理时请改用手动填写。'
    : `本机系统代理为 ${settings.systemProxyUrl}。`;
}
