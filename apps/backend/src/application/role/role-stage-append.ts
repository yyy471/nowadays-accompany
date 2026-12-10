import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import {
  MAX_STAGE_CARD_COUNT,
  parseNowadaysStageCardSet,
  type NowadaysStageCardSet,
} from "../../domain/stage-card.js";

export const appendRoleStagesSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  stageCardSet: z.unknown(),
  selectedStageIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_STAGE_CARD_COUNT),
});

export function appendRoleStages(
  existing: NowadaysStageCardSet,
  incoming: NowadaysStageCardSet,
  selectedStageIds: readonly string[],
) {
  const selected = new Set(selectedStageIds);
  const sourceStages = [...incoming.stages].sort((a, b) => a.order - b.order);
  for (const stageId of selected) {
    if (!sourceStages.some(stage => stage.stageId === stageId)) {
      throw new AppError(400, "ROLE_STAGE_SELECTION_INVALID", `所选阶段不存在：${stageId}`);
    }
  }

  const stages = [...existing.stages];
  const addedStageIds: string[] = [];
  const skippedStageIds: string[] = [];
  let lastOrder = Math.max(...stages.map(stage => stage.order));
  for (const stage of sourceStages) {
    if (!selected.has(stage.stageId)) continue;
    const previous = existing.stages.find(item => item.stageId === stage.stageId);
    if (previous) {
      // 顺序取决于目标角色，其余阶段正文和阶段开场白参与查重。
      const greetingContents = (card: NowadaysStageCardSet) => card.greetings
        .filter(greeting => greeting.stageId === stage.stageId).map(greeting => ({ title: greeting.title, content: greeting.content }));
      if (!isDeepStrictEqual(previous, { ...stage, order: previous.order })
        || !isDeepStrictEqual(greetingContents(existing), greetingContents(incoming))) {
        throw new AppError(409, "ROLE_STAGE_ID_CONFLICT", `阶段「${stage.title}」与已有阶段使用同一标识 ${stage.stageId}，内容不同`);
      }
      skippedStageIds.push(stage.stageId);
      continue;
    }
    lastOrder = Math.min(lastOrder + 1, MAX_STAGE_CARD_COUNT * 10);
    stages.push({ ...stage, order: lastOrder });
    addedStageIds.push(stage.stageId);
  }

  const stageIds = new Set(stages.map(stage => stage.stageId));
  for (const stage of stages) {
    for (const transition of stage.transitions) {
      if (!stageIds.has(transition.toStageId)) {
        throw new AppError(400, "ROLE_STAGE_TARGET_MISSING",
          `阶段「${stage.title}」的流转目标 ${transition.toStageId} 尚未添加，请同时勾选目标阶段`);
      }
    }
  }

  const greetings = [...existing.greetings];
  const greetingIds = new Set(greetings.map(greeting => greeting.id));
  for (const greeting of incoming.greetings) {
    if (!greeting.stageId || !addedStageIds.includes(greeting.stageId)) continue;
    if (greetingIds.has(greeting.id)) {
      throw new AppError(409, "ROLE_STAGE_GREETING_CONFLICT", `阶段开场白「${greeting.title}」的标识 ${greeting.id} 与已有开场白冲突`);
    }
    greetings.push(greeting);
    greetingIds.add(greeting.id);
  }

  const stageCardSet = parseNowadaysStageCardSet({ ...existing, stages, greetings });
  const incomingEdges = new Set(stages.flatMap(stage => stage.transitions.map(rule => rule.toStageId)));
  const stagesWithoutIncoming = addedStageIds.filter(stageId => !incomingEdges.has(stageId));
  return { stageCardSet, addedStageIds, skippedStageIds, stagesWithoutIncoming };
}
