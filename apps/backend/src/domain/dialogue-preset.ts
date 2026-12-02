import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "./errors.js";

/** 系统原生内置预设标识；不可删除，可与角色级开关和系统能力自由组合。 */
export const SYSTEM_DIALOGUE_PRESET_ID = "system";
export const SYSTEM_DIALOGUE_PRESET_NAME = "系统原生预设";

/** B3 + 对话页统一的 7 个系统内置场景账本分组（合并「在场与空间」）。 */
export const BUILTIN_SCENE_GROUP_KEYS = [
  "time_and_scene",
  "present_and_spatial",
  "character_profiles",
  "goals",
  "relationship_and_tone",
  "user_locked",
  "notes",
] as const;

export type BuiltinSceneGroupKey = (typeof BUILTIN_SCENE_GROUP_KEYS)[number];

/** 可由模型通过 `[[nd:scene]]` 写入的内置场景分组（排除用户锁定区）。 */
export const WRITABLE_BUILTIN_SCENE_GROUP_KEYS = [
  "time_and_scene",
  "present_and_spatial",
  "character_profiles",
  "goals",
  "relationship_and_tone",
  "notes",
] as const;

export type WritableBuiltinSceneGroupKey =
  (typeof WRITABLE_BUILTIN_SCENE_GROUP_KEYS)[number];

export const BUILTIN_SCENE_GROUP_LABELS: Record<BuiltinSceneGroupKey, string> = {
  time_and_scene: "时空与场景",
  present_and_spatial: "在场与空间",
  character_profiles: "人物档案",
  goals: "目标与悬念",
  relationship_and_tone: "关系与基调",
  user_locked: "用户锁定区",
  notes: "便签",
};

/** 避免自定义结构化字段与 `[[nd:scene]]` 内置根键发生歧义。 */
const RESERVED_CUSTOM_SCENE_KEYS = new Set([
  "timeAndScene",
  "present",
  "upsertPresent",
  "spatialRelations",
  "characterProfiles",
  "goals",
  "upsertGoals",
  "relationshipAndTone",
  "notes",
  "userLocked",
  "custom",
  "removeCustomKeys",
  "removePresentNames",
  "removeGoalTitles",
  "appendNotes",
  "removeNotes",
  "changeFlags",
  "capturedBlocks",
]);

const CUSTOM_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/u;

const itemIdSchema = z.string().trim().min(1).max(160);
const titleSchema = z.string().trim().min(1).max(160);
const textSchema = z.string().trim().min(1).max(24_000);
const customValueKindSchema = z.enum(["text", "kv", "list"]);
export type CustomSceneValueKind = z.infer<typeof customValueKindSchema>;

export const dialoguePresetItemKindSchema = z.enum([
  "prompt",
  "custom_scene",
  "tag_capture",
]);
export type DialoguePresetItemKind = z.infer<typeof dialoguePresetItemKindSchema>;

export const customSceneSchemaDef = z.object({
  key: z.string().trim().min(1).max(80),
  valueKind: customValueKindSchema,
  description: z.string().trim().max(400).optional(),
});
export type CustomSceneFieldSchema = z.infer<typeof customSceneSchemaDef>;

export const captureTagsSchema = z.object({
  open: z.string().trim().min(2).max(64),
  close: z.string().trim().min(2).max(64),
});
export type CaptureTagPair = z.infer<typeof captureTagsSchema>;

const rawPresetItemSchema = z.object({
  id: itemIdSchema,
  title: titleSchema,
  kind: dialoguePresetItemKindSchema.default("prompt"),
  text: textSchema,
  enabled: z.boolean(),
  showInDialogue: z.boolean().optional(),
  customSchema: customSceneSchemaDef.optional(),
  captureTags: captureTagsSchema.optional(),
});

export type DialoguePresetItem = {
  id: string;
  title: string;
  kind: DialoguePresetItemKind;
  text: string;
  enabled: boolean;
  showInDialogue: boolean;
  customSchema?: CustomSceneFieldSchema;
  captureTags?: CaptureTagPair;
};

export const builtinSceneGroupSettingSchema = z.object({
  enabled: z.boolean(),
  showInDialogue: z.boolean(),
});
export type BuiltinSceneGroupSetting = z.infer<typeof builtinSceneGroupSettingSchema>;

