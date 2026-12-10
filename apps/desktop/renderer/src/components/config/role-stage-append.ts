import type { NowadaysStageCardSet } from '../../types';

function compareContent(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}

export function stageImportChoices(existing: NowadaysStageCardSet, source: NowadaysStageCardSet) {
  return [...source.stages].sort((a, b) => a.order - b.order).map(stage => {
    const previous = existing.stages.find(item => item.stageId === stage.stageId);
    if (!previous) return { stage, status: 'new' as const };
    const greetingContents = (card: NowadaysStageCardSet) => card.greetings.filter(item => item.stageId === stage.stageId)
      .map(item => ({ title: item.title, content: item.content }));
    const same = compareContent(previous) === compareContent({ ...stage, order: previous.order })
      && compareContent(greetingContents(existing)) === compareContent(greetingContents(source));
    return { stage, status: same ? 'same' as const : 'conflict' as const };
  });
}

export function stageImportSelection(
  existing: NowadaysStageCardSet, source: NowadaysStageCardSet, selectedStageIds: readonly string[],
) {
  const selected = source.stages.filter(stage => selectedStageIds.includes(stage.stageId));
  const resultingStages = [...existing.stages, ...selected];
  const ids = new Set(resultingStages.map(stage => stage.stageId));
  const incoming = new Set(resultingStages.flatMap(stage => stage.transitions.map(rule => rule.toStageId)));
  const messages = selected.flatMap(stage => stage.transitions
    .filter(rule => !ids.has(rule.toStageId))
    .map(rule => `「${stage.title}」的流转目标 ${rule.toStageId} 尚未添加，请同时勾选目标阶段。`));
  const greetingIds = new Set(existing.greetings.map(item => item.id));
  for (const greeting of source.greetings) {
    if (!greeting.stageId || !selectedStageIds.includes(greeting.stageId)) continue;
    if (greetingIds.has(greeting.id)) messages.push(`开场白「${greeting.title}」的标识 ${greeting.id} 冲突。`);
    greetingIds.add(greeting.id);
  }
  if (resultingStages.length > 20) messages.push('追加后阶段数不能超过 20。');
  if (greetingIds.size > 40) messages.push('追加后开场白不能超过 40 条。');
  return { messages, withoutIncoming: selected.filter(stage => !incoming.has(stage.stageId)).map(stage => stage.title) };
}
