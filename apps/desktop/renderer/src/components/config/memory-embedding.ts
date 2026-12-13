/** 可选记忆语义检索：设置快照、草稿转换与提交前校验（DL-51 方案 A）。 */

export type MemoryEmbeddingSettings = {
  enabled: boolean;
  resourceId: string | null;
  modelName: string | null;
  ready: boolean;
  lastCheck?: "verified" | "degraded";
};

export type MemoryEmbeddingDraft = {
  enabled: boolean;
  resourceId: string;
  modelName: string;
};

export type MemoryEmbeddingPayload = {
  enabled: boolean;
  resourceId: string | null;
  modelName: string | null;
};

export type EmbeddingValidation =
  | { ok: true; payload: MemoryEmbeddingPayload }
  | { ok: false; message: string };

/** DL-205：启用状态下按输入项拆分的原因，供 Field 就地提示与聚焦首错。 */
export type EmbeddingFieldErrors = {
  resourceId?: string;
  modelName?: string;
};

export type EmbeddingModelOption = {
  resourceId: string;
  name: string;
  protocol?: string;
};

/** 仅 OpenAI 兼容协议提供 `/embeddings`，其余协议不能用于语义召回。 */
export function isEmbeddingCompatibleProtocol(protocol: unknown): boolean {
  return protocol === 'openai-chat' || protocol === 'openai-responses';
}

/** 过滤出可安全用于 Embedding 的服务，避免 Anthropic / Google Vertex 误选。 */
export function filterEmbeddingCompatibleModels<T extends { protocol?: string }>(
  models: readonly T[],
): T[] {
  return models.filter(item => isEmbeddingCompatibleProtocol(item.protocol));
}

/** 后端快照 → 可编辑草稿；null 统一转为空串，便于受控输入。 */
export function toEmbeddingDraft(settings: MemoryEmbeddingSettings): MemoryEmbeddingDraft {
  return {
    enabled: settings.enabled,
    resourceId: settings.resourceId ?? '',
    modelName: settings.modelName ?? '',
  };
}

/**
 * 校验草稿并构造 PUT 载荷。
 * 关闭时始终放行，并保留已选服务与型号；开启时要求服务可用且型号非空。
 */
export function validateEmbeddingDraft(
  draft: MemoryEmbeddingDraft,
  enabledModelIds: readonly string[],
): EmbeddingValidation {
  if (!draft.enabled) {
    const resourceId = draft.resourceId.trim();
    const modelName = draft.modelName.trim();
    return {
      ok: true,
      payload: {
        enabled: false,
        resourceId: resourceId || null,
        modelName: modelName || null,
      },
    };
  }
  const errors = embeddingFieldErrors(draft, enabledModelIds);
  if (errors.resourceId) return { ok: false, message: errors.resourceId };
  if (errors.modelName) return { ok: false, message: errors.modelName };
  return {
    ok: true,
    payload: { enabled: true, resourceId: draft.resourceId.trim(), modelName: draft.modelName.trim() },
  };
}

/**
 * 按输入项拆分启用状态下的校验原因（DL-205）。
 * 服务可用性沿用与 `validateEmbeddingDraft` 相同的判定，修正某一项只解除该项。
 */
export function embeddingFieldErrors(
  draft: MemoryEmbeddingDraft,
  enabledModelIds: readonly string[],
): EmbeddingFieldErrors {
  if (!draft.enabled) return {};
  const resourceId = draft.resourceId.trim();
  const modelName = draft.modelName.trim();
  const errors: EmbeddingFieldErrors = {};
  if (!resourceId) errors.resourceId = '请选择用于语义召回的向量模型服务';
  else if (!enabledModelIds.includes(resourceId)) errors.resourceId = '所选模型服务已停用或不可用，请重新选择';
  if (!modelName) errors.modelName = '请填写 Embedding 型号，例如 text-embedding-3-small';
  return errors;
}

/** 状态点三态：关闭只用 FTS5；开启且就绪走混合召回；开启未就绪自动退回 FTS5。 */
export function embeddingStatusLabel(settings: MemoryEmbeddingSettings | null): {
  tone: 'ok' | 'dirty' | 'off';
  label: string;
} {
  if (!settings || !settings.enabled) {
    return { tone: 'off', label: '仅使用本地全文检索' };
  }
  if (settings.ready && settings.lastCheck === 'degraded') return { tone: 'dirty', label: '最近向量请求失败，检索可回退到本地全文' };
  if (settings.ready && settings.lastCheck === 'verified') return { tone: 'ok', label: '最近向量请求成功' };
  if (settings.ready) {
    return { tone: 'ok', label: '已启用混合语义召回' };
  }
  return { tone: 'dirty', label: '已启用（模型未就绪，自动退回本地全文检索）' };
}