export const roleBuiltinGroupsSchema = z.object({
  time_and_scene: builtinSceneGroupSettingSchema,
  present_and_spatial: builtinSceneGroupSettingSchema,
  character_profiles: builtinSceneGroupSettingSchema,
  goals: builtinSceneGroupSettingSchema,
  relationship_and_tone: builtinSceneGroupSettingSchema,
  user_locked: builtinSceneGroupSettingSchema,
  notes: builtinSceneGroupSettingSchema,
});
export type RoleBuiltinGroupsConfig = z.infer<typeof roleBuiltinGroupsSchema>;

export function defaultBuiltinGroupsForMode(
  dialogueMode: "chat" | "story",
): RoleBuiltinGroupsConfig {
  const enabled = dialogueMode === "story";
  return {
    time_and_scene: { enabled, showInDialogue: true },
    present_and_spatial: { enabled, showInDialogue: true },
    character_profiles: { enabled, showInDialogue: true },
    goals: { enabled, showInDialogue: true },
    relationship_and_tone: { enabled, showInDialogue: true },
    user_locked: { enabled, showInDialogue: true },
    notes: { enabled, showInDialogue: true },
  };
}

export const defaultBuiltinGroupsOverrideSchema = z
  .object({
    time_and_scene: builtinSceneGroupSettingSchema.optional(),
    present_and_spatial: builtinSceneGroupSettingSchema.optional(),
    character_profiles: builtinSceneGroupSettingSchema.optional(),
    goals: builtinSceneGroupSettingSchema.optional(),
    relationship_and_tone: builtinSceneGroupSettingSchema.optional(),
    user_locked: builtinSceneGroupSettingSchema.optional(),
    notes: builtinSceneGroupSettingSchema.optional(),
  })
  .optional();

export const dialoguePresetSourceKindSchema = z.enum([
  "system",
  "native_json",
  "sillytavern",
  "manual",
]);
export type DialoguePresetSourceKind = z.infer<typeof dialoguePresetSourceKindSchema>;

const skippedDetailSchema = z.object({
  title: titleSchema,
  reason: z.string().trim().min(1).max(300),
});

export function validateCustomSceneKey(key: string): string {
  const trimmed = key.trim();
  if (!CUSTOM_KEY_PATTERN.test(trimmed) || RESERVED_CUSTOM_SCENE_KEYS.has(trimmed)) {
    throw new AppError(
      400,
      "DIALOGUE_PRESET_CUSTOM_KEY_INVALID",
      `自定义场景字段键名无效或与系统内置键冲突：${key}`,
    );
  }
  return trimmed;
}

export function validateCaptureTagPair(pair: CaptureTagPair): CaptureTagPair {
  const open = pair.open.trim();
  const close = pair.close.trim();
  if (open.length < 2 || close.length < 2 || open === close) {
    throw new AppError(
      400,
      "DIALOGUE_PRESET_TAG_INVALID",
      "抓取标签的起止标签长度须为 2～64 个字符且不能相同。",
    );
  }
  const loweredOpen = open.toLowerCase();
  const loweredClose = close.toLowerCase();
  if (
    loweredOpen.startsWith("[[nd:") ||
    loweredOpen.startsWith("[[/nd:") ||
    loweredClose.startsWith("[[nd:") ||
    loweredClose.startsWith("[[/nd:")
  ) {
    throw new AppError(
      400,
      "DIALOGUE_PRESET_TAG_INVALID",
      "抓取标签不得与系统内置 [[nd:...]] 标签前缀冲突。",
    );
  }
  return { open, close };
}

