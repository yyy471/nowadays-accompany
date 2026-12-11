/**
 * 新装首启的起手三步（DL-201 · UX-02）。
 * 纯计算：把首页静默读取到的快照收敛成非阻塞引导的展示状态，便于单测。
 */
export interface OnboardingSnapshot {
  hasRole: boolean;
  roleId: string;
  hasModelService?: boolean;
  hasEnabledModelService: boolean;
  hasChatBinding: boolean;
  roleActive: boolean;
  /** 角色被手动停止且初始化正常；已绑模型时可在引导卡片一键恢复。 */
  roleStopped: boolean;
}

export type OnboardingStepId = 'model-service' | 'role-binding' | 'conversation';

export interface OnboardingStep {
  id: OnboardingStepId;
  index: 1 | 2 | 3;
  title: string;
  detail: string;
  done: boolean;
  current: boolean;
  actionLabel: string;
  disabled: boolean;
  /** 该步骤提供「恢复活动」而不是跳转配置。 */
  recovery: boolean;
}

export interface OnboardingState {
  visible: boolean;
  conversationLabel: '开始对话' | '进入对话';
  configurationHint: string;
  nextStep: string;
  completedCount: number;
  /** 卡片固定三步；进度分母与展示的步骤数一致。 */
  totalCount: number;
  steps: OnboardingStep[];
}

/** 配齐模型服务 + 当前角色绑定对话模型且启用后，引导自动收起。 */
export function deriveOnboardingState(snapshot: OnboardingSnapshot): OnboardingState {
  const step1Done = snapshot.hasEnabledModelService;
  const disabledService = snapshot.hasModelService && !step1Done;
  const bound = step1Done && snapshot.hasRole && snapshot.hasChatBinding;
  const step2Done = bound && snapshot.roleActive;
  const canRecover = bound && snapshot.roleStopped && !snapshot.roleActive;
  const completedCount = (step1Done ? 1 : 0) + (step2Done ? 1 : 0);
  return {
    visible: !step2Done,
    conversationLabel: step2Done ? '开始对话' : '进入对话',
    configurationHint: !step1Done ? (disabledService ? '模型服务未启用' : '尚未添加模型服务')
      : !bound ? '尚未绑定可用的对话模型' : '',
    nextStep: !step1Done ? (disabledService ? '启用服务' : '添加服务')
      : !snapshot.hasRole ? '创建角色' : !bound ? '绑定模型' : canRecover ? '恢复活动' : '查看配置',
    completedCount,
    totalCount: 3,
    steps: [
      {
        id: 'model-service',
        index: 1,
        title: disabledService ? '启用模型服务' : '添加模型服务',
        detail: step1Done ? '已启用模型服务' : disabledService ? '在设置中启用模型服务' : '在设置中填写服务连接信息',
        done: step1Done,
        current: !step1Done,
        actionLabel: step1Done ? '查看服务' : disabledService ? '去启用' : '去添加',
        disabled: false,
        recovery: false,
      },
      {
        id: 'role-binding',
        index: 2,
        title: !snapshot.hasRole ? '创建角色' : canRecover ? '恢复角色活动' : '为角色绑定对话模型并启用',
        detail: !snapshot.hasRole ? '先创建一位角色'
          : canRecover ? '对话模型已绑定，角色已停止'
          : step2Done ? '已绑定对话模型并启用'
          : bound ? '已绑定模型，请检查角色状态'
          : '选择这位角色使用的服务和型号',
        done: step2Done,
        current: step1Done && !step2Done,
        actionLabel: !snapshot.hasRole ? '去创建' : canRecover ? '恢复活动' : step2Done ? '去调整' : '去配置',
        disabled: false,
        recovery: canRecover,
      },
      {
        id: 'conversation',
        index: 3,
        title: '查看对话',
        detail: snapshot.hasRole ? '可先查看历史记录' : '创建角色后可进入对话',
        done: false,
        current: false,
        actionLabel: '去对话',
        disabled: !snapshot.hasRole,
        recovery: false,
      },
    ],
  };
}

export type OnboardingResource = { resourceId: string; kind: string; enabled: boolean };
export type OnboardingBinding = { capability?: string; resourceId?: string; modelName?: string | null; enabled?: boolean };

/** 只核对本地配置，另一项已启用的服务不能替代当前绑定所指的服务。 */
export function modelSetup(resources: OnboardingResource[], bindings: OnboardingBinding[]) {
  const models = resources.filter(resource => resource.kind === 'model');
  const enabled = new Set(models.filter(model => model.enabled).map(model => model.resourceId));
  return {
    hasModelService: models.length > 0,
    hasEnabledModelService: enabled.size > 0,
    hasChatBinding: hasUsableChatBinding(bindings.filter(binding => enabled.has(binding.resourceId ?? ''))),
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
