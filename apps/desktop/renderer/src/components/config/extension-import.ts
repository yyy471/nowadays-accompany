import { ApiError } from '../../api';
import { T10, T11 } from './config-texts';

export type McpTransport = 'stdio' | 'streamable-http';

export type McpDraft =
  | {
      transport: 'stdio';
      name: string;
      command: string;
      args: string[];
      env: Record<string, string>;
      description: string;
    }
  | {
      transport: 'streamable-http';
      name: string;
      url: string;
      headers: Record<string, string>;
      description: string;
    };

export const COMMAND_MCP_RISK = '高风险：以当前用户权限执行本机命令，可访问工作空间外的文件';

const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_HEADER_VALUE_FORBIDDEN = /[\r\n\0]/;
const RESERVED_MCP_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'proxy-connection',
  'te',
  'trailer',
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
]);
const SENSITIVE_QUERY_NAME = /(?:key|token|secret|password|passwd|pwd|auth|bearer|cookie|credential|private)/i;

export function isRemoteMcpConfig(config: Record<string, unknown>): boolean {
  return config.transport === 'streamable-http' && typeof config.url === 'string';
}

export function isValidRemoteMcpUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2000) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.username === '' && parsed.password === '' && parsed.hash === ''
      && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isCommandMcp(config: Record<string, unknown>): boolean {
  if (isRemoteMcpConfig(config)) return false;
  const command = typeof config.command === 'string' ? config.command.replace(/^['"]|['"]$/g, '') : '';
  const args = Array.isArray(config.args) && config.args.every(arg => typeof arg === 'string') ? config.args as string[] : [];
  const leaf = command.split(/[\\/]/).at(-1)?.toLowerCase();
  if (/^npm(?:\.cmd|\.exe)?$/.test(leaf ?? '')) {
    const run = args.findIndex(arg => arg === 'run' || arg === 'run-script');
    const script = args[run + 1];
    if (run >= 0 && script === 'mcp:local:command') return true;
    if (run >= 0 && script === 'mcp:local' && args[run + 2] === '--' && args[run + 3] === '--mode' && args[run + 4] === 'command') return true;
  }
  const script = [command, ...args].some(arg => /(?:^|[\\/])(?:src[\\/]mcp[\\/]local-server\.(?:js|ts)|dist[\\/]mcp[\\/]local-server\.js)$/i.test(arg.replace(/^['"]|['"]$/g, '')) || /^\.?[\\/]?local-server\.(?:js|ts)$/i.test(arg.replace(/^['"]|['"]$/g, '')));
  return script && args.some((arg, i) => arg === '--mode' && args[i + 1] === 'command');
}

export type ExtensionPair = {
  id: string;
  key: string;
  value: string;
};

let nextPairSeq = 1;
export function createExtensionPair(key = '', value = ''): ExtensionPair {
  return { id: `pair-${nextPairSeq++}`, key, value };
}

export function pairsFromConfig(raw: unknown): ExtensionPair[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>).map(([key, value]) =>
    createExtensionPair(key, typeof value === 'string' ? value : value == null ? '' : String(value)),
  );
}

export function pairsFromJson(raw: string): { pairs: ExtensionPair[]; invalidJson: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { pairs: [], invalidJson: false };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { pairs: pairsFromConfig(parsed), invalidJson: false };
    }
  } catch { /* fall through */ }
  return { pairs: [], invalidJson: true };
}

export function pairsToRecord(pairs: ExtensionPair[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const key = pair.key.trim();
    if (!key && !pair.value) continue;
    if (key) out[key] = pair.value;
  }
  return out;
}

export function validateExtensionPairs(
  pairs: ExtensionPair[],
  kind: 'env' | 'headers',
  options?: { url?: string; savedUrl?: string },
): {
  record: Record<string, string> | null;
  error?: string;
  rowErrors: Record<string, string>;
} {
  const rowErrors: Record<string, string> = {};
  const seen = new Map<string, string>();
  const normalized: Record<string, string> = {};
  const nonEmpty = pairs.filter(pair => pair.key.trim() !== '' || pair.value !== '');
  if (kind === 'headers' && nonEmpty.length > 64) {
    return { record: null, error: '请求头最多支持 64 项。', rowErrors };
  }
  const siteChanged = Boolean(
    kind === 'headers'
    && options?.savedUrl
    && options?.url
    && isValidRemoteMcpUrl(options.url)
    && !sameOrigin(options.savedUrl, options.url),
  );
  let firstError: string | undefined;
  const markError = (id: string, message: string) => {
    if (!rowErrors[id]) rowErrors[id] = message;
    if (!firstError) firstError = message;
  };
  for (const pair of nonEmpty) {
    const key = pair.key.trim();
    if (!key) {
      markError(pair.id, '请填写键名，或删除此行。');
      continue;
    }
    if (kind === 'headers') {
      if (key.length > 200 || !HTTP_HEADER_NAME.test(key)) {
        markError(pair.id, '请求头名称含非法字符或过长。');
        continue;
      }
      if (pair.value.length > 4000 || HTTP_HEADER_VALUE_FORBIDDEN.test(pair.value)) {
        markError(pair.id, '请求头值不能包含换行或超过 4000 字符。');
        continue;
      }
      const lower = key.toLowerCase();
      if (RESERVED_MCP_HEADERS.has(lower)) {
        markError(pair.id, '不能覆盖协议保留请求头。');
        continue;
      }
      const prev = seen.get(lower);
      if (prev) {
        markError(prev, `键名「${key}」重复。`);
        markError(pair.id, `键名「${key}」重复。`);
        continue;
      }
      if (siteChanged && pair.value === '***') {
        markError(pair.id, '服务地址已更换，请重新填写请求头中的密钥或移除占位符 ***。');
        continue;
      }
      seen.set(lower, pair.id);
    } else {
      const prev = seen.get(key);
      if (prev) {
        markError(prev, `键名「${key}」重复。`);
        markError(pair.id, `键名「${key}」重复。`);
        continue;
      }
      seen.set(key, pair.id);
    }
    normalized[key] = pair.value;
  }
  return {
    record: firstError ? null : normalized,
    error: firstError,
    rowErrors,
  };
}

export function parseExtensionEnv(value: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.values(parsed).every(item => typeof item === 'string')) {
      return parsed as Record<string, string>;
    }
  } catch { return null; }
  return null;
}

export function parseExtensionHeaders(value: string): Record<string, string> | null {
  const parsed = parseExtensionEnv(value);
  if (!parsed) return null;
  const entries = Object.entries(parsed);
  if (entries.length > 64) return null;
  const seen = new Set<string>();
  const normalized: Record<string, string> = {};
  for (const [rawKey, item] of entries) {
    const key = rawKey.trim();
    if (!key || key.length > 200 || !HTTP_HEADER_NAME.test(key)) return null;
    if (item.length > 4000 || HTTP_HEADER_VALUE_FORBIDDEN.test(item)) return null;
    const lower = key.toLowerCase();
    if (RESERVED_MCP_HEADERS.has(lower) || seen.has(lower)) return null;
    seen.add(lower);
    normalized[key] = item;
  }
  return normalized;
}

export type ExtensionField = 'name' | 'command' | 'env' | 'url' | 'headers' | 'source';
export interface ExtensionIssue {
  field: ExtensionField;
  /** 纸笺分组：首错不在当前分组时展开完整表单。 */
  group: string;
  message: string;
}

function sameOrigin(a: string, b: string): boolean {
  try { return new URL(a.trim()).origin === new URL(b.trim()).origin; } catch { return false; }
}

function hasRedactedQuery(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    for (const [key, value] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_NAME.test(key) && value === '***') return true;
    }
  } catch { /* ignore */ }
  return false;
}