export function normalizeDialoguePresetItem(
  raw: z.input<typeof rawPresetItemSchema>,
): DialoguePresetItem {
  const parsed = rawPresetItemSchema.parse(raw);
  const kind = parsed.kind;
  const showInDialogue =
    kind === "prompt" ? false : (parsed.showInDialogue ?? true);
  if (kind === "custom_scene") {
    if (!parsed.customSchema) {
      throw new AppError(
        400,
        "DIALOGUE_PRESET_CUSTOM_KEY_INVALID",
        `自定义场景条目「${parsed.title}」缺少字段结构定义。`,
      );
    }
    const key = validateCustomSceneKey(parsed.customSchema.key);
    return {
      id: parsed.id,
      title: parsed.title,
      kind,
      text: parsed.text,
      enabled: parsed.enabled,
      showInDialogue,
      customSchema: {
        key,
        valueKind: parsed.customSchema.valueKind,
        ...(parsed.customSchema.description
          ? { description: parsed.customSchema.description }
          : {}),
      },
    };
  }
  if (kind === "tag_capture") {
    if (!parsed.captureTags) {
      throw new AppError(
        400,
        "DIALOGUE_PRESET_TAG_INVALID",
        `标签抓取条目「${parsed.title}」缺少起止标签配置。`,
      );
    }
    return {
      id: parsed.id,
      title: parsed.title,
      kind,
      text: parsed.text,
      enabled: parsed.enabled,
      showInDialogue,
      captureTags: validateCaptureTagPair(parsed.captureTags),
    };
  }
  return {
    id: parsed.id,
    title: parsed.title,
    kind: "prompt",
    text: parsed.text,
    enabled: parsed.enabled,
    showInDialogue: false,
  };
}

export function validateDialoguePresetItems(
  rawItems: readonly z.input<typeof rawPresetItemSchema>[],
): DialoguePresetItem[] {
  if (rawItems.length === 0 || rawItems.length > 200) {
    throw new AppError(
      400,
      "DIALOGUE_PRESET_INVALID",
      "对话预设须包含 1～200 条有效条目。",
    );
  }
  const normalized = rawItems.map(normalizeDialoguePresetItem);
  const seenIds = new Set<string>();
  const seenCustomKeys = new Set<string>();
  const seenOpenTags = new Set<string>();
  for (const item of normalized) {
    if (seenIds.has(item.id)) {
      throw new AppError(
        400,
        "DIALOGUE_PRESET_INVALID",
        `对话预设条目标识重复：${item.id}`,
      );
    }
    seenIds.add(item.id);
    if (item.kind === "custom_scene" && item.customSchema) {
      if (seenCustomKeys.has(item.customSchema.key)) {
        throw new AppError(
          400,
          "DIALOGUE_PRESET_CUSTOM_KEY_INVALID",
          `自定义场景字段键名重复：${item.customSchema.key}`,
        );
      }
      seenCustomKeys.add(item.customSchema.key);
    }
    if (item.kind === "tag_capture" && item.captureTags) {
      if (seenOpenTags.has(item.captureTags.open)) {
        throw new AppError(
          400,
          "DIALOGUE_PRESET_TAG_INVALID",
          `抓取起始标签重复：${item.captureTags.open}`,
        );
      }
      seenOpenTags.add(item.captureTags.open);
    }
  }
  return normalized;
}

const storedPresetItemSchema = rawPresetItemSchema.transform((item) =>
  normalizeDialoguePresetItem(item),
);

export const importedPresetSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]).default(1),
  id: z.string().uuid(),
  name: titleSchema,
  description: z.string().trim().max(600).default(""),
  sourceKind: dialoguePresetSourceKindSchema.default("native_json"),
  templateVersion: z.number().int().min(1).default(1),
  updatedAt: z.string().default(""),
  items: z.array(storedPresetItemSchema).min(1).max(200),
  skipped: z.array(titleSchema).max(200).default([]),
  skippedDetails: z.array(skippedDetailSchema).max(200).default([]),
  defaultDialogueMode: z.enum(["chat", "story"]).optional(),
  defaultStoryAutoContinue: z.boolean().optional(),
  defaultGuardrailsEnabled: z.boolean().optional(),
  defaultBuiltinGroups: defaultBuiltinGroupsOverrideSchema,
});

export type ImportedDialoguePreset = z.infer<typeof importedPresetSchema>;

export const dialoguePresetSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  sourceKind: dialoguePresetSourceKindSchema,
  isBuiltin: z.boolean(),
  itemCount: z.number().int().min(0),
  sceneItemCount: z.number().int().min(0),
  templateVersion: z.number().int().min(1),
  updatedAt: z.string(),
});
export type DialoguePresetSummary = z.infer<typeof dialoguePresetSummarySchema>;

