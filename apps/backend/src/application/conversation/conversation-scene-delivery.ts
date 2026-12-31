import type Database from "better-sqlite3";
import { nearbySceneTime } from "./roleplay/time-scope.js";
import type { ClaimedMessage } from "../../domain/conversation.js";
import type { ExecutionRecord, MessageChannel } from "../../domain/conversation-records.js";
import { agreementText, claimsAgreement, playerBoundary, recoverAgreement } from "../../domain/scene-agreement.js";
import { describesOnlyRapport } from "../../domain/scene-ledger.js";
import type { DialogueMode, SceneLedgerPatch, WindowSceneState } from "../../domain/scene-ledger.js";
import type { SceneBackground } from "../../domain/scene-background.js";
import type { ConversationStore, CommitConversationInput } from "../../storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { SceneExtractionStore } from "../../storage/conversation/scene-extraction-store.js";
import { SceneFieldStore } from "../../storage/conversation/scene-field-store.js";
import { pendingSceneSignals, personId, settlesConflict } from "../../domain/scene-field-overlay.js";
import type { PreparedRoleplayTurn } from "./conversation-roleplay-turn.js";
import type { OutfitBrief } from "./roleplay/prompt-input.js";
import type { SceneOutputDraft } from "./roleplay/scene-output.js";
import { reconcileHeldItems } from "./roleplay/scene-extraction/handoff.js";
import { reconcileScenePlacement } from "./roleplay/scene-extraction/placement.js";
import { reconcileSceneTime } from "./roleplay/scene-extraction/time.js";
import { checkPlayerObservations } from "./roleplay/scene-extraction/player-observations.js";
import { sceneReplyKey, sceneSourceKey } from "./roleplay/scene-source.js";

interface SceneTurn {
  db: Database.Database;
  turn: PreparedRoleplayTurn;
  sceneOutput: SceneOutputDraft;
  execution: ExecutionRecord;
  windowId: string;
  dialogueMode: DialogueMode;
  store: Pick<ConversationStore, "getRoleContext" | "getExecution" | "listClaimedMessages" | "listMessageSegments">;
}

// 主模型生成期间，上一轮补写可能已完成。只能跨过逐版本可证明的同窗补写。
function sameSceneVersion(input: SceneTurn, version: number): boolean {
  const checkpoint = input.sceneOutput.plan.checkpoint;
  if (!checkpoint || checkpoint.version === version) return true;
  return checkpoint.mode === "deferred" && version > checkpoint.version &&
    new SceneExtractionStore(input.db, input.execution.roleId)
      .isOnlyAmendments(input.windowId, checkpoint.version, version);
}

export const locationPatch = (background: SceneBackground): SceneLedgerPatch => ({
  timeAndScene: {
    location: background.location,
    subLocation: background.subLocation,
    backgroundCategory: background.fallbackCategory ?? "neutral",
  },
});

/** 只在事务外执行。提取的证据来自已清理的本轮原话，重答与后续消息各自有独立执行编号。 */
export async function extractTurnScene(input: SceneTurn & {
  scene: WindowSceneState;
  reply: string;
  userLines: readonly string[];
  mayDispatch: boolean;
  signal: AbortSignal;
  checkRunning: () => void;
}): Promise<void> {
  const { sceneOutput, execution, store, windowId, dialogueMode } = input;
  const { resolvedPreset, sceneLedgerStore, initialRoleMeta } = input.turn;
  const { checkpoint } = sceneOutput.plan;
  if (!checkpoint || !resolvedPreset || !sceneLedgerStore) return;
  const sourceCurrent = () => sceneSourceKey(store.getExecution(execution.executionId),
    store.listClaimedMessages(execution.executionId)) === checkpoint.sourceKey;
  const latest = sceneLedgerStore.getWindowState(windowId, dialogueMode);
  sceneOutput.stale = !sameSceneVersion(input, latest.version) || checkpoint.stageEntryId !== latest.stageEntryId ||
    checkpoint.definitionRevision !== store.getRoleContext().definitionRevision ||
    checkpoint.presetVersion !== resolvedPreset.version || !sourceCurrent();
  if (sceneOutput.stale || !input.mayDispatch) {
    if (sceneOutput.external) sceneOutput.invalid = true;
    return;
  }
  await sceneOutput.extract({
    executionId: execution.executionId, roleName: initialRoleMeta.displayName, userLines: input.userLines,
    reply: input.reply, scene: input.scene, preset: resolvedPreset, signal: input.signal,
  });
  input.checkRunning();
  sceneOutput.stale = !sourceCurrent();
}

