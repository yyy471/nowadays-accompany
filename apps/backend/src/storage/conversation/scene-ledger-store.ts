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
import { elapsedSceneDate } from "../../domain/player-input.js";
import { changedSceneFields, confirmedSceneKeys, projectSceneForPrompt, sceneTrustKeys, type SceneFieldCommitResult, type SceneFieldSignal, type SceneTrustDelta } from "../../domain/scene-field-overlay.js";
import { SceneFieldStore } from "./scene-field-store.js";
import { amendSceneFrames, carrySceneChanges, type SceneAmendmentInput } from "./scene-ledger-amendment.js";
import { finishFieldCommit, selectFieldCommit } from "./scene-field-commit.js";
import type { SceneExtractionJob } from "./scene-extraction-store.js";
import { StageVerificationStore, type StageActivationInput, type StageEntry } from "./stage-verification-store.js";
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
  type SceneMovements,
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
  private readonly fields: SceneFieldStore;

  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {
    this.stageVerification = new StageVerificationStore(db, roleId);
    this.fields = new SceneFieldStore(db, roleId);
  }

  /** 只读现场不会写回复快照。读历史与封存本轮玩家原话时仍需用同一条时间线。 */
  readonlyStoryTime(windowId: string, dialogueMode: DialogueMode): string | undefined {
    const clock = this.getWindowState(windowId, dialogueMode).state.timeAndScene;
    if (clock.clockMode === "story") return clock.storyTime ?? "";
    return dialogueMode === "story" ? "" : undefined;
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
    userEdit?: boolean;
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
      // 正文和补写由各自的提交点携带真实来源。面板整份回传也只推进实际变化的字段。
      if (input.userEdit || !input.sectionMeta) {
        const sequence = lastMessageId ? this.db.prepare("SELECT sequence FROM messages WHERE window_id=? AND message_id=?")
          .pluck().get(input.windowId, lastMessageId) as number | undefined : undefined;
        this.fields.record({ windowId: input.windowId, version: nextVersion, now: input.now,
          messageId: null, sequence: sequence ?? 0 },
          changedSceneFields(prevState ?? createEmptyWindowSceneState(fallbackClock), state), input.userEdit === true);
      }
      // 人工更正与作废旧候选一起提交。提取补写和普通回复不能中止同批尚待核对的事实。
      if (input.userEdit) this.stageVerification.invalidateWindow(input.windowId, input.now);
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
    replyStageEntryId?: string | null | undefined;
    replyCardRevision?: number | null | undefined;
    patches: readonly SceneLedgerPatch[];
    movements?: SceneMovements;
    goalEvidence?: ScenePatchMergeOptions["goalEvidence"];
    relationshipEvidence?: ScenePatchMergeOptions["relationshipEvidence"];
    trust?: SceneTrustDelta;
    signals?: readonly SceneFieldSignal[];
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
        decayEmotion: true,
        relationshipEvidence: input.relationshipEvidence ?? {},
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
      for (const { patch, goalTurn, movedActors } of prepareScenePatchesForTurn(nextState, input.patches, input.movements)) {
        const merged = mergeSceneLedgerPatch(nextState, patch, { ...mergeOptions, goalTurn, movedActors });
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
      const accepted = input.patches.flatMap(p => confirmedSceneKeys(saved.state, p, input.allowedBuiltinGroups));
      const uncertain = input.trust && input.allowedBuiltinGroups
        ? sceneTrustKeys(latest.state, input.allowedBuiltinGroups, input.trust, input.signals ?? []) : new Set<string>();
      for (const key of this.fields.legacyUnverified(input.windowId, latest.lastMessageId, latest.state)) uncertain.add(key);
      this.fields.advance({ ...input, version: saved.version }, latest.state, saved.state,
        input.laterSceneFromVersion === latest.version, input.patches.some(p => p.timeAndScene?.location !== undefined),
        input.outfitChanged === true, accepted, uncertain);
      changeFlags.fieldTrustV1 = this.fields.snapshotTrust(input.windowId, input.sequence);

      this.saveMessageSnapshot({
        messageId: input.messageId,
        windowId: input.windowId,
        sequence: input.sequence,
        snapshot: nextState,
        // 只记换幕前的实际时钟。手工回拨后可能已有更晚的消息，不能拿最后一条消息的时间代替。
        ...(input.laterSceneFromVersion === latest.version && latest.state.timeAndScene.clockMode === "story" &&
          nextState.timeAndScene.clockMode === "story" && elapsedSceneDate(nextState.timeAndScene.storyTime) &&
          { elapsedFrom: { time: latest.state.timeAndScene.storyTime, version: saved.version } }),
        replyStageId: input.replyStageId ?? null,
        replyStageEntryId: input.replyStageEntryId,
        replyCardRevision: input.replyCardRevision,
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
      this.fields.invalidate(input.now, input.windowId);
      this.fields.record({ windowId: input.windowId, version: nextVersion, sequence: 0, messageId: null, now: input.now },
        [...changedSceneFields(prevDecoded ?? createEmptyWindowSceneState(input.dialogueMode), state),
          ...this.fields.unverified(input.windowId)], true);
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
      const nextLocked =
        input.stageLocked !== undefined
          ? input.stageLocked
          : state.progression?.stageLocked;
      state.progression = {
        currentStageId: input.currentStageId,
        ...(nextLocked ? { stageLocked: true } : {}),
        lastTransitionMessageId: input.lastTransitionMessageId ?? null,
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
      // 手动指定同名阶段或改变锁定也要隔离先前的复核和承接记录。
      this.fields.invalidate(input.now, input.windowId);
      const stageEntry = this.stageVerification.enterStage(input.windowId,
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
  applyStageProgression(input: StageActivationInput): { applied: boolean; record?: WindowSceneStateRecord; reason?: string } {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT version, state_json, last_message_id, section_meta_json
             FROM window_scene_states WHERE window_id = ? AND role_id = ?`,
        )
        .get(input.windowId, this.roleId) as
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
      if (row.version !== input.expectedVersion) return { applied: false, reason: "WINDOW_VERSION_CHANGED" };
      const parsed = windowSceneStateSchema.safeParse(JSON.parse(row.state_json));
      if (!parsed.success) return { applied: false, reason: "WINDOW_STATE_INVALID" };
      const state = parsed.data;
      if (state.progression?.stageLocked === true) {
        return { applied: false, reason: "STAGE_LOCKED" };
      }
      const anchor = this.stageVerification.checkActivation(input, state.progression);
      if ("reason" in anchor) return { applied: false, reason: anchor.reason };
      const previousProgression = {
        currentStageId: input.fromStageId,
        lastTransitionMessageId: state.progression?.lastTransitionMessageId ?? null,
        afterSequence: anchor.previousFloor,
      };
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
      // 锚后到达的来信还未在本次现场得到回复，留给下轮独立取证。
      const nextEntry = this.stageVerification.enterStage(input.windowId, anchor.sequence);
      this.fields.invalidate(input.now, input.windowId);
      const stamped = this.db
        .prepare(
          `UPDATE message_scene_snapshots
              SET snapshot_json = json_set(
                snapshot_json, '$.progression', json(?),
                '$.activationEntryId', ?, '$.activationSourceHash', ?, '$.previousProgression', json(?)
              )
            WHERE message_id = ? AND window_id = ? AND role_id = ?`,
        )
        .run(
          JSON.stringify(nextProgression),
          nextEntry.stageEntryId,
          anchor.sourceHash,
          JSON.stringify(previousProgression),
          input.anchorMessageId,
          input.windowId,
          this.roleId,
        );
      if (!stamped.changes) throw new Error("STAGE_ACTIVATION_ANCHOR_LOST");
      this.stageVerification.markApplied(input);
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

  /** 旧调用没有逐字段基线，仍要求末轮快照和窗口完全相同。 */
  amendExtractedScene(input: SceneAmendmentInput): WindowSceneStateRecord | null {
    return this.writeAmendment(input, null)?.record ?? null;
  }

  /** 应用层已在同一事务复核原文、代际和授权。字段筛选在读完全部合法快照之后执行。 */
  commitExtractedFields(input: SceneAmendmentInput, job: SceneExtractionJob): SceneFieldCommitResult {
    const result = this.writeAmendment(input, job);
    return result?.fields ?? { applied: [], skipped: [], conflicts: [], stale: true,
      resultingVersion: this.getWindowState(input.windowId, input.dialogueMode).version };
  }

  private writeAmendment(input: SceneAmendmentInput, job: SceneExtractionJob | null) {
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
      const originals: {
        data: Record<string, unknown>; flags: Record<string, unknown>; snapshot: WindowSceneState; changeFlags: SceneChangeFlags;
      }[] = [];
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
      const tail = originals.at(-1)!.snapshot;
      if (!job && extractChangedSectionKeys(tail, latest.state).length) return null;
      if (job && (job.windowId !== windowId || job.roleId !== this.roleId || job.stageEntryId !== stageEntryId ||
          job.messageId !== chain[0]!.messageId || job.sequence !== chain[0]!.sequence ||
          job.version > expectedVersion || job.dialogueMode !== dialogueMode)) return null;
      const selected = job && selectFieldCommit(this.fields, job, originals[0]!.snapshot, input);
      if (selected?.result.stale) return { record: latest, fields: selected.result };
      const { frames, lastChanged, invalid } = amendSceneFrames(selected ? { ...input, patch: selected.patch } : input, originals);
      const finish = (record: WindowSceneStateRecord) => ({
        record, fields: job && selected ? finishFieldCommit(this.fields, job, originals[0]!.snapshot,
          frames[0]!.snapshot, selected, record.version, now) : null,
      });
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
      if (!lastChanged.size) return finish(latest);
      const state = job ? carrySceneChanges(tail, frames.at(-1)!.snapshot, latest.state) : frames.at(-1)!.snapshot;
      const lastUpdatedSeq = { ...latest.sectionMeta.lastUpdatedSeq };
      const updatedKeys = new Set(latest.sectionMeta.updatedKeys);
      for (const [key, sequence] of lastChanged) {
        lastUpdatedSeq[key] = Math.max(lastUpdatedSeq[key] ?? 0, sequence);
        // “本轮更新”只标窗口锚点这一轮；早先消息的补写不会变成末轮的新动作。
        if (sequence === chain.at(-1)!.sequence) updatedKeys.add(key);
        else if (lastUpdatedSeq[key] === sequence) updatedKeys.delete(key);
      }
      return finish(this.saveWindowState({
        windowId, state, expectedVersion, now,
        sectionMeta: {
          updatedKeys: [...updatedKeys],
          staleKeys: latest.sectionMeta.staleKeys.filter(key => !lastChanged.has(key)),
          lastUpdatedSeq,
        },
      }));
    })();
  }

  /** 保存助手消息提交后的场景快照；同一消息重放按主键覆盖。 */
  saveMessageSnapshot(input: {
    messageId: string;
    windowId: string;
    sequence: number;
    snapshot: WindowSceneState;
    elapsedFrom?: { time: string; version: number };
    replyStageId?: string | null | undefined;
    replyStageEntryId?: string | null | undefined;
    replyCardRevision?: number | null | undefined;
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
        JSON.stringify({ ...snapshot, elapsedFrom: input.elapsedFrom, previousAttire: input.previousAttire, replyStageId: input.replyStageId,
          replyStageEntryId: input.replyStageEntryId, replyCardRevision: input.replyCardRevision,
          ...(input.replyStageOnly === true ? { replyStageOnly: true } : {}) }),
        JSON.stringify({
          ...(input.changeFlags ?? EMPTY_CHANGE_FLAGS),
          ...(!input.changeFlags && !input.replyStageOnly && {
            fieldTrustV1: this.fields.snapshotTrust(input.windowId, input.sequence),
          }),
          ...(input.invalidScenePatch ? { invalidScenePatch: true } : {}),
        }),
        input.now,
      );
  }

  /** 提示、故事进度和图片均从同一可信度视图取材。 */
  projectCurrent(windowId: string, record: WindowSceneStateRecord, extra: readonly string[] = [], currentFrame = false) {
    return this.fields.projectCurrent(windowId, record, extra, currentFrame);
  }

  projectSnapshot(record: MessageSceneSnapshotRecord, excludeJob?: string) {
    const trust = this.fields.readTrust(record.windowId, record.messageId, record.snapshot, record.sequence);
    const hidden = trust.filter(item => item.status === "uncertain" || item.status === "pending").map(item => item.key);
    // 旧帧只受当时已开始且仍有效的待办影响。外置复核可读取本任务待核对的基线。
    const pending = this.fields.pending(record.windowId).filter(p => p.sequence <= record.sequence && p.messageId !== excludeJob);
    const anchors = this.fields.anchors(record.windowId, pending.flatMap(p => p.fields.map(f => f.key)))
      .filter(a => a.sourceSequence <= record.sequence);
    return projectSceneForPrompt(record.snapshot, anchors, pending, hidden, true).state;
  }

  hasInvalidPatch(windowId: string, messageId: string | null): boolean {
    if (messageId === null) return false;
    const row = this.db.prepare(
      `SELECT json_extract(change_flags_json, '$.invalidScenePatch') AS invalid
         FROM message_scene_snapshots
        WHERE message_id = ? AND window_id = ? AND role_id = ?`,
    ).get(messageId, windowId, this.roleId) as { invalid: number | null } | undefined;
    return row?.invalid === 1;
  }

  /** 手机和现场分别承接一次。中断、旧阶段落笔、同名阶段上次进入时的发言都不能消耗本次承接。 */
  awaitingStageReply(windowId: string, anchorMessageId: string, currentStageId: string,
    channel: "scene" | "phone" = "scene"): boolean {
    const row = this.db.prepare(
      `SELECT 1 FROM stage_verification_candidates c
        JOIN roles r ON r.role_id = c.role_id AND r.definition_revision = c.card_revision
        JOIN window_scene_states w ON w.window_id = c.window_id AND w.role_id = c.role_id
        JOIN window_stage_verification_scopes scope ON scope.window_id = c.window_id
        JOIN messages a ON a.message_id = c.anchor_message_id AND a.window_id = c.window_id AND a.execution_id = c.execution_id
        JOIN message_scene_snapshots t ON t.message_id = a.message_id AND t.role_id = c.role_id
          AND t.window_id = a.window_id AND t.sequence = a.sequence
        WHERE c.role_id = @roleId AND c.window_id = @windowId AND c.anchor_message_id = @anchorMessageId
          AND c.status = 'applied' AND a.sender = 'assistant' AND a.channel = 'scene' AND a.status = 'completed'
          AND a.deleted_at IS NULL AND a.is_opening = 0
          AND json_extract(w.state_json, '$.progression.currentStageId') = @currentStageId
          AND json_extract(w.state_json, '$.progression.lastTransitionMessageId') = a.message_id
          AND json_extract(t.snapshot_json, '$.progression.currentStageId') = @currentStageId
          AND json_extract(t.snapshot_json, '$.progression.lastTransitionMessageId') = a.message_id
          AND json_extract(t.snapshot_json, '$.replyStageId') = c.from_stage_id
          AND COALESCE(json_extract(t.snapshot_json, '$.activationEntryId'), scope.stage_entry_id) = scope.stage_entry_id
          AND NOT EXISTS (
            SELECT 1 FROM messages m
              JOIN executions e ON e.execution_id = m.execution_id AND e.role_id = c.role_id AND e.window_id = m.window_id
              JOIN message_scene_snapshots s ON s.message_id = m.message_id AND s.window_id = m.window_id AND s.sequence = m.sequence
             WHERE m.window_id = a.window_id AND m.sequence > a.sequence AND m.channel = @channel
               AND m.deleted_at IS NULL AND m.is_opening = 0 AND m.sender = 'assistant' AND m.status = 'completed'
               AND e.status = 'completed' AND e.trigger_type <> 'autonomous'
               AND s.role_id = c.role_id AND json_extract(s.snapshot_json, '$.replyStageId') = @currentStageId
               AND ((json_extract(s.snapshot_json, '$.replyCardRevision') = c.card_revision
                 AND json_extract(s.snapshot_json, '$.replyStageEntryId') = scope.stage_entry_id)
                 OR (json_extract(t.snapshot_json, '$.activationEntryId') IS NULL
                   AND json_extract(s.snapshot_json, '$.replyCardRevision') IS NULL
                   AND json_extract(s.snapshot_json, '$.replyStageEntryId') IS NULL
                   AND json_extract(s.snapshot_json, '$.progression.lastTransitionMessageId') = a.message_id))
               AND (@channel = 'phone' OR json_extract(s.snapshot_json, '$.replyStageOnly') IS NOT 1)
          )`,
    ).get({ windowId, anchorMessageId, currentStageId, channel, roleId: this.roleId });
    return row !== undefined;
  }

  /** 读取某条消息的场景快照；不存在时返回空。 */
  getMessageSnapshot(messageId: string): MessageSceneSnapshotRecord | null {
    const row = this.db
      .prepare(
        `SELECT message_id, window_id, sequence, snapshot_json,
                CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.replyStageId') END AS reply_stage_id,
                change_flags_json, created_at
           FROM message_scene_snapshots WHERE message_id = ? AND role_id = ?`,
      )
      .get(messageId, this.roleId) as (SnapshotRow & { reply_stage_id: unknown }) | undefined;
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
      const currentStage = prevDecoded?.progression;
      const previousEntry = this.stageVerification.getStageEntry(windowId, currentStage?.lastTransitionMessageId);

      const row = this.db
        .prepare(
          `SELECT s.message_id AS message_id, s.snapshot_json AS snapshot_json, m.sequence
             FROM messages m
             JOIN message_scene_snapshots s ON s.message_id = m.message_id AND s.window_id = m.window_id AND s.sequence = m.sequence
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
        | { message_id: string; snapshot_json: string; sequence: number }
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
      const transition = currentStage?.lastTransitionMessageId;
      const origin = transition && transition === current?.last_message_id && transition !== row?.message_id
        ? this.stageVerification.previousProgression(windowId, transition, previousEntry) : undefined;
      if (currentStage && (!transition || currentStage.stageLocked || current?.last_message_id === row?.message_id)) {
        // 手动切换、锁定和解锁均以当前操作为准。单独撤回手机回复也不能把现场阶段回拨。
        state.progression = { ...currentStage };
      } else if (origin) {
        state.progression = { currentStageId: origin.currentStageId, lastTransitionMessageId: origin.lastTransitionMessageId };
      } else if (state.progression) {
        delete state.progression.stageLocked;
      } else if (defaultStageId) {
        state.progression = {
          currentStageId: defaultStageId,
          lastTransitionMessageId: null,
        };
      }

      // 回退后的锚点必须指向实际回退到的那条助手消息；无有效快照时才清空。
      const lastMessageId = row?.message_id ?? null;
      const nextVersion = actualVersion + 1;
      const rollbackMeta = emptySectionMeta();
      this.upsertWindowState(windowId, nextVersion, state, lastMessageId, rollbackMeta, now);
      this.fields.rollback({ windowId, version: nextVersion, now, messageId: lastMessageId, sequence: row?.sequence ?? 0 },
        prevDecoded ?? createEmptyWindowSceneState(dialogueMode), state);
      // 重答沿用仍在的来信，不能把它一起纳入已处理下界。上一个现场和手动入阶段之前的旧证仍受限。
      const sameEntry = (currentStage?.currentStageId ?? defaultStageId) === state.progression?.currentStageId &&
        (transition ?? null) === (state.progression?.lastTransitionMessageId ?? null);
      const stageEntry = sameEntry ? previousEntry
        : this.stageVerification.enterStage(windowId, Math.max(row?.sequence ?? 0,
          origin?.afterSequence ?? previousEntry.stageEnteredAfterSequence), origin?.restoredEntryId);
      if (!sameEntry) this.fields.invalidate(now, windowId);
      if (transition && origin?.status === "regenerating" && !sameEntry) {
        // 原回复暂时收起。记录这一次回退，供失败结算及重启恢复核对，无需另存现场内容。
        this.db.prepare(`UPDATE message_scene_snapshots SET snapshot_json = json_set(snapshot_json,
          '$.stageRollback', json_object('version', ?, 'entryId', ?))
          WHERE role_id = ? AND window_id = ? AND message_id = ?`)
          .run(nextVersion, stageEntry.stageEntryId, this.roleId, windowId, transition);
      }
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

  /** 只在重答失败且原回复重新可见的事务内调用。原回复收起和恢复各推进一次证据版本。 */
  restoreRegeneratedStage(windowId: string, previousExecutionId: string, now: string, attemptedExecutionId?: string): void {
    const anchor = this.db.prepare(`SELECT m.message_id, m.sequence, c.dialogue_mode, scope.evidence_version
      FROM messages m JOIN stage_verification_candidates c ON c.anchor_message_id = m.message_id
      JOIN roles r ON r.role_id = c.role_id AND r.definition_revision = c.card_revision
      JOIN window_scene_states w ON w.window_id = m.window_id AND w.role_id = r.role_id
      JOIN window_stage_verification_scopes scope ON scope.window_id = w.window_id
      JOIN message_scene_snapshots s ON s.message_id = m.message_id AND s.window_id = w.window_id
        AND s.sequence = m.sequence AND s.role_id = r.role_id
      WHERE m.window_id = @windowId AND m.execution_id = @previousExecutionId AND m.sender = 'assistant'
        AND m.channel = 'scene' AND m.status = 'completed' AND m.deleted_at IS NULL
        AND c.execution_id = m.execution_id AND c.window_id = m.window_id AND c.status = 'applied' AND c.role_id = @roleId
        AND json_extract(s.snapshot_json, '$.stageRollback.version') = w.version
        AND json_extract(s.snapshot_json, '$.stageRollback.entryId') = scope.stage_entry_id
        AND scope.evidence_version = COALESCE(json_extract(s.snapshot_json, '$.activationEvidenceVersion'), c.evidence_version) + 2
        AND json_extract(w.state_json, '$.progression.currentStageId') = c.from_stage_id
        AND json_extract(w.state_json, '$.progression.stageLocked') IS NOT 1
        AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.window_id = m.window_id AND n.sequence > m.sequence
          AND n.sender = 'assistant' AND (n.deleted_at IS NULL OR n.execution_id = @attemptedExecutionId)
          AND (length(n.content) > 0 OR EXISTS (SELECT 1 FROM message_segments seg WHERE seg.message_id = n.message_id)))`)
      .get({ roleId: this.roleId, windowId, previousExecutionId, attemptedExecutionId: attemptedExecutionId ?? null }) as
        { message_id: string; sequence: number; dialogue_mode: DialogueMode; evidence_version: number } | undefined;
    if (!anchor) {
      this.restoreDeferredScene(windowId, previousExecutionId, now, attemptedExecutionId);
      return;
    }
    const state = this.getMessageSnapshot(anchor.message_id)?.snapshot;
    if (state?.progression?.lastTransitionMessageId !== anchor.message_id || state.progression.stageLocked) return;
    const current = this.getWindowState(windowId, anchor.dialogue_mode);
    state.userLocked = cloneUserLocked(current.state);
    this.upsertWindowState(windowId, current.version + 1, state, anchor.message_id, emptySectionMeta(), now);
    this.fields.rollback({ windowId, version: current.version + 1, now, messageId: anchor.message_id, sequence: anchor.sequence },
      current.state, state);
    const entry = this.stageVerification.enterStage(windowId, anchor.sequence);
    this.db.prepare(`UPDATE message_scene_snapshots SET snapshot_json = json_set(json_remove(snapshot_json, '$.stageRollback'),
      '$.activationEntryId', ?, '$.activationEvidenceVersion', ?) WHERE role_id = ? AND window_id = ? AND message_id = ?`)
      .run(entry.stageEntryId, anchor.evidence_version, this.roleId, windowId, anchor.message_id);
    this.stageVerification.invalidateWindow(windowId, now);
  }

  /** 原回复未换段时，只有紧接回退的一次失败可恢复。已终结的任务不重派，也不绕过阶段复核。 */
  private restoreDeferredScene(windowId: string, executionId: string, now: string, attemptedExecutionId?: string) {
    const row = this.db.prepare(`SELECT j.message_id, j.dialogue_mode, j.status FROM scene_extraction_jobs j
      JOIN messages m ON m.message_id=j.message_id AND m.execution_id=j.execution_id AND m.sequence=j.sequence
      JOIN roles r ON r.role_id=j.role_id AND r.definition_revision=j.definition_revision
      JOIN window_scene_states w ON w.window_id=j.window_id AND w.role_id=j.role_id
      JOIN message_scene_snapshots s ON s.message_id=m.message_id AND s.window_id=w.window_id AND s.role_id=r.role_id
      LEFT JOIN role_dialogue_presets p ON p.role_id=r.role_id
      WHERE j.role_id=? AND j.window_id=? AND j.execution_id=? AND j.stage_entry_id=?
        AND j.preset_version=coalesce(p.version,0) AND m.deleted_at IS NULL AND m.status='completed'
        AND w.version=coalesce(j.applied_version,j.expected_version)+1
        AND json_extract(s.snapshot_json,'$.stageRollback') IS NULL
        AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.window_id=m.window_id AND n.sequence>m.sequence
          AND n.sender='assistant' AND (n.deleted_at IS NULL OR n.execution_id=?) AND length(n.content)>0)`)
      .get(this.roleId, windowId, executionId, this.stageVerification.getStageEntry(windowId).stageEntryId,
        attemptedExecutionId ?? null) as { message_id: string; dialogue_mode: DialogueMode; status: string } | undefined;
    if (!row) return;
    const restored = this.rollbackToLatestActiveMessage(windowId, row.dialogue_mode, now);
    if (restored.lastMessageId !== row.message_id || (row.status !== "running" && row.status !== "pending")) return;
    this.db.prepare(`UPDATE pending_scene_fields SET status='pending',updated_at=?
      WHERE role_id=? AND window_id=? AND message_id=? AND status='invalidated'`)
      .run(now, this.roleId, windowId, row.message_id);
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