export function summarizeDialoguePreset(
  preset: ImportedDialoguePreset,
): DialoguePresetSummary {
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    sourceKind: preset.sourceKind,
    isBuiltin: false,
    itemCount: preset.items.length,
    sceneItemCount: preset.items.filter((item) => item.kind !== "prompt").length,
    templateVersion: preset.templateVersion,
    updatedAt: preset.updatedAt,
  };
}

export function systemDialoguePresetSummary(): DialoguePresetSummary {
  return {
    id: SYSTEM_DIALOGUE_PRESET_ID,
    name: SYSTEM_DIALOGUE_PRESET_NAME,
    description: "内置标准对话与场景账本能力，支持独立组合故事模式、7 组内置场景账本与 4 条一致性守则。",
    sourceKind: "system",
    isBuiltin: true,
    itemCount: 0,
    sceneItemCount: BUILTIN_SCENE_GROUP_KEYS.length,
    templateVersion: 1,
    updatedAt: "",
  };
}

/** DL-226 旧版窗口级预设兼容结构，用于读取 V39 窗口快照与旧包校验。 */
const systemSettings = z.object({
  dialogueMode: z.enum(["chat", "story"]),
  storyAutoContinue: z.boolean(),
  sceneLedgerEnabled: z.boolean().nullable(),
});

export const windowDialoguePresetSchema = z
  .object({
    preset: importedPresetSchema.nullable(),
    system: systemSettings.nullable(),
    overrides: z.array(
      z.object({
        presetId: z.string().uuid(),
        itemId: itemIdSchema,
        enabled: z.boolean(),
      }),
    ),
  })
  .refine((state) => (state.preset === null) === (state.system === null));

export type WindowDialoguePresetState = z.infer<
  typeof windowDialoguePresetSchema
>;

export function readDialoguePreset(raw: string): ImportedDialoguePreset {
  const parsed = importedPresetSchema.parse(JSON.parse(raw));
  validateDialoguePresetItems(parsed.items);
  return parsed;
}

export function readWindowDialoguePreset(
  raw: string | null,
): WindowDialoguePresetState {
  return raw === null
    ? { preset: null, system: null, overrides: [] }
    : windowDialoguePresetSchema.parse(JSON.parse(raw));
}

export function effectiveDialoguePreset(
  state: WindowDialoguePresetState,
): ImportedDialoguePreset | null {
  const preset = state.preset;
  if (preset === null) return null;
  const overrides = new Map(
    state.overrides
      .filter((entry) => entry.presetId === preset.id)
      .map((entry) => [entry.itemId, entry.enabled]),
  );
  return {
    ...preset,
    items: preset.items.map((item) => ({
      ...item,
      enabled: overrides.get(item.id) ?? item.enabled,
    })),
  };
}

/** 角色级预设条目覆写（只影响该角色本地副本，不影响全局模板）。 */
export const rolePresetItemOverrideSchema = z.object({
  presetId: z.string().min(1).max(160),
  itemId: itemIdSchema,
  enabled: z.boolean(),
  showInDialogue: z.boolean().optional(),
});
export type RolePresetItemOverride = z.infer<typeof rolePresetItemOverrideSchema>;

/**
 * 角色级对话预设配置：存储在角色业务库内（模板选定后保存副本，不随模板删除失效）。
 */
export const roleDialoguePresetConfigSchema = z.object({
  presetId: z.union([z.literal(SYSTEM_DIALOGUE_PRESET_ID), z.string().uuid()]),
  presetName: titleSchema.default(SYSTEM_DIALOGUE_PRESET_NAME),
  sourceKind: dialoguePresetSourceKindSchema.default("system"),
  templateVersion: z.number().int().min(1).default(1),
  version: z.number().int().min(1).default(1),
  dialogueMode: z.enum(["chat", "story"]).default("chat"),
  storyAutoContinue: z.boolean().default(false),
  guardrailsEnabled: z.boolean().default(true),
  builtinGroupsFollowMode: z.boolean().default(true),
  builtinGroups: roleBuiltinGroupsSchema,
  presetSnapshot: importedPresetSchema.nullable().default(null),
  itemOverrides: z.array(rolePresetItemOverrideSchema).max(400).default([]),
  migratedFromMixedWindows: z.boolean().default(false),
  updatedAt: z.string().default(""),
});

export type RoleDialoguePresetConfig = z.infer<
  typeof roleDialoguePresetConfigSchema
