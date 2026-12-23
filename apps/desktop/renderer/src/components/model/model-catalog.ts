import type { ModelCapabilities } from '../../../../../backend/src/domain/model-capabilities';
export type Capabilities = Record<string, ModelCapabilities>;

export function compatibleModels(models: readonly string[], info: Capabilities, usage: 'text' | 'embedding') {
  return models.filter(model => {
    const caps = info[model];
    const isVector = caps?.embedding ?? /(?:^|[\/_-])(?:embed(?:ding)?s?|bge|e5)(?:[\/_:.-]|$)/i.test(model);
    return usage === 'embedding' ? isVector : caps?.text ?? !isVector;
  });
}

/** 本机保存的型号优先展示，服务实时目录或预置候选仍可补充，按原有能力规则过滤。 */
export function textCandidates(saved: readonly string[] = [], listed: readonly string[] = [], info: Capabilities = {}) {
  return [...new Set([...compatibleModels(saved, info, 'text'), ...listed])];
}

export function describeCapabilities(caps?: ModelCapabilities) {
  if (!caps) return '';
  const labels = [
    caps.contextWindowTokens && '上下文 ' + caps.contextWindowTokens.toLocaleString(),
    caps.maxInputTokens && '输入上限 ' + caps.maxInputTokens.toLocaleString(),
    caps.maxOutputTokens && '输出上限 ' + caps.maxOutputTokens.toLocaleString(),
    ...([['vision', '识图'], ['tools', '工具'], ['reasoning', '推理'], ['embedding', '向量']] as const)
      .flatMap(([key, label]) => caps[key] === undefined ? [] : [caps[key] ? label : '不支持' + label]),
    caps.levels?.join(' / '),
  ].filter(Boolean);
  return labels.length ? '厂商声明 · ' + labels.join(' · ') : '';
}

export function pricingDraft(raw: unknown) {
  const pricing = raw as Record<string, unknown> | undefined;
  return {
    model: String(pricing?.model ?? ''), currency: String(pricing?.currency ?? 'CNY'),
    input: String(pricing?.input ?? ''), output: String(pricing?.output ?? ''), cached: String(pricing?.cached ?? ''),
  };
}

export function pricingOf(draft: ReturnType<typeof pricingDraft>) {
  if (!draft.input && !draft.output && !draft.cached) return undefined;
  const values = [draft.input, draft.output, ...(draft.cached ? [draft.cached] : [])];
  if (!draft.model.trim() || values.some(v => !/^\d+(\.\d+)?$/.test(v) || Number(v) > 1e7)) {
    throw Error('请填写计价型号、输入和输出单价，价格应为 0 到 10000000 的数字。');
  }
  return { model: draft.model.trim(), currency: draft.currency, input: Number(draft.input), output: Number(draft.output),
    ...(draft.cached && { cached: Number(draft.cached) }) };
}
