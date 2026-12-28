export type EngineeringThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export const THINKING_LEVEL_LABELS: Record<EngineeringThinkingLevel, string> = {
  off: '关闭（默认）',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
};
export type EngineeringMember = {
  resourceId: string; modelName: string; enabled: boolean;
  maxTokens?: number; contextWindow?: number; thinkingLevel?: EngineeringThinkingLevel;
};
type MemberState = 'ready' | 'disabled' | 'invalid' | 'maintenance' | 'cooldown';
export type MemberSummary = EngineeringMember & { resourceName: string | null; state: MemberState; retryAfterSeconds: number | null };
export type EngineeringSource = Pick<EngineeringMember, 'resourceId' | 'modelName'>;
export type ExecutorProbe = { installed: boolean; version: string | null; reason?: string };
export type EngineeringExecutor = ExecutorProbe & {
  id: string; displayName: string; driver: 'sdk' | 'cli'; enabled: boolean;
  modelProtocols: string[]; allowedMembers: EngineeringSource[] | null; hasCustomPath: boolean;
  compatibleMembers?: EngineeringSource[];
  readiness: EngineeringSettings['readiness']; compatibleCount: number; retryAfterSeconds: number | null;
};
export type ExecutorPatch = Pick<EngineeringExecutor, 'id'> & Partial<Pick<EngineeringExecutor, 'enabled' | 'allowedMembers'>> &
  { executablePath?: string | null; candidateId?: string };
export type EngineeringSettings = {
  revision: number;
  enabled: boolean;
  allowShell: boolean;
  mode: 'priority' | 'round_robin';
  members: MemberSummary[];
  readiness: 'disabled' | 'unbound' | 'empty' | 'exhausted' | 'ready' | 'unavailable';
  defaultExecutorId?: string;
  executors?: EngineeringExecutor[];
};

export function isOrdinaryResource(item: { kind: string; adminSeatOnly?: boolean; config: Record<string, unknown> }) {
  return !(item.kind === 'mcp' && (item.adminSeatOnly || item.config.command === 'nowadays-pi'));
}

export function sourceIncluded(sources: EngineeringSource[], member: EngineeringSource) {
  return sources.some(item => item.resourceId === member.resourceId && item.modelName === member.modelName);
}

export function executorSources(members: EngineeringSource[], permitted: EngineeringSource[]) {
  return members.filter(member => sourceIncluded(permitted, member)).map(({ resourceId, modelName }) => ({ resourceId, modelName }));
}

export function probeMessage(probe: ExecutorProbe) {
  if (probe.reason === 'ENGINEERING_CLI_VERSION_UNKNOWN') return '无法读取版本，请检查程序位置和运行权限';
  if (probe.reason === 'ENGINEERING_EXECUTABLE_INVALID') return '指定的程序不可用，请检查位置或恢复自动查找';
  if (probe.reason === 'ENGINEERING_SDK_NOT_FOUND') return '缺少执行器依赖，请修复应用安装';
  if (probe.reason === 'ENGINEERING_MANIFEST_INVALID') return '执行器清单无效，请检查安装版本';
  if (['ENGINEERING_ADAPTER_MISSING', 'ENGINEERING_ADAPTER_ROOT_INVALID', 'ENGINEERING_MANIFEST_MISSING',
    'ENGINEERING_ENTRY_MISSING'].includes(probe.reason ?? '')) return '执行器安装不完整，请修复应用安装';
  if (!probe.installed) return '未找到本机程序，请安装或指定位置';
  return probe.version ? '版本 ' + probe.version : '已找到本机程序';
}

export function memberInputs(members: EngineeringMember[]): EngineeringMember[] {
  return members.map(({ resourceId, modelName, enabled, maxTokens, contextWindow, thinkingLevel }) => ({
    resourceId, modelName, enabled,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  }));
}

/** 只同步撤销被移除成员的显式授权，保留其他成员（包括暂时不兼容的成员）。 */
export function removeEngineeringMember(settings: EngineeringSettings, target: EngineeringSource) {
  const members = memberInputs(settings.members.filter(member => !sourceIncluded([target], member)));
  const executors = (settings.executors ?? []).flatMap(({ id, allowedMembers }) =>
    allowedMembers && sourceIncluded(allowedMembers, target)
      ? [{ id, allowedMembers: allowedMembers.filter(member => !sourceIncluded([target], member)) }] : []);
  return { members, executors };
}

/** 以原服务和型号定位成员，重排后仍指向同一项。仅替换原有显式授权里的键。 */
export function editEngineeringMember(settings: EngineeringSettings, target: EngineeringSource,
  draft: Omit<EngineeringMember, 'enabled' | 'contextWindow'>) {
  const members = memberInputs(settings.members);
  const index = members.findIndex(item => sourceIncluded([target], item));
  if (index < 0) return null;
  const { enabled, contextWindow } = members[index];
  members[index] = { ...draft, enabled, ...(contextWindow === undefined ? {} : { contextWindow }) };
  const { resourceId, modelName } = draft;
  const executors = sourceIncluded([target], draft) ? [] : (settings.executors ?? []).flatMap(({ id, allowedMembers }) =>
    allowedMembers && sourceIncluded(allowedMembers, target)
      ? [{ id, allowedMembers: allowedMembers.map(item => sourceIncluded([target], item) ? { resourceId, modelName } : item) }] : []);
  return { members, executors };
}

export function moveMember(members: EngineeringMember[], index: number, direction: -1 | 1) {
  const target = index + direction;
  const next = memberInputs(members);
  if (next[index] && next[target]) [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export function memberStatus(member: MemberSummary, elapsedSeconds: number) {
  if (member.state === 'cooldown') {
    const remaining = Math.max(0, (member.retryAfterSeconds ?? 0) - elapsedSeconds);
    return remaining ? `冷却中 · ${remaining} 秒` : '等待刷新';
  }
  return { ready: '可用', disabled: '已停用', invalid: '服务或型号无效', maintenance: '维护中' }[member.state];
}

export type EngineeringAddDraft = { resourceId: string; modelName: string; maxTokens: string };
export type EngineeringAddErrors = { resourceId?: string; modelName?: string; maxTokens?: string };

/**
 * 添加成员纸笺的按项校验（DL-205）：服务必选且须在可用列表中，型号非空且不能与池中重复，
 * Token 留空即按协议自动，填了须为 1024～131072 的整数。返回全部原因供各 Field 就地提示。
 */
export function engineeringAddErrors(
  draft: EngineeringAddDraft,
  context: { serviceAvailable: boolean; duplicate: boolean },
): EngineeringAddErrors {
  const errors: EngineeringAddErrors = {};
  if (!context.serviceAvailable) errors.resourceId = '请选择模型服务';
  const modelName = draft.modelName.trim();
  if (!modelName) errors.modelName = '请填写模型名';
  else if (context.duplicate) errors.modelName = '这个服务和型号已在列表中';
  const tokens = draft.maxTokens.trim();
  if (tokens) {
    const parsed = Number(tokens);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 131072) {
      errors.maxTokens = '最大输出 Token 需为 1024～131072 的整数';
    }
  }
  return errors;
}