>;

export function createDefaultRoleDialoguePresetConfig(
  now = "",
  overrides?: {
    dialogueMode?: "chat" | "story";
    storyAutoContinue?: boolean;
    explicitSceneLedgerEnabled?: boolean | null;
    guardrailsEnabled?: boolean;
  },
): RoleDialoguePresetConfig {
  const dialogueMode = overrides?.dialogueMode ?? "chat";
  const explicit = overrides?.explicitSceneLedgerEnabled ?? null;
  const followMode = explicit === null;
  const enabled = explicit ?? dialogueMode === "story";
  const groups = defaultBuiltinGroupsForMode(enabled ? "story" : "chat");
  return {
    presetId: SYSTEM_DIALOGUE_PRESET_ID,
    presetName: SYSTEM_DIALOGUE_PRESET_NAME,
    sourceKind: "system",
    templateVersion: 1,
    version: 1,
    dialogueMode,
    storyAutoContinue: overrides?.storyAutoContinue ?? false,
    guardrailsEnabled: overrides?.guardrailsEnabled ?? true,
    builtinGroupsFollowMode: followMode,
    builtinGroups: groups,
    presetSnapshot: null,
    itemOverrides: [],
    migratedFromMixedWindows: false,
    updatedAt: now,
  };
}

export function readRoleDialoguePresetConfig(
  raw: string | null,
  fallback?: { dialogueMode?: "chat" | "story"; storyAutoContinue?: boolean; explicitSceneLedgerEnabled?: boolean | null },
): RoleDialoguePresetConfig {
  if (raw === null) {
    return createDefaultRoleDialoguePresetConfig("", fallback);
  }
  return roleDialoguePresetConfigSchema.parse(JSON.parse(raw));
}

export interface ResolvedPromptPresetItem {
  id: string;
  title: string;
  text: string;
}

export interface ResolvedCustomSceneItem {
  id: string;
  title: string;
  text: string;
  showInDialogue: boolean;
  customSchema: CustomSceneFieldSchema;
}

export interface ResolvedTagCaptureItem {
  id: string;
  title: string;
  text: string;
  showInDialogue: boolean;
  captureTags: CaptureTagPair;
}

export interface ResolvedDialoguePreset {
  presetId: string;
  presetName: string;
  version: number;
  dialogueMode: "chat" | "story";
  storyAutoContinue: boolean;
  guardrailsEnabled: boolean;
  builtinGroups: RoleBuiltinGroupsConfig;
  enabledBuiltinGroups: ReadonlySet<BuiltinSceneGroupKey>;
  visibleBuiltinGroups: ReadonlySet<BuiltinSceneGroupKey>;
  hasAnyEnabledBuiltinGroup: boolean;
  hasAnyWritableBuiltinGroup: boolean;
  promptItems: readonly ResolvedPromptPresetItem[];
  customSceneItems: readonly ResolvedCustomSceneItem[];
  tagCaptureItems: readonly ResolvedTagCaptureItem[];
  hasAnyWritableSceneOutput: boolean;
  hasAnySceneFeatureForGuardrails: boolean;
  allowedCustomSchemas: ReadonlyMap<string, CustomSceneFieldSchema>;
  visibleCustomKeys: ReadonlySet<string>;
  visibleCaptureIds: ReadonlySet<string>;
  captureSpecs: readonly { itemId: string; open: string; close: string }[];
  effectiveItems: readonly DialoguePresetItem[];
}

/**
 * 解析角色级配置（或执行期冻结快照）得到运行期全部有效开关、Prompt 层与白名单。
 */
