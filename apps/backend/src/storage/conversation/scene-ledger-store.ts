/**
 * DL-210 窗口级场景账本仓储。
 *
 * `window_scene_states` 保存每窗口最新合并后的账本与乐观锁版本；
 * `message_scene_snapshots` 按助手消息保存该轮提交后的快照与变化标记，
 * 供历史过场图重画以及 DL-204 末轮删改／重生成时回退。
 *
 * 注意：用户锁定区 `userLocked` 只属于当前窗口账本。快照回退时不允许用
 * 历史快照覆盖用户当前锁定的规则与主角外观。
 */

import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import { amendSceneFrames, type SceneAmendmentInput } from "./scene-ledger-amendment.js";
import { StageVerificationStore, type StageEntry, type StageEvidenceVersion, type StageVerificationCandidate } from "./stage-verification-store.js";
import {
  createEmptyWindowSceneState,
  extractChangedSectionKeys,
  mergeCapturedBlocksIntoState,
  mergeSceneLedgerPatch,
  normalizeWindowSceneState,
  prepareSceneForNextTurn,
  prepareScenePatchesForTurn,
  roleAttireSchema,
  sceneChangeFlagsSchema,
  windowSceneStateSchema,
  type DialogueMode,
  type SceneChangeFlags,
  type SceneLedgerPatch,
  type ScenePatchMergeOptions,
  type SceneUserLocked,
  type WindowSceneState,
} from "../../domain/scene-ledger.js";

export interface SceneLedgerSectionMeta {
  updatedKeys: string[];
  staleKeys: string[];
  lastUpdatedSeq: Record<string, number>;
}

export interface WindowSceneStateRecord extends StageEntry {
  version: number;
  state: WindowSceneState;
  lastMessageId: string | null;
  sectionMeta: SceneLedgerSectionMeta;
  updatedAt: string | null;
}

export interface MessageSceneSnapshotRecord {
  messageId: string;
  windowId: string;
  sequence: number;
  snapshot: WindowSceneState;
  /** 保存落笔时的角色阶段，供该条消息的重放与语音演出使用。 */
  replyStageId: string | null;
  changeFlags: SceneChangeFlags;
  createdAt: string;
}

interface WindowStateRow {
  version: number;
  state_json: string;
  last_message_id: string | null;
  section_meta_json: string | null;
  updated_at: string;
}

interface SnapshotRow {
  message_id: string;
  window_id: string;
  sequence: number;
  snapshot_json: string;
  change_flags_json: string;
  created_at: string;
}

const EMPTY_CHANGE_FLAGS: SceneChangeFlags = {
  locationChanged: false,
  charactersChanged: false,
  outfitChanged: false,
  lightingChanged: false,
  majorBeat: false,
  summary: "",
};

function emptySectionMeta(): SceneLedgerSectionMeta {
  return { updatedKeys: [], staleKeys: [], lastUpdatedSeq: {} };
}

function decodeSectionMeta(raw: string | null | undefined): SceneLedgerSectionMeta {
  if (!raw) return emptySectionMeta();
  try {
    const parsed = JSON.parse(raw) as Partial<SceneLedgerSectionMeta>;
    const updatedKeys = Array.isArray(parsed.updatedKeys)
      ? parsed.updatedKeys.filter((k): k is string => typeof k === "string")
      : [];
    const staleKeys = Array.isArray(parsed.staleKeys)
      ? parsed.staleKeys.filter((k): k is string => typeof k === "string")
      : [];
    const lastUpdatedSeq: Record<string, number> = {};
    if (
      parsed.lastUpdatedSeq &&
      typeof parsed.lastUpdatedSeq === "object" &&
      !Array.isArray(parsed.lastUpdatedSeq)
    ) {
      for (const [k, v] of Object.entries(parsed.lastUpdatedSeq)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          lastUpdatedSeq[k] = v;
        }
      }
    }
    return { updatedKeys, staleKeys, lastUpdatedSeq };
  } catch {
    return emptySectionMeta();
  }
}

function encodeSectionMeta(meta: SceneLedgerSectionMeta): string | null {
  if (
    meta.updatedKeys.length === 0 &&
    meta.staleKeys.length === 0 &&
    Object.keys(meta.lastUpdatedSeq).length === 0
  ) {
    return null;
  }
  return JSON.stringify(meta);
}