/** DL-205 / DL-274：MCP / Skill 新建与编辑共用的就地字段校验，返回顺序即首错聚焦顺序。 */
export function extensionIssues(input: {
  kind: 'mcp' | 'skill';
  transport?: McpTransport;
  name: string;
  command?: string;
  env?: string;
  url?: string;
  savedUrl?: string;
  headers?: string;
  source: string;
  nameRequired?: boolean;
}): ExtensionIssue[] {
  const issues: ExtensionIssue[] = [];
  // 扫描导入的 Skill 名称取自所选目录的 SKILL.md，导入入口没有名称输入；保存已有 Skill 仍用默认的必填校验。
  if (input.nameRequired !== false && !input.name.trim()) issues.push({ field: 'name', group: '名称', message: T10.name });
  if (input.kind === 'mcp') {
    if (input.transport === 'streamable-http') {
      const url = (input.url ?? '').trim();
      const siteChanged = Boolean(input.savedUrl && url && isValidRemoteMcpUrl(url) && !sameOrigin(input.savedUrl, url));
      if (!url) issues.push({ field: 'url', group: '服务地址', message: T10.url });
      else if (!isValidRemoteMcpUrl(url)) issues.push({ field: 'url', group: '服务地址', message: '请填写有效的 http:// 或 https:// 地址，且不要包含账号密码。' });
      else if (siteChanged && hasRedactedQuery(url)) issues.push({ field: 'url', group: '服务地址', message: '服务地址已更换，请重新填写地址中的密钥。' });
      const parsedHeaders = parseExtensionHeaders(input.headers ?? '{}');
      if (!parsedHeaders) issues.push({ field: 'headers', group: '请求头', message: '需要 JSON 对象，请求头名称合法、不使用协议保留头且不重名，值为不含换行的字符串' });
      else if (siteChanged && Object.values(parsedHeaders).some(value => value === '***')) {
        issues.push({ field: 'headers', group: '请求头', message: '服务地址已更换，请重新填写请求头中的密钥或移除占位符 ***。' });
      }
    } else {
      if (!(input.command ?? '').trim()) issues.push({ field: 'command', group: '启动命令', message: T10.command });
      if (!parseExtensionEnv(input.env ?? '')) issues.push({ field: 'env', group: '环境变量', message: T11 });
    }
  } else if (!input.source.trim()) {
    issues.push({ field: 'source', group: '来源目录', message: T10.source });
  }
  return issues;
}