export function resolveEffectiveRolePreset(
  config: RoleDialoguePresetConfig,
): ResolvedDialoguePreset {
  const effectiveBuiltinGroups: RoleBuiltinGroupsConfig = {
    time_and_scene: { ...config.builtinGroups.time_and_scene },
    present_and_spatial: { ...config.builtinGroups.present_and_spatial },
    character_profiles: { ...config.builtinGroups.character_profiles },
    goals: { ...config.builtinGroups.goals },
    relationship_and_tone: { ...config.builtinGroups.relationship_and_tone },
    user_locked: { ...config.builtinGroups.user_locked },
    notes: { ...config.builtinGroups.notes },
  };
  const enabledBuiltinGroups = new Set<BuiltinSceneGroupKey>();
  const visibleBuiltinGroups = new Set<BuiltinSceneGroupKey>();
  for (const key of BUILTIN_SCENE_GROUP_KEYS) {
    if (effectiveBuiltinGroups[key].enabled) {
      enabledBuiltinGroups.add(key);
      if (effectiveBuiltinGroups[key].showInDialogue) {
        visibleBuiltinGroups.add(key);
      }
    }
  }
  const hasAnyEnabledBuiltinGroup = enabledBuiltinGroups.size > 0;
  const hasAnyWritableBuiltinGroup = WRITABLE_BUILTIN_SCENE_GROUP_KEYS.some((key) =>
    enabledBuiltinGroups.has(key),
  );

  const snapshot = config.presetSnapshot;
  const overrides = new Map(
    config.itemOverrides
      .filter((entry) => entry.presetId === config.presetId)
      .map((entry) => [entry.itemId, entry]),
  );

  const effectiveItems: DialoguePresetItem[] =
    snapshot === null
      ? []
      : snapshot.items.map((item) => {
          const ov = overrides.get(item.id);
          const enabled = ov?.enabled ?? item.enabled;
          const showInDialogue =
            item.kind === "prompt"
              ? false
              : (ov?.showInDialogue ?? item.showInDialogue);
          return {
            ...item,
            enabled,
            showInDialogue,
          };
        });

  const promptItems: ResolvedPromptPresetItem[] = [];
  const customSceneItems: ResolvedCustomSceneItem[] = [];
  const tagCaptureItems: ResolvedTagCaptureItem[] = [];
  const allowedCustomSchemas = new Map<string, CustomSceneFieldSchema>();
  const visibleCustomKeys = new Set<string>();
  const visibleCaptureIds = new Set<string>();
  const captureSpecs: Array<{ itemId: string; open: string; close: string }> = [];

  for (const item of effectiveItems) {
    if (!item.enabled) continue;
    if (item.kind === "prompt") {
      promptItems.push({ id: item.id, title: item.title, text: item.text });
    } else if (item.kind === "custom_scene" && item.customSchema) {
      customSceneItems.push({
        id: item.id,
        title: item.title,
        text: item.text,
        showInDialogue: item.showInDialogue,
        customSchema: item.customSchema,
      });
      allowedCustomSchemas.set(item.customSchema.key, item.customSchema);
      if (item.showInDialogue) visibleCustomKeys.add(item.customSchema.key);
    } else if (item.kind === "tag_capture" && item.captureTags) {
      tagCaptureItems.push({
        id: item.id,
        title: item.title,
        text: item.text,
        showInDialogue: item.showInDialogue,
        captureTags: item.captureTags,
      });
      captureSpecs.push({
        itemId: item.id,
        open: item.captureTags.open,
        close: item.captureTags.close,
      });
      if (item.showInDialogue) visibleCaptureIds.add(item.id);
    }
  }

  const hasAnyWritableSceneOutput =
    hasAnyWritableBuiltinGroup || customSceneItems.length > 0;
  const hasAnySceneFeatureForGuardrails =
    hasAnyEnabledBuiltinGroup ||
    customSceneItems.length > 0 ||
    tagCaptureItems.length > 0;

  return {
    presetId: config.presetId,
    presetName: snapshot?.name ?? config.presetName,
    version: config.version,
    dialogueMode: config.dialogueMode,
    storyAutoContinue: config.storyAutoContinue,
    guardrailsEnabled: config.guardrailsEnabled,
    builtinGroups: effectiveBuiltinGroups,
    enabledBuiltinGroups,
    visibleBuiltinGroups,
    hasAnyEnabledBuiltinGroup,
    hasAnyWritableBuiltinGroup,
    promptItems,
    customSceneItems,
    tagCaptureItems,
    hasAnyWritableSceneOutput,
    hasAnySceneFeatureForGuardrails,
    allowedCustomSchemas,
    visibleCustomKeys,
    visibleCaptureIds,
    captureSpecs,
    effectiveItems,
  };
}