function nonEmptySectionKeys(state: WindowSceneState): Set<string> {
  const keys = new Set<string>();
  const s = state.timeAndScene;
  if (
    s.storyTime.trim() ||
    s.location.trim() ||
    s.subLocation.trim() ||
    s.fixedAppearance.trim() ||
    s.weather.trim() ||
    s.lightingAndEnv.trim()
  ) {
    keys.add("builtin:time_and_scene");
  }
  if (state.roleAttire || state.present.length > 0 || state.spatialRelations.trim() || state.contactPresence === "apart" || state.contactPresence === "face_to_face") {
    keys.add("builtin:present_and_spatial");
  }
  if (state.progression !== undefined) {
    keys.add("builtin:progression");
  }
  if (state.characterProfiles.length > 0) {
    keys.add("builtin:character_profiles");
  }
  if (state.goals.length > 0) {
    keys.add("builtin:goals");
  }
  if (
    state.relationshipAndTone.tone.trim() ||
    state.relationshipAndTone.relationshipDynamics.trim()
  ) {
    keys.add("builtin:relationship_and_tone");
  }
  if (
    state.userLocked.windowRules.length > 0 ||
    state.userLocked.protagonistAppearance.trim()
  ) {
    keys.add("builtin:user_locked");
  }
  if (state.notes.length > 0) {
    keys.add("builtin:notes");
  }
  for (const [key, val] of Object.entries(state.custom)) {
    if (
      (val.kind === "text" && val.value.trim()) ||
      (val.kind === "list" && val.items.some((i) => i.trim())) ||
      (val.kind === "kv" && Object.values(val.entries).some((v) => v.trim()))
    ) {
      keys.add(`custom:${key}`);
    }
  }
  for (const [id, text] of Object.entries(state.capturedBlocks)) {
    if (text.trim()) {
      keys.add(`capture:${id}`);
    }
  }
  return keys;
}

function decodeState(raw: string, dialogueMode: DialogueMode): WindowSceneState {
  try {
    return normalizeWindowSceneState(JSON.parse(raw) as unknown, dialogueMode);
  } catch {
    return createEmptyWindowSceneState(dialogueMode);
  }
}

function decodeChangeFlags(raw: string): SceneChangeFlags {
  try {
    const parsed = sceneChangeFlagsSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : { ...EMPTY_CHANGE_FLAGS };
  } catch {
    return { ...EMPTY_CHANGE_FLAGS };
  }
}

function cloneUserLocked(state: WindowSceneState): SceneUserLocked {
  return {
    windowRules: [...state.userLocked.windowRules],
    protagonistAppearance: state.userLocked.protagonistAppearance,
  };
}

export class SceneLedgerStore {
  private readonly stageVerification: StageVerificationStore;

  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {
    this.stageVerification = new StageVerificationStore(db, roleId);
  }

  /** 读取窗口最新账本；尚无记录时返回对应模式的空状态与版本 0。 */
  getWindowState(
    windowId: string,
    dialogueMode: DialogueMode,
  ): WindowSceneStateRecord {
    const row = this.db
      .prepare(
        `SELECT version, state_json, last_message_id, section_meta_json, updated_at
           FROM window_scene_states WHERE window_id = ?`,
      )
      .get(windowId) as WindowStateRow | undefined;
    if (row === undefined) {
      return {
        ...this.stageVerification.getStageEntry(windowId),
        version: 0,
        state: createEmptyWindowSceneState(dialogueMode),
        lastMessageId: null,
        sectionMeta: emptySectionMeta(),
        updatedAt: null,
      };
    }
    const state = decodeState(row.state_json, dialogueMode);
    return {
      ...this.stageVerification.getStageEntry(windowId, state.progression?.lastTransitionMessageId),
      version: row.version,
      state,
      lastMessageId: row.last_message_id,
      sectionMeta: decodeSectionMeta(row.section_meta_json),
      updatedAt: row.updated_at,
    };
  }