/** 必须在 commitConversation 已持有的原事务内执行。此处只有同步复查、合入与独立复核入队。 */
export function commitTurnScene(input: SceneTurn & {
  outputEpoch?: number;
  replyChannel: MessageChannel;
  completionOnly: boolean;
  initialOutfitBrief: OutfitBrief | null;
  inlineOutfitId: string | undefined;
  stateOutfitId: unknown;
  sceneBackgrounds: readonly { offset: number; background: SceneBackground }[];
  inheritedBackgroundCount: number;
  initialPlace: SceneLedgerPatch | undefined;
  resetScene: boolean;
  gap?: boolean;
  verifyGoals: boolean;
  checkProgress: boolean;
  pendingMessages: readonly ClaimedMessage[];
}): NonNullable<CommitConversationInput["onBeforeComplete"]> {
  const { db, store, execution, windowId, dialogueMode, replyChannel, completionOnly, sceneOutput,
    initialOutfitBrief, inlineOutfitId, stateOutfitId, sceneBackgrounds, inheritedBackgroundCount,
    initialPlace, resetScene, verifyGoals, checkProgress, pendingMessages } = input;
  const { sceneLedgerStore, resolvedPreset, replyStageSnapshot, replyStageId, sceneStateRecord,
    stageVerificationStore, cardRevision, frozenReplyStage, cardRuntime } = input.turn;
  const { checkpoint } = sceneOutput.plan;
  const stageReceipt = frozenReplyStage ? {
    replyStageEntryId: frozenReplyStage.stageEntryId,
    replyCardRevision: frozenReplyStage.cardRevision,
  } : {};
  return ({ replyMessage, now }) => {
    if (completionOnly) {
      return;
    }
    // 手机和后台回复保留实际用卡；它们不推进现场账本的锚点。
    if (replyChannel === "phone" || sceneLedgerStore === null || sceneStateRecord === null || resolvedPreset === null) {
      if (replyStageSnapshot !== undefined) {
        (sceneLedgerStore ?? new SceneLedgerStore(db, execution.roleId)).saveMessageSnapshot({
          messageId: replyMessage.messageId,
          windowId,
          sequence: replyMessage.sequence,
          snapshot: replyStageSnapshot.snapshot,
          replyStageId: replyStageSnapshot.stageId,
          ...stageReceipt,
          replyStageOnly: true,
          now,
        });
      }
      return;
    }
    const { captures: collectedCapturedBlocks } = sceneOutput;
    const trust = sceneOutput.trustDelta;
    const collectedScenePatches = sceneOutput.patches.map(candidate => {
      const patch = { ...candidate };
      // 末次更正损坏时，前一块的同组旧值不能倒过来证明本轮状态。宿主证据仍可独立补回。
      if (!sceneOutput.external) for (const key of trust.rejectedKeys) {
        if (!trust.acceptedKeys.includes(key)) delete patch[key as keyof SceneLedgerPatch];
      }
      if (patch.relationshipAndTone) patch.relationshipAndTone = { ...patch.relationshipAndTone };
      return patch;
    });
    let invalidScenePatch = sceneOutput.invalid || (!sceneOutput.external && trust.protocolState !== "ok");
    let baseVersion = sceneStateRecord?.version;
    let commitScene = sceneStateRecord.state;
    const current = sceneLedgerStore.getWindowState(windowId, dialogueMode);
    if (!checkpoint && (current.version !== baseVersion || current.stageEntryId !== sceneStateRecord.stageEntryId ||
        store.getRoleContext().definitionRevision !== input.turn.initialRoleMeta.definitionRevision)) {
      // 内联回复同样不能覆盖生成后发生的手改、重置或新阶段。
      sceneLedgerStore.saveMessageSnapshot({
        messageId: replyMessage.messageId, windowId, sequence: replyMessage.sequence,
        snapshot: current.state, replyStageId, ...stageReceipt, now,
      });
      return;
    }
    if (checkpoint) {
      const latest = current;
      if (sceneOutput.stale || sceneOutput.plan.extractor?.current?.() === false ||
          !sameSceneVersion(input, latest.version) || checkpoint.stageEntryId !== latest.stageEntryId ||
          checkpoint.definitionRevision !== store.getRoleContext().definitionRevision) {
        // 手改优先。跳过整次场景合入，连换场和瞬时动作清理也不能覆盖新快照。
        sceneLedgerStore.saveMessageSnapshot({
          messageId: replyMessage.messageId, windowId, sequence: replyMessage.sequence,
          snapshot: latest.state, replyStageId, ...stageReceipt, invalidScenePatch: true, now,
        });
        return;
      }
      baseVersion = latest.version;
      // 先前轮次可能刚补入了另一个持物，不能用生成前的旧物去清除它。
      commitScene = latest.state;
    }
    const hasStoredLedger = (sceneStateRecord?.version ?? 0) > 0;
    if (
      !resolvedPreset.hasAnyWritableSceneOutput &&
      replyStageId === null &&
      resolvedPreset.captureSpecs.length === 0 &&
      collectedScenePatches.length === 0 &&
      collectedCapturedBlocks.length === 0 &&
      !hasStoredLedger && inlineOutfitId === undefined && initialOutfitBrief?.current == null
    ) {
      return;
    }
    const enabledSectionKeys = new Set<string>();
    for (const key of resolvedPreset.enabledBuiltinGroups) {
      enabledSectionKeys.add(`builtin:${key}`);
    }
    if (replyStageId !== null) {
      enabledSectionKeys.add("builtin:progression");
    }
    for (const item of resolvedPreset.customSceneItems) {
      enabledSectionKeys.add(`custom:${item.customSchema.key}`);
    }
    for (const item of resolvedPreset.tagCaptureItems) {
      enabledSectionKeys.add(`capture:${item.id}`);
    }
    const lastSegment = sceneBackgrounds.length > inheritedBackgroundCount
      ? store.listMessageSegments(replyMessage.messageId).at(-1) : undefined;
    const lastArrival = lastSegment === undefined ? undefined : sceneBackgrounds
      .slice(inheritedBackgroundCount).reverse().find(point => point.offset <= lastSegment.startOffset)?.background;
    // 没有后续移动时才补写开场地点或上次中断处，避免把后来的站位与陈设记到旧地点。
    const publishedPlace = lastArrival && locationPatch(lastArrival);
    const source = {
      roleName: input.turn.initialRoleMeta.displayName, preset: resolvedPreset,
      scene: commitScene, userLines: pendingMessages.map(m => m.content), reply: replyMessage.content,
    };
    if (!sceneOutput.external) checkPlayerObservations(source, collectedScenePatches);
    const relationshipEvidence: { verified?: string } = {};
    if (resolvedPreset.enabledBuiltinGroups.has("relationship_and_tone")) {
      const evidence = { ...source, previous: commitScene.relationshipAndTone.relationshipDynamics };
      const legacy = collectedScenePatches.map(p => p.relationshipAndTone?.relationshipDynamics).filter(
        (line): line is string => line !== undefined);
      // 旧式关系文本只用于识别意图，正式条款只取原件。单方限制不依赖对方应允。
      const candidate = sceneOutput.agreement ?? (!sceneOutput.external && !trust.rejectedKeys.includes("agreement") &&
        legacy.some(claimsAgreement) ? recoverAgreement(evidence) : undefined);
      const agreed = candidate && agreementText(evidence, candidate);
      const verified = agreed ?? playerBoundary(evidence);
      if (verified !== undefined) relationshipEvidence.verified = verified;
      if (!agreed && (candidate || legacy.some(claimsAgreement))) {
        invalidScenePatch = true;
        trust.reasons.push("INVALID_AGREEMENT");
      }
      for (const patch of collectedScenePatches) {
        const relation = patch.relationshipAndTone;
        if (relation?.relationshipDynamics === undefined) continue;
        if (describesOnlyRapport(relation.relationshipDynamics) && relation.tone === undefined) {
          relation.tone = relation.relationshipDynamics;
        }
        delete relation.relationshipDynamics;
      }
      if (verified !== undefined) collectedScenePatches.push({ relationshipAndTone: { relationshipDynamics: verified } });
    }
    if (baseVersion === current.version && !resetScene) {
      // 两边分别核对本轮已发布原话。先退下本人的旧状态，再合入本轮的新神情，单方表态不改共同气氛。
      const upsertPresent = current.state.present.flatMap(person => {
        const { name, kind } = person;
        if (kind === "npc" || !personId(current.state, person)) return [];
        if (!input.gap && !settlesConflict(kind === "role" ? [source.reply] : source.userLines)) return [];
        return [{ name, kind, mood: "", ...(kind === "role" && { subtext: "" }) }];
      });
      if (upsertPresent.length || input.gap) collectedScenePatches.unshift({
        ...(upsertPresent.length && { upsertPresent }), ...(input.gap && { relationshipAndTone: { tone: "" } }),
      });
    }
    if (resolvedPreset.enabledBuiltinGroups.has("time_and_scene")) {
      const stated = nearbySceneTime(pendingMessages.map(m => ({ ...m, sender: "user" as const })));
      reconcileSceneTime(source, collectedScenePatches, stated, sceneOutput.external, resetScene);
    }
    const grounded = resetScene ? collectedScenePatches : reconcileHeldItems(source, collectedScenePatches);
    const placement = reconcileScenePlacement(source, publishedPlace ? [...grounded, publishedPlace] : grounded, publishedPlace);
    const hasPlace = lastArrival !== undefined || placement.patches.some(patch => patch.timeAndScene?.location !== undefined);
    // 隔日的现实来句没有交代去向。上次现场仍在原消息快照中，本轮只接收重新出现的地点和持物。
    const expired = resetScene && input.gap && dialogueMode === "chat" && commitScene.timeAndScene.clockMode === "realtime";
    const patches = [
      ...(expired ? [{
        timeAndScene: { location: "", subLocation: "", fixedAppearance: "" },
        upsertPresent: commitScene.present.filter(p => p.kind !== "npc" && p.holding)
          .map(({ name, kind }) => ({ name, kind, holding: "" })),
      }] : []),
      ...(initialPlace && !hasPlace ? [initialPlace] : []),
      ...placement.patches,
    ];
    const updated = sceneLedgerStore.commitTurnSceneState({
      outfitId: inlineOutfitId ?? (typeof stateOutfitId === "string" ? stateOutfitId : initialOutfitBrief?.current?.outfitId),
      previousOutfitId: initialOutfitBrief?.current?.outfitId,
      outfitChanged: inlineOutfitId !== undefined || typeof stateOutfitId === "string",
      windowId,
      dialogueMode,
      messageId: replyMessage.messageId,
      sequence: replyMessage.sequence,
      replyStageId,
      ...stageReceipt,
      ...(resetScene && baseVersion !== undefined ? { laterSceneFromVersion: baseVersion } : {}),
      ...((verifyGoals || sceneOutput.external) && resolvedPreset.enabledBuiltinGroups.has("goals") ? {
        goalEvidence: {
          // 提取时只使用本轮相对编号，落账前必须再用实际消息和最终正文核对一次。
          ...(sceneOutput.external ? { assisted: true } : {}),
          checkProgress: sceneOutput.external || checkProgress,
          lines: [
            ...pendingMessages.map(m => ({ source: "user" as const, sequence: m.sequence, text: m.content })),
            { source: "self" as const, sequence: replyMessage.sequence, text: replyMessage.content },
          ],
        },
      } : {}),
      patches,
      movements: placement.movements,
      relationshipEvidence, trust,
      signals: pendingSceneSignals(commitScene, resolvedPreset.enabledBuiltinGroups, source.reply, source.userLines, hasPlace),
      capturedBlocks: collectedCapturedBlocks,
      allowedBuiltinGroups: resolvedPreset.enabledBuiltinGroups,
      allowedCustomSchemas: resolvedPreset.allowedCustomSchemas,
      allowedCaptureIds: new Set(
        resolvedPreset.tagCaptureItems.map((item) => item.id),
      ),
      enabledSectionKeys,
      invalidScenePatch,
      now,
    });
    if ((checkpoint?.mode === "deferred" || checkpoint?.mode === "assisted_once") && sceneOutput.deferReady) {
      // 不存双份正文。与消息、前台可靠事实、复核候选同成同败，后台按出处重取。
      const anchor = {
        strategy: checkpoint.mode,
        windowId, dialogueMode, executionId: execution.executionId, messageId: replyMessage.messageId,
        sequence: replyMessage.sequence, sourceKey: checkpoint.sourceKey, replyKey: sceneReplyKey(replyMessage.content, input.outputEpoch),
        bindingKey: checkpoint.bindingKey, stageEntryId: updated.stageEntryId, version: updated.version,
        presetVersion: checkpoint.presetVersion, definitionRevision: checkpoint.definitionRevision,
        resetScene, protectPlace: lastArrival !== undefined || (!!initialPlace && !hasPlace), now,
      };
      if (new SceneExtractionStore(db, execution.roleId).enqueue(anchor)) {
        new SceneFieldStore(db, execution.roleId).register(anchor, pendingSceneSignals(updated.state,
          resolvedPreset.enabledBuiltinGroups, replyMessage.content, pendingMessages.map(m => m.content), anchor.protectPlace), now);
      }
    }
    if (stageVerificationStore !== null && cardRevision !== null && replyStageId !== null &&
      frozenReplyStage?.stageEntryId === updated.stageEntryId &&
      cardRuntime.transition.canReview(replyChannel, updated.state.progression?.stageLocked === true)
    ) {
      const proposal = sceneOutput.proposal;
      stageVerificationStore.enqueue({
        windowId,
        dialogueMode,
        anchorMessageId: replyMessage.messageId,
        executionId: execution.executionId,
        fromStageId: replyStageId,
        cardRevision,
        stageEntryId: updated.stageEntryId,
        proposal: proposal !== null && cardRuntime.transition.accepts(proposal.to) ? proposal : null,
        now,
      });
    }
    return {
      sceneStateUpdated: {
        windowId,
        version: updated.version,
        updatedKeys: updated.sectionMeta.updatedKeys,
      },
    };
  };
}
