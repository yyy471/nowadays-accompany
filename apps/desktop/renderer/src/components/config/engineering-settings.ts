export type EngineeringThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export type EngineeringMember = {
  resourceId: string; modelName: string; enabled: boolean;
  maxTokens?: number; contextWindow?: number; thinkingLevel?: EngineeringThinkingLevel;
};
type MemberState = 'ready' | 'disabled' | 'invalid' | 'maintenance' | 'cooldown';
export type MemberSummary = EngineeringMember & { resourceName: string | null; state: MemberState; retryAfterSeconds: number | null };
export type EngineeringSettings = {
  enabled: boolean;
  allowShell: boolean;
  mode: 'priority' | 'round_robin';
  members: MemberSummary[];
  readiness: 'disabled' | 'unbound' | 'empty' | 'exhausted' | 'ready';
};

export function isOrdinaryResource(item: { kind: string; adminSeatOnly?: boolean; config: Record<string, unknown> }) {
  return !(item.kind === 'mcp' && (item.adminSeatOnly || item.config.command === 'nowadays-pi'));
}

export function memberInputs(members: EngineeringMember[]): EngineeringMember[] {
  return members.map(({ resourceId, modelName, enabled, maxTokens, contextWindow, thinkingLevel }) => ({
    resourceId, modelName, enabled,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  }));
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
  else if (context.duplicate) errors.modelName = '这个服务和型号已在池中';
  const tokens = draft.maxTokens.trim();
  if (tokens) {
    const parsed = Number(tokens);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 131072) {
      errors.maxTokens = '最大输出 Token 需为 1024～131072 的整数';
    }
  }
  return errors;
}