/** 从应用内新建或更新预设模板的输入校验结构。 */
export const manualDialoguePresetInputSchema = z.object({
  name: titleSchema,
  description: z.string().trim().max(600).default(""),
  items: z.array(rawPresetItemSchema).min(1).max(200),
  defaultDialogueMode: z.enum(["chat", "story"]).optional(),
  defaultStoryAutoContinue: z.boolean().optional(),
  defaultGuardrailsEnabled: z.boolean().optional(),
  defaultBuiltinGroups: defaultBuiltinGroupsOverrideSchema,
});
export type ManualDialoguePresetInput = z.infer<
  typeof manualDialoguePresetInputSchema
>;

export function buildManualDialoguePreset(
  input: ManualDialoguePresetInput,
  options?: { id?: string; templateVersion?: number; now?: string; sourceKind?: DialoguePresetSourceKind },
): ImportedDialoguePreset {
  const parsed = manualDialoguePresetInputSchema.parse(input);
  const items = validateDialoguePresetItems(parsed.items);
  return {
    version: 2,
    id: options?.id ?? randomUUID(),
    name: parsed.name,
    description: parsed.description,
    sourceKind: options?.sourceKind ?? "manual",
    templateVersion: options?.templateVersion ?? 1,
    updatedAt: options?.now ?? new Date().toISOString(),
    items,
    skipped: [],
    skippedDetails: [],
    ...(parsed.defaultDialogueMode === undefined
      ? {}
      : { defaultDialogueMode: parsed.defaultDialogueMode }),
    ...(parsed.defaultStoryAutoContinue === undefined
      ? {}
      : { defaultStoryAutoContinue: parsed.defaultStoryAutoContinue }),
    ...(parsed.defaultGuardrailsEnabled === undefined
      ? {}
      : { defaultGuardrailsEnabled: parsed.defaultGuardrailsEnabled }),
    ...(parsed.defaultBuiltinGroups === undefined
      ? {}
      : { defaultBuiltinGroups: parsed.defaultBuiltinGroups }),
  };
}

const nativePresetV1 = z.object({
  version: z.literal(1),
  name: titleSchema,
  items: z.array(rawPresetItemSchema).min(1).max(200),
});

const nativePresetV2 = z.object({
  version: z.literal(2),
  name: titleSchema,
  description: z.string().trim().max(600).optional(),
  items: z.array(rawPresetItemSchema).min(1).max(200),
  defaultDialogueMode: z.enum(["chat", "story"]).optional(),
  defaultStoryAutoContinue: z.boolean().optional(),
  defaultGuardrailsEnabled: z.boolean().optional(),
  defaultBuiltinGroups: defaultBuiltinGroupsOverrideSchema,
});

