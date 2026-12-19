/** 首页只显示当前可采取的一步，不把进入对话计为配置进度。 */
export interface OnboardingSnapshot {
  hasRole: boolean;
  hasEnabledModelService: boolean;
  hasChatBinding: boolean;
  disabledServiceId?: string;
  roleActive: boolean;
  roleStopped: boolean;
  stopping?: boolean;
}

export function deriveOnboardingState(snapshot: OnboardingSnapshot) {
  if (!snapshot.hasRole) return { action: 'create', label: '创建角色' } as const;
  if (snapshot.disabledServiceId) return { action: 'enable', label: '查看停用的服务' } as const;
  if (!snapshot.hasEnabledModelService) return { action: 'configure', label: '设置对话模型' } as const;
  if (!snapshot.hasChatBinding) return { action: 'configure', label: '选择对话模型' } as const;
  if (snapshot.roleActive) return { action: 'chat', label: '开始对话' } as const;
  if (snapshot.roleStopped) return { action: 'resume', label: '恢复活动' } as const;
  if (snapshot.stopping) return { action: 'wait', label: '正在收尾' } as const;
  return { action: 'status', label: '查看角色状态' } as const;
}

export type OnboardingResource = { resourceId: string; kind: string; enabled: boolean };
export type OnboardingBinding = { capability?: string; resourceId?: string; modelName?: string | null; enabled?: boolean };

/** 只核对本地配置，另一项已启用的服务不能替代当前绑定所指的服务。 */
export function modelSetup(resources: OnboardingResource[], bindings: OnboardingBinding[]) {
  const models = resources.filter(resource => resource.kind === 'model');
  const enabled = new Set(models.filter(model => model.enabled).map(model => model.resourceId));
  const bound = bindings.find(binding => hasUsableChatBinding([binding]) && !enabled.has(binding.resourceId!));
  const disabled = models.find(model => model.resourceId === bound?.resourceId);
  const hasChatBinding = hasUsableChatBinding(bindings.filter(binding => enabled.has(binding.resourceId ?? '')));
  return {
    disabledServiceId: !hasChatBinding ? disabled?.resourceId ?? (!enabled.size ? models[0]?.resourceId : undefined) : undefined,
    hasEnabledModelService: enabled.size > 0,
    hasChatBinding,
  };
}

/**
 * 是否存在可用的对话模型绑定。
 * 后端的绑定记录既有 `chat_model`（角色绑定接口），也兼容更短的 `chat`。
 */
export function hasUsableChatBinding(items: OnboardingBinding[]): boolean {
  return items.some(item => (item.capability === 'chat' || item.capability === 'chat_model')
    && item.enabled !== false
    && Boolean(item.resourceId?.trim())
    && Boolean(item.modelName?.trim()));
}
