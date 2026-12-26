import { applySamplingDefaults } from "../../domain/model-sampling.js";
/**
 * 角色级对话预设配置仓储（存储在角色业务库内，模板选定后保存独立副本）。
 */

import type Database from "better-sqlite3";
import {
  buildSystemDialoguePresetDetails,
  BUILTIN_SCENE_GROUP_KEYS,
  createDefaultRoleDialoguePresetConfig,
  defaultBuiltinGroupsForMode,
  readRoleDialoguePresetConfig,
  readWindowDialoguePreset,
  resolveEffectiveRolePreset,
  validateRecencyBudget,
  SYSTEM_DIALOGUE_PRESET_ID,
  SYSTEM_DIALOGUE_PRESET_NAME,
  type BuiltinSceneGroupKey,
  type GuardrailRulesConfig,
  type ImportedDialoguePreset,
  type InteriorityMode,
  type NarrationPov,
  type ReplyPacing,
  type RoleBuiltinGroupsConfig,
  type RoleDialoguePresetConfig,
  type RolePresetItemOverride,
  type SystemDialoguePresetDetails,
} from "../../domain/dialogue-preset.js";
import type { ModelSamplingParams } from "../../domain/model.js";
import { AppError } from "../../domain/errors.js";
import { loadDialoguePreset } from "../conversation/dialogue-preset-store.js";
import { SceneFieldStore } from "../conversation/scene-field-store.js";

export interface SaveRoleDialoguePresetInput {
  presetId?: string | undefined;
  writing?: RoleDialoguePresetConfig["writing"] | null;
  /** 内部兼容参数：直接提供已加载的模板快照（用于无 appDb 上下文的旧窗口接口映射）。 */
  presetSnapshotOverride?: ImportedDialoguePreset | null | undefined;
  applyTemplateDefaults?: boolean | undefined;
  dialogueMode?: "chat" | "story" | undefined;
  storyAutoContinue?: boolean | undefined;
  guardrailsEnabled?: boolean | undefined;
  narrationPov?: NarrationPov | undefined;
  interiority?: InteriorityMode | undefined;
  replyPacing?: ReplyPacing | undefined;
  stripThinkingTags?: boolean | undefined;
  sampling?: ModelSamplingParams | null | undefined;
  guardrailRules?:
    | {
        spatialContinuity?: boolean | undefined;
        antiOmniscience?: boolean | undefined;
        antiRepetition?: boolean | undefined;
        emotionalDrive?: boolean | undefined;
        attireAndStageBoundary?: boolean | undefined;
      }
    | undefined;
  /** 若由老式窗口设置映射传入，布尔值直接设置 7 个内置分组启用态；null 恢复跟随对话模式。 */
  legacySceneLedgerEnabled?: boolean | null | undefined;
  builtinGroups?: RoleBuiltinGroupsConfig | undefined;
  itemOverrides?: RolePresetItemOverride[] | undefined;
  /** 单条快速切换（用于兼容接口或单条目开关）。 */
  toggleItem?: {
    presetId: string;
    itemId: string;
    enabled: boolean;
    showInDialogue?: boolean | undefined;
  } | undefined;
  expectedVersion?: number | undefined;
}

export interface RoleDialoguePresetView extends RoleDialoguePresetConfig {
  templateUpdateAvailable: boolean;
  latestTemplateVersion: number | null;
  latestTemplateDeleted: boolean;
  systemDetails: SystemDialoguePresetDetails;
}

export class RoleDialoguePresetStore {
  constructor(
    private readonly db: Database.Database,
    private readonly roleId: string,
  ) {}

