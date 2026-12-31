import type Database from "better-sqlite3";
import type { AgentReplyStageContext } from "../../domain/conversation.js";
import type { ExecutionRecord, MessageChannel } from "../../domain/conversation-records.js";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { AppError } from "../../domain/errors.js";
import { resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { sceneTurnTime } from "../../domain/player-input.js";
import { createEmptyWindowSceneState, type DialogueMode } from "../../domain/scene-ledger.js";
import type { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { SceneFieldStore } from "../../storage/conversation/scene-field-store.js";
import { StageVerificationStore } from "../../storage/conversation/stage-verification-store.js";
import { MainStageCandidateStore } from "../../storage/conversation/main-stage-candidate-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import type { CardRuntimeFactory } from "./roleplay/card-runtime.js";

/** 自主活动和角色互聊只从主直接窗口借用已生效的阶段，不取得现场账本的写权。 */
function activeMainStage(db: Database.Database, roleId: string) {
  const main = db.prepare(
    `SELECT window_id, dialogue_mode FROM windows
      WHERE role_id = ? AND kind = 'main' AND source = 'nowadays'
      LIMIT 1`,
  ).get(roleId) as { window_id: string; dialogue_mode: DialogueMode } | undefined;
  if (!main) return null;
  return new SceneLedgerStore(db, roleId).getWindowState(main.window_id, main.dialogue_mode)
    .state.progression?.currentStageId ?? null;
}

/** 上一轮阶段复核等待结束后只读取一次。同一执行的工具续轮复用这份依据。 */
export function prepareRoleplayTurn(input: {
  db: Database.Database;
  store: Pick<ConversationStore, "getRoleContext">;
  execution: ExecutionRecord;
  windowId: string;
  directDialogue: boolean;
  dialogueMode: DialogueMode;
  replyChannel: MessageChannel;
  statedTime?: string | undefined;
  cards: CardRuntimeFactory;
  resumedStage: AgentReplyStageContext | undefined;
}) {
  const { db, store, execution, windowId, directDialogue, dialogueMode, replyChannel, cards, resumedStage } = input;
  const { roleId } = execution;
  const resolvedPreset = directDialogue
    ? resolveEffectiveRolePreset(new RoleDialoguePresetStore(db, roleId).getVersionConfig(execution.dialoguePresetVersion ?? null))
    : null;
  const initialRoleMeta = store.getRoleContext();
  const sceneLedgerStore = directDialogue ? new SceneLedgerStore(db, roleId) : null;
  const sceneStateRecord = sceneLedgerStore?.getWindowState(windowId, dialogueMode) ?? null;
  const autonomyStageId =
    !directDialogue && !isAdminSeat(initialRoleMeta.builtinKey) && initialRoleMeta.definitionPayload.stageCardSet
      ? activeMainStage(db, roleId) : null;
  const frozenSceneState = resumedStage ? resumedStage.sceneState : sceneStateRecord?.state ?? null;
  // 交接和召回共用同一个已冻结的剧情时刻。未定位的剧情也不能当成现实时间。
  const ledger = frozenSceneState?.timeAndScene;
  const previousTime = replyChannel !== "scene" ? undefined : ledger?.clockMode === "story"
    ? ledger.storyTime ?? "" : dialogueMode === "story" ? "" : undefined;
  const { at, historyTime: storyTime } = sceneTurnTime(previousTime, input.statedTime);
  // 演出与阶段回执保留原快照。只有提示、世界书及接话读取待核对字段的投影。
  const fields = new SceneFieldStore(db, roleId);
  const projection = frozenSceneState && sceneStateRecord && resolvedPreset
    ? fields.project(frozenSceneState, {
        windowId, stageEntryId: sceneStateRecord.stageEntryId, lastMessageId: sceneStateRecord.lastMessageId,
        definitionRevision: initialRoleMeta.definitionRevision, presetVersion: resolvedPreset.version,
      }) : null;
  const emotionAges = fields.emotionalAges(windowId, projection?.state);
  const cardRuntime = cards.create(initialRoleMeta,
    resumedStage?.stageId ?? frozenSceneState?.progression?.currentStageId ?? autonomyStageId,
    { roleId, definitionRevision: initialRoleMeta.definitionRevision });
  const replyStageId = cardRuntime.activeStageId;
  const cardRevision = replyStageId === null ? null : initialRoleMeta.definitionRevision;
  if (resumedStage && (resumedStage.cardRevision !== cardRevision || resumedStage.stageId !== replyStageId)) {
    throw new AppError(409, "STAGE_CARD_REVISION_CHANGED", "已中断回复所用的阶段卡版本已更换");
  }
  const hasMultiStageCard = cardRuntime.kind === "staged";
  const stageHistory = directDialogue && hasMultiStageCard
    ? new StageVerificationStore(db, roleId) : null;
  const stageVerificationStore = cardRuntime.transition.canReview(
    replyChannel, frozenSceneState?.progression?.stageLocked === true) ? stageHistory : null;
  const frozenReplyStage: AgentReplyStageContext | undefined = resumedStage ??
    (replyStageId !== null && cardRevision !== null ? {
      stageId: replyStageId,
      cardRevision,
      stageEntryId: sceneStateRecord?.stageEntryId ?? null,
      sceneState: frozenSceneState,
    } : undefined);
  const transitionAnchor = frozenSceneState?.progression?.lastTransitionMessageId;
  const roomHandoff = !transitionAnchor && stageHistory && sceneStateRecord && cardRevision !== null &&
      frozenSceneState?.progression?.currentStageId === replyStageId
    ? new MainStageCandidateStore(db, roleId).handoff(windowId, sceneStateRecord.stageEntryId, cardRevision,
        sceneStateRecord.stageEnteredAfterSequence, replyChannel, storyTime) : undefined;
  const stageJustChanged = cardRuntime.kind === "staged" && replyStageId !== null &&
    frozenSceneState?.progression?.currentStageId === replyStageId &&
    (!!roomHandoff || (!!transitionAnchor &&
      sceneLedgerStore?.awaitingStageReply(windowId, transitionAnchor, replyStageId, replyChannel) === true));
  // 普通卡也需要在首次发布时标记已知的剧情时刻。中断后只保留已发表原文的坐标，不推进账本。
  const replyStageSnapshot = replyStageId === null && !at ? undefined : {
    stageId: replyStageId,
    snapshot: frozenSceneState && at && at !== ledger?.storyTime
      ? { ...frozenSceneState, timeAndScene: { ...frozenSceneState.timeAndScene, storyTime: at } }
      : frozenSceneState ?? createEmptyWindowSceneState(dialogueMode),
  };
  return {
    resolvedPreset, initialRoleMeta, sceneLedgerStore, sceneStateRecord, frozenSceneState,
    emotionAges, promptScene: projection?.state ?? frozenSceneState, uncertainKeys: projection?.uncertainKeys ?? [],
    cardRuntime, replyStageId, cardRevision, stageHistory, stageVerificationStore,
    frozenReplyStage, transitionAnchor, stageJustChanged, replyStageSnapshot, roomHandoff, storyTime,
  };
}

export type PreparedRoleplayTurn = ReturnType<typeof prepareRoleplayTurn>;
