import { MAX_STAGE_EVENTS, type StageTransitionRule } from "./stage-card.js";

/** 作者可声明的事件数。事件、轮次和引文序号是三种不同的计量单位。 */
export function minimumStageEvents(rule: StageTransitionRule): number {
  return rule.minimumDistinctEvents ?? (rule.evidenceMode === "progressive" ? 2 : 1);
}

export function requiresRoomAccumulation(rule: StageTransitionRule): boolean {
  return rule.evidenceMode === "progressive" || minimumStageEvents(rule) > 1;
}

/** 每件事可由两方分别举证，另留前置与反证。未写次数的旧卡也能按正文举足 16 件事。 */
export function maxStageEvidenceSequences(rule: StageTransitionRule): number {
  return Math.max(16, (rule.minimumDistinctEvents ?? MAX_STAGE_EVENTS) * 2 + 4);
}

export function needsStageCounterCheck(rule: StageTransitionRule, backEdge: boolean): boolean {
  return backEdge || minimumStageEvents(rule) >= 3;
}