const orderEntry = z.object({ identifier: itemIdSchema, enabled: z.boolean() });
const tavernPreset = z.object({
  prompts: z
    .array(
      z.object({
        identifier: itemIdSchema,
        name: titleSchema.optional(),
        content: z.string().max(24_000).optional(),
        marker: z.boolean().optional(),
        role: z.string().optional(),
        injection_position: z.number().optional(),
        injection_trigger: z.array(z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(200),
  prompt_order: z
    .union([
      z.array(orderEntry),
      z
        .array(
          z.object({ character_id: z.number(), order: z.array(orderEntry) }),
        )
        .max(200),
    ])
    .optional(),
});

export function importDialoguePreset(
  fileName: string,
  data: unknown,
  now = new Date().toISOString(),
): ImportedDialoguePreset {
  const invalid = () =>
    new AppError(
      400,
      "DIALOGUE_PRESET_INVALID",
      "请导入有效的对话预设 JSON，文件须包含可用的提示词条目。",
    );

  const nativeV2 = nativePresetV2.safeParse(data);
  if (nativeV2.success) {
    const items = validateDialoguePresetItems(nativeV2.data.items);
    return {
      version: 2,
      id: randomUUID(),
      name: nativeV2.data.name,
      description: nativeV2.data.description ?? "",
      sourceKind: "native_json",
      templateVersion: 1,
      updatedAt: now,
      items,
      skipped: [],
      skippedDetails: [],
      ...(nativeV2.data.defaultDialogueMode === undefined
        ? {}
        : { defaultDialogueMode: nativeV2.data.defaultDialogueMode }),
      ...(nativeV2.data.defaultStoryAutoContinue === undefined
        ? {}
        : { defaultStoryAutoContinue: nativeV2.data.defaultStoryAutoContinue }),
      ...(nativeV2.data.defaultGuardrailsEnabled === undefined
        ? {}
        : { defaultGuardrailsEnabled: nativeV2.data.defaultGuardrailsEnabled }),
      ...(nativeV2.data.defaultBuiltinGroups === undefined
        ? {}
        : { defaultBuiltinGroups: nativeV2.data.defaultBuiltinGroups }),
    };
  }

  const native = nativePresetV1.safeParse(data);
  if (native.success) {
    const items = validateDialoguePresetItems(native.data.items);
    return {
      version: 2,
      id: randomUUID(),
      name: native.data.name,
      description: "",
      sourceKind: "native_json",
      templateVersion: 1,
      updatedAt: now,
      items,
      skipped: [],
      skippedDetails: [],
    };
  }

  const tavern = tavernPreset.safeParse(data);
  if (!tavern.success) throw invalid();
  const { prompts, prompt_order } = tavern.data;
  const order = prompt_order ?? [];
  const name =
    fileName.replace(/\.json$/iu, "").trim().slice(0, 160) || "导入的对话预设";
  const byId = new Map(prompts.map((prompt) => [prompt.identifier, prompt]));
  if (byId.size !== prompts.length) throw invalid();
  const grouped = order.filter((entry) => "character_id" in entry);
  const preferredGroup =
    grouped.find((entry) => entry.character_id === 100001) ??
    grouped.find((entry) => entry.character_id === 100000) ??
    (grouped.length === 1 ? grouped[0] : undefined);
  if (grouped.length > 1 && !preferredGroup) {
    throw new AppError(
      400,
      "DIALOGUE_PRESET_ORDER_AMBIGUOUS",
      "此文件包含多套角色专属顺序，请从酒馆导出一套明确的提示词顺序。",
    );
  }
  const sequence =
    preferredGroup?.order ?? order.filter((entry) => "identifier" in entry);
  const ordered = new Map(
    sequence.map((entry) => [entry.identifier, entry.enabled]),
  );
  for (const prompt of prompts) {
    if (!ordered.has(prompt.identifier)) {
      ordered.set(prompt.identifier, prompt_order === undefined);
    }
  }
  const importedItems: DialoguePresetItem[] = [];
  const skipped: string[] = [];
  const skippedDetails: Array<{ title: string; reason: string }> = [];
  for (const [id, enabled] of ordered) {
    const prompt = byId.get(id);
    if (!prompt) continue;
    const label = prompt.name ?? id;
    const content = prompt.content?.trim();
    const unsupportedMacro = /\{\{/u.test(
      (content ?? "").replace(/\{\{\s*(?:char|user)\s*\}\}/giu, ""),
    );
    let skipReason: string | null = null;
    if (prompt.marker) skipReason = "酒馆占位标记条目";
    else if (prompt.role !== undefined && prompt.role !== "system") {
      skipReason = `非 system 角色类型（${prompt.role}）`;
    } else if ((prompt.injection_position ?? 0) !== 0) {
      skipReason = "使用了非默认深度注入位置";
    } else if ((prompt.injection_trigger?.length ?? 0) > 0) {
      skipReason = "包含条件触发器";
    } else if (unsupportedMacro) {
      skipReason = "包含除 {{char}} / {{user}} 外的模板宏";
    }

    if (skipReason !== null) {
      skipped.push(label);
      skippedDetails.push({ title: label, reason: skipReason });
    } else if (content) {
      importedItems.push({
        id,
        title: label,
        kind: "prompt",
        text: content,
        enabled,
        showInDialogue: false,
      });
    }
  }
  if (importedItems.length === 0) throw invalid();
  validateDialoguePresetItems(importedItems);
  return {
    version: 2,
    id: randomUUID(),
    name,
    description: "",
    sourceKind: "sillytavern",
    templateVersion: 1,
    updatedAt: now,
    items: importedItems,
    skipped,
    skippedDetails,
  };
}

export function renderDialoguePresetText(text: string, roleName: string): string {
  return text.replace(/\{\{\s*(char|user)\s*\}\}/giu, (_match, macro: string) =>
    macro.toLowerCase() === "char" ? roleName : "用户",
  );
}