  getConfig(): RoleDialoguePresetConfig {
    const row = this.db
      .prepare(
        "SELECT version, config_json, updated_at FROM role_dialogue_presets WHERE role_id = ?",
      )
      .get(this.roleId) as
      | { version: number; config_json: string; updated_at: string }
      | undefined;
    if (row) {
      const parsed = readRoleDialoguePresetConfig(row.config_json);
      return {
        ...parsed,
        version: row.version,
        updatedAt: parsed.updatedAt || row.updated_at,
      };
    }

    const main = this.db
      .prepare(
        `SELECT dialogue_mode, story_auto_continue, scene_ledger_enabled,
                dialogue_preset_json, updated_at
           FROM windows
          WHERE role_id = ?
          ORDER BY CASE WHEN kind = 'main' THEN 0 ELSE 1 END, rowid ASC
          LIMIT 1`,
      )
      .get(this.roleId) as
      | {
          dialogue_mode: "chat" | "story";
          story_auto_continue: number;
          scene_ledger_enabled: number | null;
          dialogue_preset_json: string | null;
          updated_at: string;
        }
      | undefined;
    if (!main) {
      return createDefaultRoleDialoguePresetConfig();
    }
    const config = createDefaultRoleDialoguePresetConfig(main.updated_at, {
      dialogueMode: main.dialogue_mode,
      storyAutoContinue: main.story_auto_continue === 1,
      explicitSceneLedgerEnabled:
        main.scene_ledger_enabled === null
          ? null
          : main.scene_ledger_enabled === 1,
    });
    if (main.dialogue_preset_json) {
      try {
        const legacy = readWindowDialoguePreset(main.dialogue_preset_json);
        if (legacy.preset) {
          config.presetId = legacy.preset.id;
          config.presetName = legacy.preset.name;
          config.sourceKind = legacy.preset.sourceKind;
          config.templateVersion = legacy.preset.templateVersion;
          config.presetSnapshot = legacy.preset;
          config.itemOverrides = legacy.overrides.map((ov) => ({
            presetId: ov.presetId,
            itemId: ov.itemId,
            enabled: ov.enabled,
          }));
        }
      } catch {
        // 损坏的旧 JSON 退回默认系统配置。
      }
    }
    return config;
  }

  getView(appDb: Database.Database): RoleDialoguePresetView {
    const config = this.getConfig();
    const systemDetails = buildSystemDialoguePresetDetails();
    if (config.presetId === SYSTEM_DIALOGUE_PRESET_ID) {
      return {
        ...config,
        templateUpdateAvailable: false,
        latestTemplateVersion: null,
        latestTemplateDeleted: false,
        systemDetails,
      };
    }
    const tpl = loadDialoguePreset(appDb, config.presetId);
    if (tpl === null) {
      return {
        ...config,
        templateUpdateAvailable: false,
        latestTemplateVersion: null,
        latestTemplateDeleted: true,
        systemDetails,
      };
    }
    const snapshotChanged =
      config.templateVersion !== tpl.templateVersion ||
      JSON.stringify(config.presetSnapshot) !== JSON.stringify(tpl);
    return {
      ...config,
      templateUpdateAvailable: snapshotChanged,
      latestTemplateVersion: tpl.templateVersion,
      latestTemplateDeleted: false,
      systemDetails,
    };
  }

  getVersionConfig(version: number | null): RoleDialoguePresetConfig {
    if (version === null) {
      return this.getConfig();
    }
    const row = this.db
      .prepare(
        "SELECT config_json FROM role_dialogue_preset_versions WHERE role_id = ? AND version = ?",
      )
      .get(this.roleId, version) as { config_json: string } | undefined;
    if (!row) {
      return this.getConfig();
    }
    return readRoleDialoguePresetConfig(row.config_json);
  }

  /**
   * 为即将开始的执行冻结当前版本号；若角色尚处于未持久化的出厂默认态，
   * 返回 `null` 以保持默认导出快照精简。
   */
  activeExecutionVersion(): number | null {
    const row = this.db
      .prepare(
        "SELECT version FROM role_dialogue_presets WHERE role_id = ?",
      )
      .get(this.roleId) as { version: number } | undefined;
    return row?.version ?? null;
  }