export function extensionFieldError(issues: ExtensionIssue[], field: ExtensionField): string | undefined {
  return issues.find(issue => issue.field === field)?.message;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRemoteType(value: unknown): boolean {
  return value === 'http' || value === 'streamable-http' || value === 'streamableHttp';
}

export function parseMcpImport(raw: string): McpDraft[] {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('请粘贴完整的 MCP JSON 配置。'); }
  if (!record(data)) throw new Error('需要包含 mcpServers、command 或 url 的配置对象。');
  const defaultName = 'url' in data ? '远程工具' : '本地工具';
  const servers = 'mcpServers' in data ? data.mcpServers : { [String(data.name ?? defaultName)]: data };
  if (!record(servers) || !Object.keys(servers).length) throw new Error('配置中没有找到 MCP 服务。');
  return Object.entries(servers).map(([name, config]) => {
    if (!record(config)) throw new Error(`${name} 的服务配置无效。`);
    const kind = config.transport ?? config.type;
    if (kind === 'sse') {
      throw new Error(`${name} 使用已废弃的旧 SSE 传输，当前仅支持标准 Streamable HTTP 远程 MCP。`);
    }
    const remote = 'url' in config || isRemoteType(kind);
    if (remote) {
      if (kind !== undefined && !isRemoteType(kind)) {
        throw new Error(`${name} 的远程连接类型 ${String(kind)} 暂不支持，仅支持标准 Streamable HTTP。`);
      }
      if ('command' in config || 'args' in config || 'env' in config) {
        throw new Error(`${name} 不能同时包含本地命令与远程地址配置。`);
      }
      const unsupported = Object.keys(config).filter(key => !['type', 'transport', 'name', 'description', 'url', 'headers'].includes(key));
      if (unsupported.length) throw new Error(`${name} 含暂不支持的字段：${unsupported.join('、')}。`);
      if (typeof config.url !== 'string' || !isValidRemoteMcpUrl(config.url)) {
        throw new Error(`${name} 的远程地址 url 无效，请提供不含账号密码的 http:// 或 https:// 地址。`);
      }
      const rawHeaders = config.headers === undefined ? {} : config.headers;
      if (!record(rawHeaders) || !Object.values(rawHeaders).every(value => typeof value === 'string')) {
        throw new Error(`${name} 的 headers 应是键值均为文本的对象。`);
      }
      const headers = parseExtensionHeaders(JSON.stringify(rawHeaders));
      if (!headers) throw new Error(`${name} 的 headers 包含非法请求头名称或重复键。`);
      return {
        transport: 'streamable-http' as const,
        name,
        url: config.url.trim(),
        headers,
        description: typeof config.description === 'string' ? config.description : '',
      };
    }
    if (kind !== undefined && kind !== 'stdio') {
      throw new Error(`${name} 的连接类型 ${String(kind)} 暂不支持。`);
    }
    const unsupported = Object.keys(config).filter(key => !['type', 'transport', 'name', 'description', 'command', 'args', 'env'].includes(key));
    if (unsupported.length) throw new Error(`${name} 含暂不支持的字段：${unsupported.join('、')}。`);
    if (typeof config.command !== 'string' || !config.command.trim()) throw new Error(`${name} 缺少启动命令 command。`);
    if (config.command.trim().toLowerCase() === 'nowadays-browser') throw new Error('角色浏览器已由应用管理，请在 MCP 目录中选择它。');
    const args = config.args === undefined ? [] : config.args;
    const env = config.env === undefined ? {} : config.env;
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) throw new Error(`${name} 的 args 应是字符串数组。`);
    if (!record(env) || !Object.values(env).every(value => typeof value === 'string')) throw new Error(`${name} 的 env 应是键值均为文本的对象。`);
    return {
      transport: 'stdio' as const,
      name,
      command: config.command.trim(),
      args,
      env: env as Record<string, string>,
      description: typeof config.description === 'string' ? config.description : '',
    };
  });
}

