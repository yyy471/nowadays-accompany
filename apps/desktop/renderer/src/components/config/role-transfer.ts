/**
 * 单角色迁移向导的纯逻辑：关系文案、能力标签、候选资源与导入门禁。
 * 不发请求、不碰 DOM，便于在 node:test 里覆盖。
 */

export type TransferRelation = 'new' | 'same' | 'package-ahead' | 'local-ahead' | 'diverged' | 'unknown';
export type TransferChoice = 'local' | 'package';
export type TransferBindingCapability = 'chat_model' | 'memory_model' | 'mcp' | 'skill' | 'voice' | 'image';
export type TransferBindingCategory = 'model' | 'mcp' | 'skill' | 'voice' | 'image';

export interface TransferBinding {
  key: string;
  capability: TransferBindingCapability;
  category: TransferBindingCategory;
  sourceResourceId: string;
  modelName: string | null;
  enabled: boolean;
}

export interface TransferPreview {
  roleId: string;
  displayName: string | null;
  localActivityState: 'active' | 'stopping' | 'stopped' | null;
  token: string;
  relation: TransferRelation;
  requiresChoice: boolean;
  packageDigest: string;
  localFingerprint: string | null;
  packageFingerprint: string;
  registered: boolean;
  bindings: TransferBinding[];
  unresolved: TransferBinding[];
}

export interface TransferApplyResult {
  roleId: string;
  relation: TransferRelation;
  outcome: 'published' | 'kept-local' | 'unchanged';
}

/** 本机可对应到某个服务项的资源；不选时由界面显式提供「稍后手动配置」。 */
export interface TransferCandidate {
  id: string;
  name: string;
}

export interface TransferRelationMeta {
  label: string;
  detail: string;
  tone: 'ok' | 'dirty' | 'error' | 'off';
}

export function transferRelationMeta(relation: TransferRelation): TransferRelationMeta {
  switch (relation) {
    case 'new':
      return { label: '新角色', detail: '本机还没有这个角色，导入后会新建角色并写入进度。', tone: 'ok' };
    case 'same':
      return { label: '与本机一致', detail: '迁移包和本机对话进度一致，可以直接导入。', tone: 'ok' };
    case 'package-ahead':
      return { label: '迁移包较新', detail: '迁移包里有更新的对话进度，导入后会补齐这些内容。', tone: 'dirty' };
    case 'local-ahead':
      return { label: '本机较新', detail: '本机对话进度比迁移包更新，确认后会保留本机进度。', tone: 'dirty' };
    case 'diverged':
      return { label: '对话进度与本机不同', detail: '本机和迁移包各自记录了不同的进度，导入前需要选择保留哪一份。', tone: 'error' };
    case 'unknown':
    default:
      return { label: '无法比较', detail: '缺少足够信息比较对话进度，请确认迁移包来源后再导入。', tone: 'off' };
  }
}

const CAPABILITY_LABELS: Record<TransferBindingCapability, string> = {
  chat_model: '对话模型',
  memory_model: '记忆模型',
  mcp: 'MCP 工具',
  skill: 'Skill 知识',
  voice: '语音服务',
  image: '生图服务'
};

export function transferCapabilityLabel(capability: TransferBinding['capability']): string {
  return CAPABILITY_LABELS[capability] ?? capability;
}

export function candidatesForBinding(
  binding: TransferBinding,
  catalogs: {
    resources: Array<{ resourceId: string; kind: string; name: string }>;
    voiceServices: Array<{ serviceId: string; name: string }>;
    imageServices: Array<{ serviceId: string; name: string }>;
  }
): TransferCandidate[] {
  switch (binding.category) {
    case 'voice':
      return catalogs.voiceServices.map(item => ({ id: item.serviceId, name: item.name }));
    case 'image':
      return catalogs.imageServices.map(item => ({ id: item.serviceId, name: item.name }));
    case 'model':
    case 'mcp':
    case 'skill':
      return catalogs.resources
        .filter(item => item.kind === binding.category)
        .map(item => ({ id: item.resourceId, name: item.name }));
    default:
      return [];
  }
}

/** 导入门禁：先要有检查结果，再要求角色已停止；需要选择对话进度时必须先选。 */
export function canApplyTransfer(
  preview: TransferPreview | null,
  choice: TransferChoice | null
): { allowed: boolean; reason: string } {
  if (!preview) return { allowed: false, reason: '请先检查迁移内容。' };
  if (preview.localActivityState && preview.localActivityState !== 'stopped') {
    return { allowed: false, reason: '请先停止角色活动后再导入。' };
  }
  if (preview.requiresChoice && !choice) {
    return { allowed: false, reason: '请选择要保留的对话进度。' };
  }
  return { allowed: true, reason: '' };
}