  saveConfig(
    input: SaveRoleDialoguePresetInput,
    appDb: Database.Database | null,
    now = new Date().toISOString(),
  ): RoleDialoguePresetConfig {
    return this.db.transaction(() => {
      const existingRow = this.db
        .prepare(
          "SELECT version, config_json, updated_at FROM role_dialogue_presets WHERE role_id = ?",
        )
        .get(this.roleId) as
        | { version: number; config_json: string; updated_at: string }
        | undefined;
      const current = this.getConfig();
      const actualVersion = existingRow?.version ?? current.version;
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== actualVersion
      ) {
        throw new AppError(
          409,
          "ROLE_DIALOGUE_PRESET_VERSION_CONFLICT",
          "角色对话预设已在别处更新，请重新载入最新配置。",
        );
      }

      // 首次写入角色自定义配置前，若存在未绑定版本号的已完成执行，固化 v1 基线以保护末轮重生成。
      if (!existingRow) {
        const baselinePending = this.db
          .prepare(
            "SELECT 1 FROM executions WHERE role_id = ? AND dialogue_preset_version IS NULL LIMIT 1",
          )
          .get(this.roleId);
        if (baselinePending) {
          const baseline: RoleDialoguePresetConfig = {
            ...current,
            version: 1,
            updatedAt: current.updatedAt || now,
          };
          this.db
            .prepare(
              `INSERT OR IGNORE INTO role_dialogue_preset_versions
                 (role_id, version, config_json, created_at)
               VALUES (?, 1, ?, ?)`,
            )
            .run(this.roleId, JSON.stringify(baseline), baseline.updatedAt || now);
          this.db
            .prepare(
              `UPDATE executions
                  SET dialogue_preset_version = 1
                WHERE role_id = ? AND dialogue_preset_version IS NULL`,
            )
            .run(this.roleId);
        }
      }

      let nextPresetId = current.presetId;
      let nextPresetName = current.presetName;
      let nextSourceKind = current.sourceKind;
      let nextTemplateVersion = current.templateVersion;
      let nextSnapshot = current.presetSnapshot;
      let nextOverrides = current.itemOverrides.map((entry) => ({ ...entry }));

      if (input.presetSnapshotOverride !== undefined) {
        if (input.presetSnapshotOverride === null) {
          nextPresetId = SYSTEM_DIALOGUE_PRESET_ID;
          nextPresetName = SYSTEM_DIALOGUE_PRESET_NAME;
          nextSourceKind = "system";
          nextTemplateVersion = 1;
          nextSnapshot = null;
        } else {
          nextPresetId = input.presetSnapshotOverride.id;
          nextPresetName = input.presetSnapshotOverride.name;
          nextSourceKind = input.presetSnapshotOverride.sourceKind;
          nextTemplateVersion = input.presetSnapshotOverride.templateVersion;
          nextSnapshot = input.presetSnapshotOverride;
        }
      } else if (input.presetId !== undefined && input.presetId !== current.presetId) {
        if (input.presetId === SYSTEM_DIALOGUE_PRESET_ID) {
          nextPresetId = SYSTEM_DIALOGUE_PRESET_ID;
          nextPresetName = SYSTEM_DIALOGUE_PRESET_NAME;
          nextSourceKind = "system";
          nextTemplateVersion = 1;
          nextSnapshot = null;
        } else {
          if (appDb === null) {
            throw new AppError(404, "DIALOGUE_PRESET_NOT_FOUND", "全局对话预设库不可用。");
          }
          const loaded = loadDialoguePreset(appDb, input.presetId);
          if (loaded === null) {
            throw new AppError(404, "DIALOGUE_PRESET_NOT_FOUND", "所选对话预设模板不存在。");
          }
          nextPresetId = loaded.id;
          nextPresetName = loaded.name;
          nextSourceKind = loaded.sourceKind;
          nextTemplateVersion = loaded.templateVersion;
          nextSnapshot = loaded;
        }
      }

      if (input.itemOverrides !== undefined) {
        nextOverrides = input.itemOverrides.map((entry) => ({ ...entry }));
      }
      if (input.toggleItem !== undefined) {
        if (nextPresetId !== input.toggleItem.presetId || nextSnapshot === null) {
          throw new AppError(
            409,
            "DIALOGUE_PRESET_CHANGED",
            "角色当前使用的预设已切换，请重新打开预设配置。",
          );
        }
        const matchedItem = nextSnapshot.items.find(
          (item) => item.id === input.toggleItem!.itemId,
        );
        if (!matchedItem) {
          throw new AppError(
            404,
            "DIALOGUE_PRESET_ITEM_NOT_FOUND",
            "预设条目已找不到。",
          );
        }
        nextOverrides = nextOverrides.filter(
          (entry) =>
            !(
              entry.presetId === input.toggleItem!.presetId &&
              entry.itemId === input.toggleItem!.itemId
            ),
        );
        const showInDialogue =
          matchedItem.kind === "prompt" || matchedItem.kind === "recency"
            ? false
            : (input.toggleItem.showInDialogue ?? matchedItem.showInDialogue);
        if (
          input.toggleItem.enabled !== matchedItem.enabled ||
          showInDialogue !== matchedItem.showInDialogue
        ) {
          nextOverrides.push({
            presetId: input.toggleItem.presetId,
            itemId: input.toggleItem.itemId,
            enabled: input.toggleItem.enabled,
            showInDialogue,
          });
        }
      }

      let nextDialogueMode = input.dialogueMode ?? current.dialogueMode;
      let nextStoryAutoContinue =
        nextDialogueMode === "story"
          ? (input.storyAutoContinue ?? current.storyAutoContinue)
          : false;
      const nextGuardrailsEnabled =
        input.guardrailsEnabled ?? current.guardrailsEnabled;
      const nextNarrationPov = input.narrationPov ?? current.narrationPov;
      const nextInteriority = input.interiority ?? current.interiority;
      const nextReplyPacing = input.replyPacing ?? current.replyPacing;
      const nextStripThinkingTags = input.stripThinkingTags ?? current.stripThinkingTags;
      const nextGuardrailRules: GuardrailRulesConfig = {
        spatialContinuity:
          input.guardrailRules?.spatialContinuity ?? current.guardrailRules.spatialContinuity,
        antiOmniscience:
          input.guardrailRules?.antiOmniscience ?? current.guardrailRules.antiOmniscience,
        antiRepetition:
          input.guardrailRules?.antiRepetition ?? current.guardrailRules.antiRepetition,
        emotionalDrive:
          input.guardrailRules?.emotionalDrive ?? current.guardrailRules.emotionalDrive,
        attireAndStageBoundary:
          input.guardrailRules?.attireAndStageBoundary ?? current.guardrailRules.attireAndStageBoundary,
      };
      let nextSampling = input.sampling === undefined ? current.sampling : input.sampling ?? undefined;
      let nextFollowMode = current.builtinGroupsFollowMode;
      let nextGroups = cloneGroups(current.builtinGroups);

      let appliedTemplateGuardrails: boolean | undefined;
      if (input.applyTemplateDefaults && nextSnapshot !== null) {
        if (nextSnapshot.defaultDialogueMode !== undefined && input.dialogueMode === undefined) {
          nextDialogueMode = nextSnapshot.defaultDialogueMode;
        }
        nextStoryAutoContinue = nextDialogueMode === "story" &&
          (input.storyAutoContinue ?? nextSnapshot.defaultStoryAutoContinue ?? current.storyAutoContinue);
        if (input.sampling === undefined && nextSnapshot.defaultSampling !== undefined) {
          nextSampling = applySamplingDefaults(nextSampling, nextSnapshot.defaultSampling);
        }
        if (
          nextSnapshot.defaultGuardrailsEnabled !== undefined &&
          input.guardrailsEnabled === undefined
        ) {
          // handled below before saving; keep variable update consistent
          appliedTemplateGuardrails = nextSnapshot.defaultGuardrailsEnabled;
        }
        if (
          nextSnapshot.defaultBuiltinGroups !== undefined &&
          input.builtinGroups === undefined
        ) {
          nextFollowMode = false;
          for (const key of BUILTIN_SCENE_GROUP_KEYS) {
            const def = nextSnapshot.defaultBuiltinGroups[key];
            if (def) nextGroups[key] = { ...def };
          }
        }
      }

      if (input.builtinGroups !== undefined) {
        nextFollowMode = false;
        nextGroups = cloneGroups(input.builtinGroups);
      } else if (input.legacySceneLedgerEnabled !== undefined) {
        if (input.legacySceneLedgerEnabled === null) {
          nextFollowMode = true;
          const defaults = defaultBuiltinGroupsForMode(nextDialogueMode);
          for (const key of BUILTIN_SCENE_GROUP_KEYS) {
            nextGroups[key] = {
              enabled: defaults[key].enabled,
              showInDialogue: nextGroups[key].showInDialogue,
            };
          }
        } else {
          nextFollowMode = false;
          for (const key of BUILTIN_SCENE_GROUP_KEYS) {
            nextGroups[key] = {
              enabled: input.legacySceneLedgerEnabled,
              showInDialogue: nextGroups[key].showInDialogue,
            };
          }
        }
      } else if (nextFollowMode && nextDialogueMode !== current.dialogueMode) {
        const defaults = defaultBuiltinGroupsForMode(nextDialogueMode);
        for (const key of BUILTIN_SCENE_GROUP_KEYS) {
          nextGroups[key] = {
            enabled: defaults[key].enabled,
            showInDialogue: nextGroups[key].showInDialogue,
          };
        }
      }

      const promptOnlyItems = new Set(nextSnapshot?.items
        .filter((item) => item.kind === "prompt" || item.kind === "recency")
        .map((item) => item.id));
      nextOverrides = nextOverrides.map((item) =>
        item.presetId === nextPresetId && item.showInDialogue && promptOnlyItems.has(item.itemId)
          ? { ...item, showInDialogue: false }
          : item,
      );
      const resolvedGuardrailsEnabled = appliedTemplateGuardrails ?? nextGuardrailsEnabled;
      const nextVersion = existingRow
        ? actualVersion + 1
        : this.hasAnyExecution()
          ? 2
          : 1;
      const saved: RoleDialoguePresetConfig = {
        writing: input.writing === undefined ? current.writing : input.writing ?? undefined,
        presetId: nextPresetId,
        presetName: nextPresetName,
        sourceKind: nextSourceKind,
        templateVersion: nextTemplateVersion,
        version: nextVersion,
        dialogueMode: nextDialogueMode,
        storyAutoContinue: nextStoryAutoContinue,
        guardrailsEnabled: resolvedGuardrailsEnabled,
        narrationPov: nextNarrationPov,
        interiority: nextInteriority,
        replyPacing: nextReplyPacing,
        stripThinkingTags: nextStripThinkingTags,
        ...(nextSampling === undefined ? {} : { sampling: nextSampling }),
        guardrailRules: nextGuardrailRules,
        builtinGroupsFollowMode: nextFollowMode,
        builtinGroups: nextGroups,
        presetSnapshot: nextSnapshot,
        itemOverrides: nextOverrides,
        migratedFromMixedWindows: false,
        updatedAt: now,
      };
      this.persist(saved, now);
      return saved;
    })();
  }

  syncFromTemplate(
    appDb: Database.Database,
    expectedVersion?: number,
    now = new Date().toISOString(),
  ): RoleDialoguePresetConfig {
    return this.db.transaction(() => {
      const current = this.getConfig();
      const existingRow = this.db
        .prepare("SELECT version FROM role_dialogue_presets WHERE role_id = ?")
        .get(this.roleId) as { version: number } | undefined;
      const actualVersion = existingRow?.version ?? current.version;
      if (
        expectedVersion !== undefined &&
        expectedVersion !== actualVersion
      ) {
        throw new AppError(
          409,
          "ROLE_DIALOGUE_PRESET_VERSION_CONFLICT",
          "角色对话预设已在别处更新，请重新载入最新配置。",
        );
      }
      if (current.presetId === SYSTEM_DIALOGUE_PRESET_ID) {
        return current;
      }
      const latest = loadDialoguePreset(appDb, current.presetId);
      if (latest === null) {
        throw new AppError(
          404,
          "DIALOGUE_PRESET_NOT_FOUND",
          "原全局预设模板已删除，当前角色仍保留既有独立副本。",
        );
      }
      const validIds = new Set(latest.items.map((item) => item.id));
      const preservedOverrides = current.itemOverrides.filter(
        (ov) => ov.presetId !== latest.id || validIds.has(ov.itemId),
      );
      const nextVersion = existingRow ? actualVersion + 1 : 1;
      const saved: RoleDialoguePresetConfig = {
        ...current,
        presetName: latest.name,
        sourceKind: latest.sourceKind,
        templateVersion: latest.templateVersion,
        version: nextVersion,
        presetSnapshot: latest,
        itemOverrides: preservedOverrides,
        migratedFromMixedWindows: false,
        updatedAt: now,
      };
      this.persist(saved, now);
      return saved;
    })();
  }

  private hasAnyExecution(): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM executions WHERE role_id = ? LIMIT 1")
        .get(this.roleId) !== undefined
    );
  }

  private persist(config: RoleDialoguePresetConfig, now: string): void {
    validateRecencyBudget(resolveEffectiveRolePreset(config).effectiveItems);
    new SceneFieldStore(this.db, this.roleId).invalidate(now);
    const encoded = JSON.stringify(config);
    this.db
      .prepare(
        `INSERT INTO role_dialogue_presets (role_id, version, config_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(role_id) DO UPDATE SET
           version = excluded.version,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(this.roleId, config.version, encoded, now);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO role_dialogue_preset_versions
           (role_id, version, config_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(this.roleId, config.version, encoded, now);

    // 同步维护 windows 镜像列，兼容读取窗口 mode/autoContinue 的存量视图与旧逻辑。
    const explicitScene: number | null = config.builtinGroupsFollowMode
      ? null
      : Object.values(config.builtinGroups).some((group) => group.enabled)
        ? 1
        : 0;
    this.db
      .prepare(
        `UPDATE windows
            SET dialogue_mode = ?, story_auto_continue = ?,
                scene_ledger_enabled = ?, updated_at = ?
          WHERE role_id = ?`,
      )
      .run(
        config.dialogueMode,
        config.storyAutoContinue ? 1 : 0,
        explicitScene,
        now,
        this.roleId,
      );
  }
}

function cloneGroups(source: RoleBuiltinGroupsConfig): RoleBuiltinGroupsConfig {
  return {
    time_and_scene: { ...source.time_and_scene },
    present_and_spatial: { ...source.present_and_spatial },
    character_profiles: { ...source.character_profiles },
    goals: { ...source.goals },
    relationship_and_tone: { ...source.relationship_and_tone },
    user_locked: { ...source.user_locked },
    notes: { ...source.notes },
  };
}

export function allBuiltinGroupsEnabled(
  groups: RoleBuiltinGroupsConfig,
): boolean {
  return BUILTIN_SCENE_GROUP_KEYS.every((key: BuiltinSceneGroupKey) => groups[key].enabled);
}