export function personalArgument(value: string) {
  return /(?:[A-Za-z]:[\\/]|^[/~]|<[^>]+>|\$\{[^}]+\}|your[_-]|path[/\\]to[/\\])/i.test(value);
}

export function mcpSummary(server: string, command: string, args: string[], env: Record<string, string> | null) {
  const leaf = command.trim().replace(/^["']|["']$/g, '').split(/[\\/]/).at(-1) ?? '';
  const safeName = /^[\p{L}\p{N}_.+-]+(?: [\p{L}\p{N}_.+-]+)*$/u.test(leaf) ? leaf : '本地命令';
  const missing = Object.entries(env ?? {}).filter(([, value]) => !value.trim() || /<[^>]+>|\$\{[^}]+\}|your[_-]/i.test(value)).map(([key]) => key);
  return [server, safeName, `${args.length} 个参数`, ...(missing.length ? ['待补 ' + missing.join('、')] : [])].join(' · ');
}

export function remoteMcpSummary(server: string, url: string, headers: Record<string, string> | null) {
  let host = '远程地址';
  try { host = new URL(url.trim()).host || host; } catch { /* 保持兜底标签 */ }
  const entries = Object.entries(headers ?? {});
  const missing = entries.filter(([, value]) => !value.trim() || /<[^>]+>|\$\{[^}]+\}|your[_-]/i.test(value)).map(([key]) => key);
  return [server, '远程 MCP', host, `${entries.length} 个请求头`, ...(missing.length ? ['待补 ' + missing.join('、')] : [])].join(' · ');
}

export function skillIssue(reason: unknown) {
  if (!(reason instanceof ApiError)) return;
  if (reason.status === 400 && reason.code === 'SKILL_DIRECTORY_EMPTY') return { role: 'status' as const, text: '这个目录里还没有 Skill，可以换个目录再识别。' };
  if (reason.status === 400 && reason.code === 'SKILL_DIRECTORY_UNREADABLE') return { role: 'alert' as const, text: '目录无法读取，请检查路径与读取权限后再识别。' };
  if (reason.status === 409 && reason.code === 'SKILL_DIRECTORY_CHANGED') return { role: 'alert' as const, text: '目录内容已变更，请重新识别并选择技能。' };
}