  /**
   * 在事务内校验乐观锁并整体保存账本（用户手工编辑保存或内部保存）。
   */
  saveWindowState(input: {
    windowId: string;
    state: WindowSceneState;
    lastMessageId?: string | null;
    expectedVersion?: number;
    sectionMeta?: SceneLedgerSectionMeta;
    now: string;
  }): WindowSceneStateRecord {
    const state = normalizeWindowSceneState(input.state);
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT version, state_json, last_message_id, section_meta_json
             FROM window_scene_states WHERE window_id = ?`,
        )
        .get(input.windowId) as
        | {
            version: number;
            state_json: string;
            last_message_id: string | null;
            section_meta_json: string | null;
          }
        | undefined;
      const actualVersion = row?.version ?? 0;
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== actualVersion
      ) {
        throw new AppError(
          409,
          "SCENE_STATE_VERSION_CONFLICT",
          "窗口场景账本版本已变化，请刷新后重试",
          {
            windowId: input.windowId,
            expectedVersion: input.expectedVersion,
            actualVersion,
          },
        );
      }
      const fallbackClock: DialogueMode =
        state.timeAndScene.clockMode === "story" ? "story" : "chat";
      const prevState = row ? decodeState(row.state_json, fallbackClock) : undefined;
      if (prevState?.progression !== undefined) {
        state.progression = { ...prevState.progression };
      } else {
        delete state.progression;
      }
      let nextMeta: SceneLedgerSectionMeta;
      if (input.sectionMeta !== undefined) {
        nextMeta = input.sectionMeta;
      } else {
        const resolvedPrevState = prevState ?? createEmptyWindowSceneState(fallbackClock);
        // 归属和序号只由提交事务核实。旧编辑器保存其他字段时保留出处，手改进度后解除旧引证。
        for (const goal of state.goals) {
          const previous = resolvedPrevState.goals.find(old => old.title === goal.title &&
            old.status === goal.status && old.progress === goal.progress);
          if (previous?.lastStep) goal.lastStep = previous.lastStep;
          else delete goal.lastStep;
        }
        // 旧编辑器只回传动作文本。编辑别的字段时，原动作的持续标记不能被意外丢弃。
        for (const entry of state.present) {
          if (entry.action && entry.actionOngoing === undefined && resolvedPrevState.present.some(
            old => old.kind === entry.kind && old.name === entry.name && old.action === entry.action && old.actionOngoing,
          )) entry.actionOngoing = true;
        }
        const prevMeta = decodeSectionMeta(row?.section_meta_json);
        const manualChanged = new Set(extractChangedSectionKeys(resolvedPrevState, state));
        nextMeta = {
          updatedKeys: prevMeta.updatedKeys.filter((k) => !manualChanged.has(k)),
          staleKeys: prevMeta.staleKeys.filter((k) => !manualChanged.has(k)),
          lastUpdatedSeq: { ...prevMeta.lastUpdatedSeq },
        };
      }
      const nextVersion = actualVersion + 1;
      const lastMessageId =
        input.lastMessageId === undefined
          ? (row?.last_message_id ?? null)
          : input.lastMessageId;
      this.upsertWindowState(input.windowId, nextVersion, state, lastMessageId, nextMeta, input.now);
      return {
        ...this.stageVerification.getStageEntry(input.windowId, state.progression?.lastTransitionMessageId),
        version: nextVersion,
        state,
        lastMessageId,
        sectionMeta: nextMeta,
        updatedAt: input.now,
      };
    })();
  }

  /**
   * 回合提交事务内原子合入 `[[nd:scene]]` 补丁与标签抓取区块，并保存窗口状态与消息快照。
   */
  commitTurnSceneState(input: {
    outfitId?: string | null | undefined;
    previousOutfitId?: string | null | undefined;
    outfitChanged?: boolean;
    windowId: string;
    dialogueMode: DialogueMode;
    messageId: string;
    sequence: number;
    replyStageId?: string | null;
    patches: readonly SceneLedgerPatch[];
    goalEvidence?: ScenePatchMergeOptions["goalEvidence"];
    laterSceneFromVersion?: number;
    capturedBlocks: readonly { itemId: string; content: string }[];
    allowedBuiltinGroups?: ScenePatchMergeOptions["allowedBuiltinGroups"];
    allowedCustomSchemas?: ScenePatchMergeOptions["allowedCustomSchemas"];
    allowedCaptureIds?: ReadonlySet<string>;
    enabledSectionKeys: ReadonlySet<string>;
    invalidScenePatch: boolean;
    now: string;
  }): WindowSceneStateRecord {
    return this.db.transaction(() => {
      const latest = this.getWindowState(input.windowId, input.dialogueMode);
      let nextState = latest.state;
      if (input.outfitId !== undefined) {
        if (input.outfitChanged || !latest.state.roleAttire) {
          nextState = {
            ...latest.state,
            roleAttire: {
              state: "intact",
              baseOutfitId: input.outfitId,
              effectiveClothing: "",
              occlusionNote: "",
              hairAndBodyDelta: latest.state.roleAttire?.hairAndBodyDelta ?? "",
            },
          };
        } else if (!latest.state.roleAttire.baseOutfitId) {
          nextState = {
            ...latest.state,
            roleAttire: {
              ...latest.state.roleAttire,
              baseOutfitId: input.outfitId,
            },
          };
        }
      }
      let changeFlags: SceneChangeFlags = { ...EMPTY_CHANGE_FLAGS };
      changeFlags.outfitChanged = input.outfitChanged === true;
      const mergeOptions: ScenePatchMergeOptions = {
        ...(input.goalEvidence ? { goalEvidence: input.goalEvidence } : {}),
        ...(input.allowedBuiltinGroups === undefined
          ? {}
          : { allowedBuiltinGroups: input.allowedBuiltinGroups }),
        ...(input.allowedCustomSchemas === undefined
          ? {}
          : { allowedCustomSchemas: input.allowedCustomSchemas }),
      };

      // 生成期间手工修订过的快照优先，不能用开始时的跳时判断清空新站位。
      nextState = prepareSceneForNextTurn(nextState, mergeOptions, input.laterSceneFromVersion === latest.version);
      for (const { patch, goalTurn } of prepareScenePatchesForTurn(nextState, input.patches)) {
        const merged = mergeSceneLedgerPatch(nextState, patch, { ...mergeOptions, goalTurn });
        nextState = merged.state;
        const flags = merged.changeFlags;
        changeFlags = {
          locationChanged: changeFlags.locationChanged || flags.locationChanged,
          charactersChanged:
            changeFlags.charactersChanged || flags.charactersChanged,
          outfitChanged: changeFlags.outfitChanged || flags.outfitChanged,
          lightingChanged: changeFlags.lightingChanged || flags.lightingChanged,
          majorBeat: changeFlags.majorBeat || flags.majorBeat,
          summary: flags.summary.length > 0 ? flags.summary : changeFlags.summary,
        };
      }

      if (input.capturedBlocks.length > 0) {
        nextState = mergeCapturedBlocksIntoState(
          nextState,
          input.capturedBlocks,
          input.allowedCaptureIds,
        );
      }

      const changedKeys = extractChangedSectionKeys(latest.state, nextState);
      const changedSet = new Set(changedKeys);
      const nonEmpty = nonEmptySectionKeys(nextState);
      const nextLastSeq: Record<string, number> = {
        ...latest.sectionMeta.lastUpdatedSeq,
      };
      for (const key of changedKeys) {
        nextLastSeq[key] = input.sequence;
      }
      const nextStale = new Set(
        latest.sectionMeta.staleKeys.filter(
          (key) => nonEmpty.has(key) && !changedSet.has(key),
        ),
      );
      for (const key of nonEmpty) {
        if (!input.enabledSectionKeys.has(key) && (nextLastSeq[key] ?? 0) < input.sequence) {
          nextStale.add(key);
        }
      }

      const nextMeta: SceneLedgerSectionMeta = {
        updatedKeys: changedKeys,
        staleKeys: [...nextStale],
        lastUpdatedSeq: nextLastSeq,
      };

      const saved = this.saveWindowState({
        windowId: input.windowId,
        state: nextState,
        lastMessageId: input.messageId,
        sectionMeta: nextMeta,
        now: input.now,
      });

      this.saveMessageSnapshot({
        messageId: input.messageId,
        windowId: input.windowId,
        sequence: input.sequence,
        snapshot: nextState,
        replyStageId: input.replyStageId ?? null,
        previousAttire: latest.state.roleAttire ?? (input.previousOutfitId === undefined
          ? undefined : roleAttireSchema.parse({ baseOutfitId: input.previousOutfitId })),
        changeFlags,
        invalidScenePatch: input.invalidScenePatch,
        now: input.now,
      });

      return saved;
    })();
  }

  /**
   * 清空窗口账本；可选择保留用户锁定区。版本同样递增，
   * 使并发的旧版本写入能够按乐观锁失败而不是覆盖重置结果。
   */
  resetWindowState(input: {
    windowId: string;
    dialogueMode: DialogueMode;
    preserveUserLocked: boolean;
    defaultStageId?: string | null | undefined;
    now: string;
  }): WindowSceneStateRecord {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT version, state_json FROM window_scene_states
            WHERE window_id = ?`,
        )
        .get(input.windowId) as
        | { version: number; state_json: string }
        | undefined;
      const actualVersion = row?.version ?? 0;
      const state = createEmptyWindowSceneState(input.dialogueMode);
      const prevDecoded = row !== undefined ? decodeState(row.state_json, input.dialogueMode) : null;
      if (input.preserveUserLocked && prevDecoded !== null) {
        state.userLocked = cloneUserLocked(prevDecoded);
      }
      const prevStageLocked = input.preserveUserLocked && prevDecoded?.progression?.stageLocked === true;
      const targetStageId = input.defaultStageId ?? prevDecoded?.progression?.currentStageId;
      if (targetStageId) {
        state.progression = {
          currentStageId: targetStageId,
          ...(prevStageLocked ? { stageLocked: true } : {}),
          lastTransitionMessageId: null,
        };
      }
      const nextVersion = actualVersion + 1;
      const resetMeta = emptySectionMeta();
      this.upsertWindowState(input.windowId, nextVersion, state, null, resetMeta, input.now);
      const stageEntry = this.stageVerification.enterStage(input.windowId,
        this.stageVerification.readEvidence(input.windowId).throughSequence);
      this.stageVerification.invalidateWindow(input.windowId, input.now);
      return {
        ...stageEntry,
        version: nextVersion,
        state,
        lastMessageId: null,
        sectionMeta: resetMeta,
        updatedAt: input.now,
      };
    })();
  }

  /**
   * 专用入口：手动切换/锁定阶段，或随开场白初始化/重置阶段。
   */
  setWindowStage(input: {
    windowId: string;
    dialogueMode: DialogueMode;
    currentStageId: string;
    stageLocked?: boolean | undefined;
    lastTransitionMessageId?: string | null | undefined;
    lastMessageId?: string | null | undefined;
    expectedVersion?: number | undefined;
    now: string;
  }): WindowSceneStateRecord {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT version, state_json, last_message_id, section_meta_json
             FROM window_scene_states WHERE window_id = ?`,
        )
        .get(input.windowId) as
        | {
            version: number;
            state_json: string;
            last_message_id: string | null;
            section_meta_json: string | null;
          }
        | undefined;
      const actualVersion = row?.version ?? 0;
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== actualVersion
      ) {
        throw new AppError(
          409,
          "SCENE_STATE_VERSION_CONFLICT",
          "窗口场景账本版本已变化，请刷新后重试",
          {
            windowId: input.windowId,
            expectedVersion: input.expectedVersion,
            actualVersion,
          },
        );
      }
      const state = row
        ? decodeState(row.state_json, input.dialogueMode)
        : createEmptyWindowSceneState(input.dialogueMode);
      const previousStage = state.progression;
      const nextLocked =
        input.stageLocked !== undefined
          ? input.stageLocked
          : state.progression?.stageLocked;
      const nextTransitionMsg =
        input.lastTransitionMessageId !== undefined
          ? input.lastTransitionMessageId
          : (state.progression?.lastTransitionMessageId ?? null);
      state.progression = {
        currentStageId: input.currentStageId,
        ...(nextLocked ? { stageLocked: true } : {}),
        lastTransitionMessageId: nextTransitionMsg,
      };
      const prevMeta = decodeSectionMeta(row?.section_meta_json);
      const nextMeta: SceneLedgerSectionMeta = {
        updatedKeys: [...new Set([...prevMeta.updatedKeys, "builtin:progression"])],
        staleKeys: prevMeta.staleKeys.filter((k) => k !== "builtin:progression"),
        lastUpdatedSeq: { ...prevMeta.lastUpdatedSeq },
      };
      const nextVersion = actualVersion + 1;
      const lastMessageId =
        input.lastMessageId === undefined
          ? (row?.last_message_id ?? null)
          : input.lastMessageId;
      this.upsertWindowState(input.windowId, nextVersion, state, lastMessageId, nextMeta, input.now);
      const stageEntry = previousStage?.currentStageId === input.currentStageId
        ? this.stageVerification.getStageEntry(input.windowId, previousStage.lastTransitionMessageId)
        : this.stageVerification.enterStage(input.windowId,
          this.stageVerification.readEvidence(input.windowId).throughSequence);
      this.stageVerification.invalidateWindow(input.windowId, input.now);
      return {
        ...stageEntry,
        version: nextVersion,
        state,
        lastMessageId,
        sectionMeta: nextMeta,
        updatedAt: input.now,
      };
    })();
  }

  /**
   * 1.B 复核通过后原子落库，重核卡、入阶段、锚点与当次证据；保留落笔阶段与着装快照。
   */
  applyStageProgression(input: {
    windowId: string;
    dialogueMode: DialogueMode;
    anchorMessageId: string;
    fromStageId: string;
    toStageId: string;
    candidate: StageVerificationCandidate;
    evidence: StageEvidenceVersion;
    ruleId: string;
    evidenceMessageIds: readonly string[];
    now: string;
  }): { applied: boolean; record?: WindowSceneStateRecord; reason?: string } {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT version, state_json, last_message_id, section_meta_json
             FROM window_scene_states WHERE window_id = ?`,
        )
        .get(input.windowId) as
        | {
            version: number;
            state_json: string;
            last_message_id: string | null;
            section_meta_json: string | null;
          }
        | undefined;
      if (row === undefined) {
        return { applied: false, reason: "WINDOW_STATE_MISSING" };
      }
      if (row.last_message_id !== input.anchorMessageId) {
        return { applied: false, reason: "WINDOW_ADVANCED" };
      }
      const activeAnchor = this.db.prepare(
        `SELECT 1 FROM message_scene_snapshots s JOIN messages m USING (message_id)
          WHERE s.message_id = ? AND s.window_id = ? AND s.role_id = ?
            AND m.execution_id = ? AND m.channel = 'scene'
            AND m.deleted_at IS NULL AND m.is_opening = 0 AND m.sender = 'assistant'
            AND m.status IN ('completed', 'interrupted')`,
      ).get(input.anchorMessageId, input.windowId, this.roleId, input.candidate.executionId);
      if (!activeAnchor) return { applied: false, reason: "ANCHOR_MISSING" };
      const state = decodeState(row.state_json, input.dialogueMode);
      if (state.progression?.stageLocked === true) {
        return { applied: false, reason: "STAGE_LOCKED" };
      }
      const actualFrom = state.progression?.currentStageId;
      if (actualFrom !== undefined && actualFrom !== input.fromStageId) {
        return { applied: false, reason: "STAGE_ALREADY_CHANGED" };
      }
      const currentCard = this.db.prepare("SELECT definition_revision FROM roles WHERE role_id = ?")
        .get(this.roleId) as { definition_revision: number } | undefined;
      if (currentCard?.definition_revision !== input.candidate.cardRevision) {
        return { applied: false, reason: "CARD_CHANGED" };
      }
      const stageEntry = this.stageVerification.getStageEntry(input.windowId, state.progression?.lastTransitionMessageId);
      if (stageEntry.stageEntryId !== input.candidate.stageEntryId) {
        return { applied: false, reason: "STAGE_ENTRY_CHANGED" };
      }
      const evidence = this.stageVerification.readEvidence(input.windowId);
      if (evidence.version !== input.evidence.version || evidence.throughSequence !== input.evidence.throughSequence ||
        evidence.latestUserSequence !== input.evidence.latestUserSequence) {
        return { applied: false, reason: "EVIDENCE_CHANGED" };
      }
      const candidate = this.stageVerification.get(input.anchorMessageId);
      if (candidate?.status !== "running" || candidate.evidenceVersion !== evidence.version ||
        candidate.cardRevision !== input.candidate.cardRevision || candidate.stageEntryId !== stageEntry.stageEntryId ||
        candidate.windowId !== input.windowId || candidate.executionId !== input.candidate.executionId ||
        candidate.fromStageId !== input.fromStageId || !candidate.ruleIds.includes(input.ruleId)) {
        return { applied: false, reason: "CANDIDATE_INACTIVE" };
      }
      const nextProgression = {
        currentStageId: input.toStageId,
        lastTransitionMessageId: input.anchorMessageId,
      };
      state.progression = nextProgression;
      const prevMeta = decodeSectionMeta(row.section_meta_json);
      const nextMeta: SceneLedgerSectionMeta = {
        updatedKeys: [...new Set([...prevMeta.updatedKeys, "builtin:progression"])],
        staleKeys: prevMeta.staleKeys.filter((k) => k !== "builtin:progression"),
        lastUpdatedSeq: { ...prevMeta.lastUpdatedSeq },
      };
      const nextVersion = row.version + 1;
      this.upsertWindowState(input.windowId, nextVersion, state, row.last_message_id, nextMeta, input.now);
      this.db
        .prepare(
          `UPDATE message_scene_snapshots
              SET snapshot_json = json_set(
                snapshot_json, '$.progression', json(?),
                '$.replyStageId', COALESCE(json_extract(snapshot_json, '$.replyStageId'), ?)
              )
            WHERE message_id = ? AND window_id = ? AND role_id = ?`,
        )
        .run(
          JSON.stringify(nextProgression),
          input.fromStageId,
          input.anchorMessageId,
          input.windowId,
          this.roleId,
        );
      const nextEntry = this.stageVerification.enterStage(input.windowId, evidence.throughSequence);
      this.stageVerification.markApplied(input.anchorMessageId, input.ruleId, input.evidenceMessageIds, input.now);
      this.stageVerification.invalidateWindow(input.windowId, input.now);
      return {
        applied: true,
        record: {
          ...nextEntry,
          version: nextVersion,
          state,
          lastMessageId: row.last_message_id,
          sectionMeta: nextMeta,
          updatedAt: input.now,
        },
      };
    })();
  }

  /** 调用方在同一事务内确认队首和消息修订。这里再次核对整段快照，全部通过后才写入。 */
  amendExtractedScene(input: SceneAmendmentInput): WindowSceneStateRecord | null {
    const { windowId, dialogueMode, expectedVersion, chain, stageEntryId, now } = input;
    if (!chain.length) return null;
    return this.db.transaction(() => {
      const latest = this.getWindowState(windowId, dialogueMode);
      if (latest.version !== expectedVersion || latest.stageEntryId !== stageEntryId ||
          latest.lastMessageId !== chain.at(-1)!.messageId) return null;
      const rows = this.db.prepare(
        `SELECT s.message_id, s.window_id, s.sequence, s.snapshot_json, s.change_flags_json, s.created_at, m.status
           FROM message_scene_snapshots s JOIN messages m ON m.message_id = s.message_id
          WHERE s.role_id = ? AND s.window_id = ? AND s.sequence >= ?
            AND m.window_id = s.window_id AND m.sequence = s.sequence AND m.deleted_at IS NULL
            AND m.sender = 'assistant' AND m.channel = 'scene' AND m.status IN ('completed','interrupted')
          ORDER BY s.sequence LIMIT ?`,
      ).all(this.roleId, windowId, chain[0]!.sequence, chain.length + 1) as (SnapshotRow & { status: string })[];
      if (rows.length !== chain.length) return null;
      const originals = [];
      for (const [i, row] of rows.entries()) {
        if (row.status !== "completed" || row.message_id !== chain[i]!.messageId ||
            row.sequence !== chain[i]!.sequence || (i > 0 && row.sequence <= rows[i - 1]!.sequence)) return null;
        // 不能把破损快照按空状态处理，否则会把前台已经交付的事实整个清空。
        try {
          const data: Record<string, unknown> = JSON.parse(row.snapshot_json);
          const flags: Record<string, unknown> = JSON.parse(row.change_flags_json);
          const snapshot = windowSceneStateSchema.safeParse(data);
          const changeFlags = sceneChangeFlagsSchema.safeParse(flags);
          if (!snapshot.success || !changeFlags.success || !data.timeAndScene || data.replyStageOnly) return null;
          originals.push({ data, flags, snapshot: snapshot.data, changeFlags: changeFlags.data });
        } catch {
          return null;
        }
      }
      if (extractChangedSectionKeys(originals.at(-1)!.snapshot, latest.state).length) return null;
      const { frames, lastChanged, invalid } = amendSceneFrames(input, originals);
      const update = this.db.prepare(
        `UPDATE message_scene_snapshots SET snapshot_json = ?, change_flags_json = ?
          WHERE message_id = ? AND role_id = ? AND window_id = ? AND sequence = ?`,
      );
      for (const [i, frame] of frames.entries()) {
        const original = originals[i]!;
        if (frame === original && (i !== 0 || (original.flags.invalidScenePatch === true) === invalid)) continue;
        // 保留 previousAttire、replyStageId、创建时刻及其他回放数据，不替换消息或重建快照行。
        const flags: Record<string, unknown> = { ...original.flags, ...frame.changeFlags };
        if (i === 0) {
          if (invalid) flags.invalidScenePatch = true;
          else delete flags.invalidScenePatch;
        }
        const saved = frame === original ? rows[i]!.snapshot_json : JSON.stringify({ ...original.data, ...frame.snapshot });
        update.run(saved, JSON.stringify(flags), chain[i]!.messageId, this.roleId, windowId, chain[i]!.sequence);
      }
      if (!lastChanged.size) return latest;
      const state = frames.at(-1)!.snapshot;
      const lastUpdatedSeq = { ...latest.sectionMeta.lastUpdatedSeq };
      const updatedKeys = new Set(latest.sectionMeta.updatedKeys);
      for (const [key, sequence] of lastChanged) {
        lastUpdatedSeq[key] = sequence;
        // “本轮更新”只标窗口锚点这一轮；早先消息的补写不会变成末轮的新动作。
        if (sequence === chain.at(-1)!.sequence) updatedKeys.add(key);
        else updatedKeys.delete(key);
      }
      return this.saveWindowState({
        windowId, state, expectedVersion, now,
        sectionMeta: {
          updatedKeys: [...updatedKeys],
          staleKeys: latest.sectionMeta.staleKeys.filter(key => !lastChanged.has(key)),
          lastUpdatedSeq,
        },
      });
    })();
  }

  /** 保存助手消息提交后的场景快照；同一消息重放按主键覆盖。 */
  saveMessageSnapshot(input: {
    messageId: string;
    windowId: string;
    sequence: number;
    snapshot: WindowSceneState;
    replyStageId?: string | null | undefined;
    replyStageOnly?: boolean;
    previousAttire?: WindowSceneState["roleAttire"];
    changeFlags?: SceneChangeFlags;
    invalidScenePatch?: boolean;
    now: string;
  }): void {
    const snapshot = normalizeWindowSceneState(input.snapshot);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO message_scene_snapshots
           (message_id, role_id, window_id, sequence, snapshot_json,
            change_flags_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        this.roleId,
        input.windowId,
        input.sequence,
        JSON.stringify({ ...snapshot, previousAttire: input.previousAttire, replyStageId: input.replyStageId,
          ...(input.replyStageOnly === true ? { replyStageOnly: true } : {}) }),
        JSON.stringify({
          ...(input.changeFlags ?? EMPTY_CHANGE_FLAGS),
          ...(input.invalidScenePatch ? { invalidScenePatch: true } : {}),
        }),
        input.now,
      );
  }

  /** 与快照同进退，旧快照没有校验失败标记。 */
  hasInvalidPatch(windowId: string, messageId: string | null): boolean {
    if (messageId === null) return false;
    const row = this.db.prepare(
      `SELECT json_extract(change_flags_json, '$.invalidScenePatch') AS invalid
         FROM message_scene_snapshots
        WHERE message_id = ? AND window_id = ? AND role_id = ?`,
    ).get(messageId, windowId, this.roleId) as { invalid: number | null } | undefined;
    return row?.invalid === 1;
  }

  /** 复核期间可能插入旧阶段短信或主动分享。只用转变之后、确实采用新卡的正式发言消耗首次承接。 */
  awaitingStageReply(windowId: string, anchorMessageId: string, currentStageId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 FROM messages a
        WHERE a.window_id = ? AND a.message_id = ? AND a.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM messages m JOIN message_scene_snapshots s ON s.message_id = m.message_id
             WHERE m.window_id = a.window_id AND m.sequence > a.sequence
               AND m.deleted_at IS NULL AND m.sender = 'assistant' AND m.status = 'completed'
               AND s.role_id = ? AND json_extract(s.snapshot_json, '$.replyStageId') = ?
          )`,
    ).get(windowId, anchorMessageId, this.roleId, currentStageId);
    return row !== undefined;
  }

  /** 读取某条消息的场景快照；不存在时返回空。 */
  getMessageSnapshot(messageId: string): MessageSceneSnapshotRecord | null {
    const row = this.db
      .prepare(
        `SELECT message_id, window_id, sequence, snapshot_json,
                CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.replyStageId') END AS reply_stage_id,
                change_flags_json, created_at
           FROM message_scene_snapshots WHERE message_id = ?`,
      )
      .get(messageId) as (SnapshotRow & { reply_stage_id: unknown }) | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      messageId: row.message_id,
      windowId: row.window_id,
      sequence: row.sequence,
      snapshot: decodeState(row.snapshot_json, "chat"),
      replyStageId: typeof row.reply_stage_id === "string" ? row.reply_stage_id : null,
      changeFlags: decodeChangeFlags(row.change_flags_json),
      createdAt: row.created_at,
    };
  }

  /**
   * 回退到该窗口最新一条未删除、已完成或已中断的助手消息快照。
   *
   * 必须以当前窗口账本的 `userLocked` 覆盖快照中的锁定区；末轮消息被软删除后
   * 自然退到上一条有效快照，若没有任何有效历史快照则回到空状态。
   */
  rollbackToLatestActiveMessage(
    windowId: string,
    dialogueMode: DialogueMode,
    now: string,
    defaultStageId?: string | null,
  ): WindowSceneStateRecord {
    return this.db.transaction(() => {
      const current = this.db
        .prepare(
          `SELECT version, state_json, last_message_id FROM window_scene_states
            WHERE window_id = ?`,
        )
        .get(windowId) as
        | { version: number; state_json: string; last_message_id: string | null }
        | undefined;
      const actualVersion = current?.version ?? 0;
      const prevDecoded = current === undefined ? null : decodeState(current.state_json, dialogueMode);
      const userLocked =
        prevDecoded === null
          ? createEmptyWindowSceneState(dialogueMode).userLocked
          : cloneUserLocked(prevDecoded);
      const currentStageLocked = prevDecoded?.progression?.stageLocked === true;

      const row = this.db
        .prepare(
          `SELECT s.message_id AS message_id, s.snapshot_json AS snapshot_json
             FROM messages m
             JOIN message_scene_snapshots s ON s.message_id = m.message_id
            WHERE m.window_id = ?
              AND m.sender = 'assistant'
              AND m.channel = 'scene'
              AND m.deleted_at IS NULL
              AND m.status IN ('completed', 'interrupted')
              AND s.role_id = ?
              AND json_extract(s.snapshot_json, '$.replyStageOnly') IS NOT 1
            ORDER BY m.sequence DESC, m.rowid DESC
            LIMIT 1`,
        )
        .get(windowId, this.roleId) as
        | { message_id: string; snapshot_json: string }
        | undefined;

      const state =
        row === undefined
          ? createEmptyWindowSceneState(dialogueMode)
          : decodeState(row.snapshot_json, dialogueMode);
      if (!state.roleAttire && current?.last_message_id) {
        const removed = this.db.prepare(
          `SELECT json_extract(snapshot_json, '$.previousAttire') AS previous_attire
             FROM message_scene_snapshots WHERE message_id = ? AND role_id = ? AND json_valid(snapshot_json)`,
        ).get(current.last_message_id, this.roleId) as { previous_attire: string | null } | undefined;
        const previous = removed?.previous_attire
          ? roleAttireSchema.safeParse(JSON.parse(removed.previous_attire)) : null;
        if (previous?.success) state.roleAttire = previous.data;
      }
      // 用户锁定区始终以当前窗口为准，历史快照不得改写。
      state.userLocked = userLocked;
      if (state.progression) {
        if (currentStageLocked) {
          state.progression = { ...state.progression, stageLocked: true };
        }
      } else if (defaultStageId) {
        state.progression = {
          currentStageId: defaultStageId,
          ...(currentStageLocked ? { stageLocked: true } : {}),
          lastTransitionMessageId: null,
        };
      }

      // 回退后的锚点必须指向实际回退到的那条助手消息；无有效快照时才清空。
      const lastMessageId = row?.message_id ?? null;
      const nextVersion = actualVersion + 1;
      const rollbackMeta = emptySectionMeta();
      this.upsertWindowState(windowId, nextVersion, state, lastMessageId, rollbackMeta, now);
      const previousStageId = prevDecoded?.progression?.currentStageId ?? defaultStageId;
      const stageEntry = previousStageId === state.progression?.currentStageId
        ? this.stageVerification.getStageEntry(windowId, state.progression?.lastTransitionMessageId)
        : this.stageVerification.enterStage(windowId, this.stageVerification.readEvidence(windowId).throughSequence);
      this.stageVerification.invalidateWindow(windowId, now);
      return {
        ...stageEntry,
        version: nextVersion,
        state,
        lastMessageId,
        sectionMeta: rollbackMeta,
        updatedAt: now,
      };
    })();
  }

  private upsertWindowState(
    windowId: string,
    version: number,
    state: WindowSceneState,
    lastMessageId: string | null,
    sectionMeta: SceneLedgerSectionMeta,
    now: string,
  ): void {
    const encodedMeta = encodeSectionMeta(sectionMeta);
    this.db
      .prepare(
        `INSERT INTO window_scene_states
           (window_id, role_id, version, state_json, last_message_id, section_meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(window_id) DO UPDATE SET
           role_id = excluded.role_id,
           version = excluded.version,
           state_json = excluded.state_json,
           last_message_id = excluded.last_message_id,
           section_meta_json = excluded.section_meta_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        windowId,
        this.roleId,
        version,
        JSON.stringify(state),
        lastMessageId,
        encodedMeta,
        now,
      );
  }
}
