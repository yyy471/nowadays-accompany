/**
 * DL-210 窗口级实时场景与故事账本（WindowSceneState）。
 *
 * 该状态按对话窗口独立维护，记录当前时空、固定地点样貌、动态环境、在场人物
 * 站位／动作／手持物、空间关系、配角持久档案、目标账本、互动基调与用户锁定区。
 * 模型每轮通过 `[[nd:scene]]` 增量补丁更新；用户锁定区 `userLocked` 只读，
 * 合并补丁时严格原样保留，不接受来自模型的任何修改。
 */

import { z } from "zod";
import { claimsAgreement } from "./scene-agreement.js";
import { sceneBackgroundCategorySchema } from "./scene-background.js";
import { describeGoalStep, goalEvidenceSchema, goalStepSchema, groundedGoal, type GoalEvidenceContext } from "./goal-evidence.js";
import {
  BUILTIN_SCENE_GROUP_KEYS,
  type BuiltinSceneGroupKey,
  type CustomSceneFieldSchema,
} from "./dialogue-preset.js";

export type SceneClockMode = "realtime" | "story";
export type ScenePresentKind = "role" | "protagonist" | "npc";
export type SceneProfileStatus = "present" | "offscreen";
export type SceneGoalStatus = "active" | "completed";
export type DialogueMode = "chat" | "story";

/** 账本便签上限：超出时自动裁掉最旧条目。 */
export const MAX_SCENE_NOTES = 10;
/** 合并后目标上限：超出时优先清理已完成的旧目标。 */
export const MAX_SCENE_GOALS = 20;
/** 配角档案上限：超出时优先清理长期离场档案。 */
export const MAX_SCENE_PROFILES = 64;
/** 在场人物上限，防止单块补丁无界增长。 */
export const MAX_SCENE_PRESENT = 24;

const TEXT_LIMITS = {
  storyTime: 200,
  location: 200,
  subLocation: 160,
  fixedAppearance: 1200,
  weather: 160,
  lightingAndEnv: 800,
  spatialRelations: 600,
  note: 600,
  goalTitle: 200,
  goalProgress: 400,
  tone: 300,
  relationshipDynamics: 800,
  windowRule: 400,
  protagonistAppearance: 800,
  presentName: 80,
  presentPosition: 200,
  presentAction: 400,
  presentHolding: 200,
  presentAppearanceDelta: 500,
  presentMood: 150,
  presentSubtext: 300,
  profileName: 80,
  profileAppearance: 800,
  profileClothing: 500,
  profileOffscreenLocation: 200,
  profileOffscreenActivity: 300,
  profileKnowledgeBoundary: 500,
} as const;

const text = (limit: number) => z.string().trim().max(limit);
const textField = (limit: number) => text(limit).default("");

const clockModeSchema = z.enum(["realtime", "story"]);
const presentKindSchema = z.enum(["role", "protagonist", "npc"]);
const profileStatusSchema = z.enum(["present", "offscreen"]);
const goalStatusSchema = z.enum(["active", "completed"]);

/** 时空与场景：进入新地点时固化建筑风格／主色调／核心家具布局，同地点不变。 */
const timeAndSceneSchema = z.object({
  clockMode: clockModeSchema.default("realtime"),
  storyTime: textField(TEXT_LIMITS.storyTime),
  location: textField(TEXT_LIMITS.location),
  subLocation: textField(TEXT_LIMITS.subLocation),
  backgroundCategory: sceneBackgroundCategorySchema.optional(),
  fixedAppearance: textField(TEXT_LIMITS.fixedAppearance),
  weather: textField(TEXT_LIMITS.weather),
  lightingAndEnv: textField(TEXT_LIMITS.lightingAndEnv),
});

/** action 默认仅描述该轮镜头。明确仍在持续的动作才跨轮保留。 */
const presentEntrySchema = z.object({
  name: text(TEXT_LIMITS.presentName).min(1),
  kind: presentKindSchema.default("npc"),
  position: textField(TEXT_LIMITS.presentPosition),
  action: textField(TEXT_LIMITS.presentAction),
  actionOngoing: z.boolean().optional(),
  holding: textField(TEXT_LIMITS.presentHolding),
  appearanceDelta: textField(TEXT_LIMITS.presentAppearanceDelta),
  mood: textField(TEXT_LIMITS.presentMood),
  subtext: textField(TEXT_LIMITS.presentSubtext),
});

/** 非主角配角持久档案：离场只改状态，不删除档案。 */
const characterProfileSchema = z.object({
  name: text(TEXT_LIMITS.profileName).min(1),
  appearance: textField(TEXT_LIMITS.profileAppearance),
  clothing: textField(TEXT_LIMITS.profileClothing),
  status: profileStatusSchema.default("present"),
  offscreenLocation: textField(TEXT_LIMITS.profileOffscreenLocation),
  offscreenActivity: textField(TEXT_LIMITS.profileOffscreenActivity),
  knowledgeBoundary: textField(TEXT_LIMITS.profileKnowledgeBoundary),
});

const goalSchema = z.object({
  title: text(TEXT_LIMITS.goalTitle).min(1),
  progress: textField(TEXT_LIMITS.goalProgress),
  status: goalStatusSchema.default("active"),
  lastStep: goalEvidenceSchema.optional(),
});

const relationshipAndToneSchema = z.object({
  tone: textField(TEXT_LIMITS.tone),
  relationshipDynamics: textField(TEXT_LIMITS.relationshipDynamics),
});

/** 用户锁定区：模型只读；合并补丁时不得修改或覆盖。 */
const userLockedSchema = z.object({
  windowRules: z.array(text(TEXT_LIMITS.windowRule)).max(20).default([]),
  protagonistAppearance: textField(TEXT_LIMITS.protagonistAppearance),
});

/** 自定义结构化场景字段数量上限，防止单个预设无界膨胀。 */
export const MAX_CUSTOM_SCENE_FIELDS = 40;
/** 标签抓取区块保留数量上限。 */
export const MAX_CAPTURED_SCENE_BLOCKS = 40;

const customKeySchema = z.string().trim().min(1).max(80);
const captureItemIdSchema = z.string().trim().min(1).max(160);

export const customSceneTextSchema = z.object({
  kind: z.literal("text"),
  value: textField(2000),
});

export const customSceneKvSchema = z.object({
  kind: z.literal("kv"),
  entries: z.record(z.string().trim().min(1).max(80), text(500)).default({}),
});

export const customSceneListSchema = z.object({
  kind: z.literal("list"),
  items: z.array(text(400)).max(64).default([]),
});

export const customSceneValueSchema = z.discriminatedUnion("kind", [
  customSceneTextSchema,
  customSceneKvSchema,
  customSceneListSchema,
]);

export type CustomSceneValue = z.infer<typeof customSceneValueSchema>;

const customPatchRawValueSchema = z.union([
  customSceneValueSchema,
  text(2000),
  z.array(text(400)).max(64),
  z.record(
    z.string().trim().min(1).max(80),
    z.union([text(500), z.number(), z.boolean()]),
  ),
]);

/** 窗口级场景账本完整状态；缺失板块自动归一化为空值。 */
export const roleAttireSchema = z.object({
  state: z.enum(["intact", "modified", "custom", "nude"]).default("intact"),
  baseOutfitId: z.string().max(128).nullable().default(null),
  effectiveClothing: textField(800),
  occlusionNote: textField(300),
  hairAndBodyDelta: textField(TEXT_LIMITS.presentAppearanceDelta),
});

export type RoleAttire = z.infer<typeof roleAttireSchema>;

export function attireClothingOverride(attire: RoleAttire | undefined): string | null {
  if (attire === undefined || attire.state === "intact") return null;
  if (attire.state === "nude") return `无衣物${attire.occlusionNote ? `，${attire.occlusionNote}` : ""}`;
  return attire.effectiveClothing;
}

function hasExplicitAttire(attire: RoleAttire | undefined): boolean {
  return attire !== undefined && (attire.state !== "intact" || !!attire.hairAndBodyDelta);
}

export const sceneProgressionSchema = z.object({
  currentStageId: z.string().trim().min(1).max(64),
  stageLocked: z.boolean().optional(),
  lastTransitionMessageId: z.string().nullable().optional(),
});

export type SceneProgressionState = z.infer<typeof sceneProgressionSchema>;

export const windowSceneStateSchema = z.object({
  roleAttire: roleAttireSchema.optional(),
  progression: sceneProgressionSchema.optional(),
  timeAndScene: timeAndSceneSchema.prefault({}),
  present: z.array(presentEntrySchema).max(MAX_SCENE_PRESENT).default([]),
  spatialRelations: textField(TEXT_LIMITS.spatialRelations),
  contactPresence: z.enum(["face_to_face", "apart", "unknown"]).optional(),
  characterProfiles: z.array(characterProfileSchema).max(MAX_SCENE_PROFILES).default([]),
  goals: z.array(goalSchema).max(MAX_SCENE_GOALS * 2).default([]),
  relationshipAndTone: relationshipAndToneSchema.prefault({}),
  userLocked: userLockedSchema.prefault({}),
  // 超限条目在归一化时裁掉最旧，因此这里放宽到 100 以免整块校验失败。
  notes: z.array(text(TEXT_LIMITS.note)).max(100).default([]),
  custom: z.record(customKeySchema, customSceneValueSchema).default({}),
  capturedBlocks: z.record(captureItemIdSchema, text(12_000)).default({}),
});

export type WindowSceneState = z.infer<typeof windowSceneStateSchema>;

/** 用户锁定区视图；模型只读，仓储回退时始终以当前窗口为准。 */
export type SceneUserLocked = WindowSceneState["userLocked"];

/** 场景变化标记，供历史快照重画与后续提示词提示使用。 */
export const sceneChangeFlagsSchema = z.object({
  locationChanged: z.boolean().default(false),
  charactersChanged: z.boolean().default(false),
  outfitChanged: z.boolean().default(false),
  lightingChanged: z.boolean().default(false),
  majorBeat: z.boolean().default(false),
  summary: textField(600),
  // 快照只记字段锚点与固定原因，不复制候选、台词或私密正文。
  fieldTrustV1: z.array(z.object({
    key: z.string().min(1).max(160),
    sourceSequence: z.number().int().nonnegative(),
    status: z.enum(["confirmed", "uncertain", "pending", "locked"]),
    reason: z.enum(["SCENE_CONFIRMED", "SCENE_UNVERIFIED", "EXTRACTION_PENDING", "EXTRACTION_FAILED"]),
  })).optional(),
});

export type SceneChangeFlags = z.infer<typeof sceneChangeFlagsSchema>;

// 补丁中的嵌套板块只覆盖显式提供的字段，避免模型少写字段时误清空既有内容。
const timeAndScenePatchSchema = z.object({
  clockMode: clockModeSchema.optional(),
  storyTime: text(TEXT_LIMITS.storyTime).optional(),
  location: text(TEXT_LIMITS.location).optional(),
  subLocation: text(TEXT_LIMITS.subLocation).optional(),
  backgroundCategory: sceneBackgroundCategorySchema.optional(),
  fixedAppearance: text(TEXT_LIMITS.fixedAppearance).optional(),
  weather: text(TEXT_LIMITS.weather).optional(),
  lightingAndEnv: text(TEXT_LIMITS.lightingAndEnv).optional(),
});

// 补丁不能由完整条目的默认值填空，否则无法区分省略、主动清空与替换动作。
const presentEntryPatchSchema = z.object({
  name: presentEntrySchema.shape.name,
  kind: presentKindSchema.optional(),
  position: text(TEXT_LIMITS.presentPosition).optional(),
  action: text(TEXT_LIMITS.presentAction).optional(),
  actionOngoing: z.boolean().optional(),
  holding: text(TEXT_LIMITS.presentHolding).optional(),
  appearanceDelta: text(TEXT_LIMITS.presentAppearanceDelta).optional(),
  mood: text(TEXT_LIMITS.presentMood).optional(),
  subtext: text(TEXT_LIMITS.presentSubtext).optional(),
});

const characterProfilePatchSchema = z.object({
  name: text(TEXT_LIMITS.profileName).min(1),
  appearance: text(TEXT_LIMITS.profileAppearance).optional(),
  clothing: text(TEXT_LIMITS.profileClothing).optional(),
  status: profileStatusSchema.optional(),
  offscreenLocation: text(TEXT_LIMITS.profileOffscreenLocation).optional(),
  offscreenActivity: text(TEXT_LIMITS.profileOffscreenActivity).optional(),
  knowledgeBoundary: text(TEXT_LIMITS.profileKnowledgeBoundary).optional(),
});

const goalPatchSchema = z.object({
  title: text(TEXT_LIMITS.goalTitle).min(1),
  progress: text(TEXT_LIMITS.goalProgress).optional(),
  status: goalStatusSchema.optional(),
  // 仅识别模型提供的变化和短引。归属与序号由服务端核对，不接受模型自填 lastStep。
  step: goalStepSchema.optional().catch(undefined),
  basis: text(96).optional().catch(undefined),
});

const relationshipAndTonePatchSchema = z.object({
  tone: text(TEXT_LIMITS.tone).optional(),
  relationshipDynamics: text(TEXT_LIMITS.relationshipDynamics).optional(),
});

const sceneChangeFlagsPatchSchema = z.object({
  locationChanged: z.boolean().optional(),
  charactersChanged: z.boolean().optional(),
  outfitChanged: z.boolean().optional(),
  lightingChanged: z.boolean().optional(),
  majorBeat: z.boolean().optional(),
  summary: text(600).optional(),
});

/**
 * 增量补丁：每个顶层字段均可选；`present`／`goals` 支持全量覆盖或经 `upsertPresent`／
 * `upsertGoals`／删除数组进行局部更新；`custom` 承担 B3 自定义结构化字段扩展区。
 * 不包含 `userLocked`；即使模型误传，也会被 Zod 默认剥离而非写入。
 */
export const sceneLedgerPatchSchema = z.object({
  roleAttire: z.object({
    state: roleAttireSchema.shape.state.unwrap().optional(),
    baseOutfitId: z.string().max(128).nullable().optional(),
    effectiveClothing: text(800).optional(),
    occlusionNote: text(300).optional(),
    hairAndBodyDelta: text(TEXT_LIMITS.presentAppearanceDelta).optional(),
  }).optional(),
  timeAndScene: timeAndScenePatchSchema.optional(),
  present: z.array(presentEntryPatchSchema).max(MAX_SCENE_PRESENT).optional(),
  upsertPresent: z.array(presentEntryPatchSchema).max(MAX_SCENE_PRESENT).optional(),
  spatialRelations: text(TEXT_LIMITS.spatialRelations).optional(),
  contactPresence: z.enum(["face_to_face", "apart", "unknown"]).optional(),
  characterProfiles: z.array(characterProfilePatchSchema).max(MAX_SCENE_PROFILES).optional(),
  goals: z.array(goalPatchSchema).max(MAX_SCENE_GOALS * 2).optional(),
  upsertGoals: z.array(goalPatchSchema).max(MAX_SCENE_GOALS).optional(),
  relationshipAndTone: relationshipAndTonePatchSchema.optional(),
  notes: z.array(text(TEXT_LIMITS.note)).max(100).optional(),
  removePresentNames: z.array(text(TEXT_LIMITS.presentName)).max(MAX_SCENE_PRESENT).optional(),
  removeGoalTitles: z.array(text(TEXT_LIMITS.goalTitle)).max(MAX_SCENE_GOALS).optional(),
  appendNotes: z.array(text(TEXT_LIMITS.note)).max(20).optional(),
  removeNotes: z.array(text(TEXT_LIMITS.note)).max(20).optional(),
  custom: z.record(customKeySchema, customPatchRawValueSchema).optional(),
  removeCustomKeys: z.array(customKeySchema).max(MAX_CUSTOM_SCENE_FIELDS).optional(),
  changeFlags: sceneChangeFlagsPatchSchema.optional(),
  /** DL-235/236：多阶段卡流转提名（提取后送交后台 1.B 复核，不直接落库覆盖 progression）。 */
  stageProposal: z
    .object({
      to: z.string().trim().min(1).max(64),
      evidence: text(1_000),
      confidence: z.enum(["high", "medium"]).optional(),
    })
    .optional(),
});

export type SceneLedgerPatch = z.infer<typeof sceneLedgerPatchSchema>;
/** 同轮多条内联补丁可以分别归属不同迁移者。只在本轮提交期间按补丁实例绑定。 */
export type SceneMovingActor = "role" | "protagonist" | `npc:${string}`;
export type SceneMovements = ReadonlyMap<SceneLedgerPatch, ReadonlySet<SceneMovingActor>>;

export function sceneMovingActor(person: { name: string; kind: ScenePresentKind }): SceneMovingActor {
  return person.kind === "npc" ? `npc:${person.name}` : person.kind;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasContent(value: string): boolean {
  return value.trim().length > 0;
}

/** 以对话模式创建空账本：故事模式默认剧情时钟，聊天模式默认实时时钟。 */
export function createEmptyWindowSceneState(
  dialogueMode: DialogueMode,
): WindowSceneState {
  return {
    timeAndScene: {
      clockMode: dialogueMode === "story" ? "story" : "realtime",
      storyTime: "",
      location: "",
      subLocation: "",
      fixedAppearance: "",
      weather: "",
      lightingAndEnv: "",
    },
    present: [],
    spatialRelations: "",
    characterProfiles: [],
    goals: [],
    relationshipAndTone: {
      tone: "",
      relationshipDynamics: "",
    },
    userLocked: {
      windowRules: [],
      protagonistAppearance: "",
    },
    notes: [],
    custom: {},
    capturedBlocks: {},
  };
}

/** 只保留最新的 N 条便签，超出时裁掉最旧。 */
function lastNotes(notes: readonly string[]): string[] {
  return notes.length <= MAX_SCENE_NOTES
    ? notes.slice()
    : notes.slice(notes.length - MAX_SCENE_NOTES);
}

function rawClockMode(raw: unknown): SceneClockMode | undefined {
  const clock = asRecord(asRecord(raw)?.timeAndScene)?.clockMode;
  return clock === "story" || clock === "realtime" ? clock : undefined;
}

/**
 * 把任意来源（数据库 JSON、HTTP 请求、旧结构）归一化为完整账本。
 * 无法解析时退回对应模式的空状态；便签超限自动裁剪。
 */
export function normalizeWindowSceneState(
  raw: unknown,
  fallbackMode: DialogueMode = "chat",
): WindowSceneState {
  const parsed = windowSceneStateSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return createEmptyWindowSceneState(fallbackMode);
  }
  const state = parsed.data;
  const legacyAppearance = state.present.find(entry => entry.kind === "role")?.appearanceDelta;
  if (!state.roleAttire && legacyAppearance) {
    // 旧字段可能同时包含发型和服饰，完整保留至 hairAndBodyDelta，不截断也不臆断切换状态。
    state.roleAttire = roleAttireSchema.parse({ hairAndBodyDelta: legacyAppearance });
  }
  state.timeAndScene.clockMode =
    rawClockMode(raw) ??
    (fallbackMode === "story" ? "story" : "realtime");
  state.notes = lastNotes(state.notes);
  return state;
}

function mergeDefined<T extends object>(target: T, source: object): void {
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) {
      (target as Record<string, unknown>)[key] = value;
    }
  }
}

function completedGoalTitles(goals: readonly SceneGoalValue[]): ReadonlySet<string> {
  return new Set(goals.filter(goal => goal.status === "completed").map(goal => goal.title));
}

/** 优先清理此前已完成的目标，再清理本轮完成项，最后才移除最早的活跃目标。 */
function capGoals(
  goals: SceneGoalValue[], previous: readonly SceneGoalValue[], turn?: ScenePatchMergeOptions["goalTurn"],
): SceneGoalValue[] {
  const excess = goals.length - MAX_SCENE_GOALS;
  if (excess <= 0 || turn?.finalPatch === false) return goals;
  const previouslyCompleted = turn?.completedAtStart ?? completedGoalTitles(previous);
  const removalOrder = (goal: SceneGoalValue): number => {
    if (goal.status === "active") return 2;
    return previouslyCompleted.has(goal.title) ? 0 : 1;
  };
  // 只对淘汰候选做稳定排序，同级先移除靠前项，账本里的目标不换位。
  const removed = new Set(goals.slice().sort((a, b) => removalOrder(a) - removalOrder(b)).slice(0, excess));
  return goals.filter(goal => !removed.has(goal));
}

/** 配角档案超限时优先移除最早离场的档案，保留下仍在场的角色。 */
function capProfiles(profiles: SceneCharacterProfileValue[]): SceneCharacterProfileValue[] {
  if (profiles.length <= MAX_SCENE_PROFILES) {
    return profiles;
  }
  const kept = profiles.slice();
  for (let index = 0; index < kept.length && kept.length > MAX_SCENE_PROFILES; ) {
    if (kept[index]?.status === "offscreen") {
      kept.splice(index, 1);
    } else {
      index += 1;
    }
  }
  while (kept.length > MAX_SCENE_PROFILES) {
    kept.shift();
  }
  return kept;
}

type SceneGoalValue = WindowSceneState["goals"][number];
type SceneCharacterProfileValue = WindowSceneState["characterProfiles"][number];

function dedupeGoals(goals: SceneGoalValue[]): SceneGoalValue[] {
  const byTitle = new Map<string, SceneGoalValue>();
  for (const goal of goals) {
    byTitle.set(goal.title, goal);
  }
  return [...byTitle.values()];
}

function presentIdentity(state: WindowSceneState): string[] {
  return state.present.map((entry) => `${entry.kind}:${entry.name}`).sort();
}

function profileStatusSignature(state: WindowSceneState): string[] {
  return state.characterProfiles
    .map((profile) => `${profile.name}:${profile.status}`)
    .sort();
}

/** 计算在场人物是否发生替换、增减或身份变化。 */
function charactersChangedBetween(
  previous: WindowSceneState,
  next: WindowSceneState,
): boolean {
  const before = presentIdentity(previous);
  const after = presentIdentity(next);
  if (before.length !== after.length) return true;
  if (before.some((identity, index) => identity !== after[index])) return true;
  const beforeProfiles = profileStatusSignature(previous);
  const afterProfiles = profileStatusSignature(next);
  return beforeProfiles.some(
    (signature, index) => signature !== afterProfiles[index],
  );
}

/** 同一人物的临时穿脱差分或配角服装变化。 */
function outfitChangedBetween(
  previous: WindowSceneState,
  next: WindowSceneState,
): boolean {
  if (JSON.stringify(previous.roleAttire) !== JSON.stringify(next.roleAttire)) return true;
  const previousPresent = new Map(previous.present.map((entry) => [entry.name, entry]));
  for (const entry of next.present) {
    const before = previousPresent.get(entry.name);
    if (before !== undefined && before.appearanceDelta !== entry.appearanceDelta) {
      return true;
    }
  }
  const previousProfiles = new Map(
    previous.characterProfiles.map((profile) => [profile.name, profile]),
  );
  for (const profile of next.characterProfiles) {
    const before = previousProfiles.get(profile.name);
    if (before !== undefined && before.clothing !== profile.clothing) {
      return true;
    }
  }
  return false;
}

function goalCompletedBetween(
  previous: WindowSceneState,
  next: WindowSceneState,
): boolean {
  const previousGoals = new Map(previous.goals.map((goal) => [goal.title, goal.status]));
  for (const goal of next.goals) {
    const before = previousGoals.get(goal.title);
    if (before === "active" && goal.status === "completed") return true;
  }
  return false;
}

/** 结合前后差异与补丁显式标记生成最终变化标记。 */
function computeChangeFlags(
  previous: WindowSceneState,
  next: WindowSceneState,
  provided: SceneLedgerPatch["changeFlags"],
): SceneChangeFlags {
  const locationChanged =
    (provided?.locationChanged ?? false) ||
    previous.timeAndScene.location !== next.timeAndScene.location ||
    previous.timeAndScene.subLocation !== next.timeAndScene.subLocation;
  const charactersChanged =
    (provided?.charactersChanged ?? false) ||
    charactersChangedBetween(previous, next);
  const outfitChanged =
    (provided?.outfitChanged ?? false) ||
    outfitChangedBetween(previous, next);
  const lightingChanged =
    (provided?.lightingChanged ?? false) ||
    previous.timeAndScene.weather !== next.timeAndScene.weather ||
    previous.timeAndScene.lightingAndEnv !== next.timeAndScene.lightingAndEnv;
  const majorBeat =
    (provided?.majorBeat ?? false) ||
    goalCompletedBetween(previous, next);

  const summary = (provided?.summary ?? "").trim() || autoSummary(next, {
    locationChanged,
    charactersChanged,
    outfitChanged,
    lightingChanged,
    majorBeat,
  });

  return {
    locationChanged,
    charactersChanged,
    outfitChanged,
    lightingChanged,
    majorBeat,
    summary,
  };
}

function autoSummary(
  state: WindowSceneState,
  flags: Omit<SceneChangeFlags, "summary">,
): string {
  const parts: string[] = [];
  if (flags.locationChanged) {
    const place = state.timeAndScene.location || state.timeAndScene.subLocation;
    parts.push(place.length > 0 ? `地点变更为${place}` : "地点发生变更");
  }
  if (flags.charactersChanged) parts.push("在场人物有变化");
  if (flags.outfitChanged) parts.push("人物外观或穿着有变化");
  if (flags.lightingChanged) parts.push("光线与氛围有变化");
  if (flags.majorBeat) parts.push("剧情出现关键节点");
  return parts.join("；");
}

/**
 * 合并模型增量补丁。
 *
 * - `userLocked` 100% 原样保留，不接受补丁修改；
 * - `characterProfiles` 按 name 合并，某轮未提及的离场配角档案不会被误删；
 * - 便签上限 10 条，目标超限优先清理已完成旧目标；
 * - 最终变化标记结合前后差异与补丁显式标记。
 */
export interface ScenePatchMergeOptions {
  /** 仅单聊现场启用情绪计龄。群聊交棒和独立账本读取保留原有语义。 */
  decayEmotion?: boolean;
  /** 仅由宿主按本轮公开原文给出。空集合表示没有确认移动的人，缺省沿用整场切换语义。 */
  movedActors?: ReadonlySet<SceneMovingActor> | undefined;
  /** 仅允许写入当前执行冻结预设启用的系统分组；缺省保持对所有可写内置分组放行。 */
  allowedBuiltinGroups?: ReadonlySet<BuiltinSceneGroupKey>;
  /** 允许的自定义结构化字段声明表；传入时未知或未启用键将被静默丢弃。 */
  allowedCustomSchemas?: ReadonlyMap<string, CustomSceneFieldSchema>;
  /** 同轮分段共用回合开始时的完成集合，仅最后一段裁剪。单独调用时视为完整一轮。 */
  goalTurn?: { completedAtStart: ReadonlySet<string>; finalPatch: boolean };
  goalEvidence?: GoalEvidenceContext;
  /** 单聊只能写入本轮原件核验后的宿主值。群聊仍按各席原有规则处理。 */
  relationshipEvidence?: { verified?: string };
  room?: true;
}

type RawCustomPatchValue = NonNullable<SceneLedgerPatch["custom"]>[string];

function normalizeCustomPatchEntry(
  rawValue: RawCustomPatchValue,
  schema: CustomSceneFieldSchema | undefined,
  previous: CustomSceneValue | undefined,
): CustomSceneValue | null {
  const kind =
    schema?.valueKind ??
    (typeof rawValue === "string"
      ? "text"
      : Array.isArray(rawValue)
        ? "list"
        : typeof rawValue === "object" && rawValue !== null && "kind" in rawValue
          ? rawValue.kind
          : "kv");

  if (kind === "text") {
    let value = "";
    if (typeof rawValue === "string") {
      value = rawValue;
    } else if (
      typeof rawValue === "object" &&
      rawValue !== null &&
      "kind" in rawValue &&
      rawValue.kind === "text" &&
      "value" in rawValue &&
      typeof rawValue.value === "string"
    ) {
      value = rawValue.value;
    } else if (typeof rawValue === "object" && rawValue !== null && !Array.isArray(rawValue)) {
      value = Object.entries(rawValue as Record<string, unknown>)
        .map(([k, v]) => `${k}: ${String(v)}`)
        .join("，");
    } else if (Array.isArray(rawValue)) {
      value = rawValue.map((entry) => String(entry)).join("、");
    }
    return { kind: "text", value: value.trim().slice(0, 2000) };
  }

  if (kind === "list") {
    let incoming: string[] = [];
    if (Array.isArray(rawValue)) {
      incoming = rawValue.map((entry) => String(entry));
    } else if (
      typeof rawValue === "object" &&
      rawValue !== null &&
      "kind" in rawValue &&
      rawValue.kind === "list" &&
      "items" in rawValue &&
      Array.isArray(rawValue.items)
    ) {
      incoming = rawValue.items.map((entry) => String(entry));
    } else if (typeof rawValue === "string") {
      incoming = rawValue
        .split(/\r?\n|[,，;；]+/u)
        .map((entry) => entry.trim())
        .filter(Boolean);
    }
    return {
      kind: "list",
      items: incoming.map((entry) => entry.trim().slice(0, 400)).filter(Boolean).slice(0, 64),
    };
  }

  // kv：按子键增量合并并保留未提及旧子键；传空串可删除对应子键。
  const baseEntries: Record<string, string> =
    previous?.kind === "kv" ? { ...previous.entries } : {};
  let sourceEntries: Record<string, unknown> = {};
  if (
    typeof rawValue === "object" &&
    rawValue !== null &&
    "kind" in rawValue &&
    rawValue.kind === "kv" &&
    "entries" in rawValue &&
    typeof rawValue.entries === "object" &&
    rawValue.entries !== null
  ) {
    sourceEntries = rawValue.entries as Record<string, unknown>;
  } else if (
    typeof rawValue === "object" &&
    rawValue !== null &&
    !Array.isArray(rawValue)
  ) {
    sourceEntries = rawValue as Record<string, unknown>;
  }
  for (const [subKey, val] of Object.entries(sourceEntries)) {
    const cleanKey = subKey.trim().slice(0, 80);
    if (cleanKey.length === 0) continue;
    const textVal = String(val ?? "").trim().slice(0, 500);
    if (textVal.length === 0) {
      delete baseEntries[cleanKey];
    } else {
      baseEntries[cleanKey] = textVal;
    }
  }
  return { kind: "kv", entries: baseEntries };
}

function cloneCustomEntries(
  custom: Readonly<Record<string, CustomSceneValue>>,
): Record<string, CustomSceneValue> {
  const result: Record<string, CustomSceneValue> = {};
  for (const [key, value] of Object.entries(custom)) {
    if (value.kind === "text") {
      result[key] = { kind: "text", value: value.value };
    } else if (value.kind === "list") {
      result[key] = { kind: "list", items: [...value.items] };
    } else {
      result[key] = { kind: "kv", entries: { ...value.entries } };
    }
  }
  return result;
}

/**
 * 一轮可能有零个或多个补丁。只在回合边界清理动作，旧快照仍能还原当时的镜头。
 * 群聊在演员交棒时使用同一规则。
 */
export function prepareSceneForNextTurn(
  state: WindowSceneState,
  options: ScenePatchMergeOptions = {},
  laterScene = false,
): WindowSceneState {
  const groups = options.allowedBuiltinGroups;
  const spatial = !groups || groups.has("present_and_spatial");
  if (laterScene) {
    if (groups && !spatial && !groups.has("time_and_scene") && !groups.has("character_profiles") &&
        !(options.decayEmotion && groups.has("relationship_and_tone"))) return state;
    // 新一天不沿用上一场的时段、光照和天气。保留固定陈设、长期约定与锁定约束。
    const next = { ...state };
    if (!groups || groups.has("time_and_scene")) {
      next.timeAndScene = { ...state.timeAndScene, storyTime: "", lightingAndEnv: "", weather: "" };
    }
    if (options.decayEmotion && (!groups || groups.has("relationship_and_tone"))) {
      next.relationshipAndTone = { ...state.relationshipAndTone, tone: "" };
    }
    // 跳到另一幕，先前的配角不默认随行。保留人物档案，返场由本幕的在场记录重新确认。
    if (!groups || groups.has("character_profiles")) {
      next.characterProfiles = state.characterProfiles.map(profile => ({ ...profile, status: "offscreen" }));
    }
    if (spatial) {
      next.contactPresence = "unknown";
      next.spatialRelations = "";
      next.present = state.present.filter(person => person.kind !== "npc")
        .map(({ actionOngoing: _ongoing, ...entry }) => ({ ...entry, action: "", position: "",
          ...(options.decayEmotion && { mood: "", subtext: "" }) }));
    }
    return next;
  }
  if (!spatial) return state;
  return {
    ...state,
    present: state.present.map(entry => entry.action && !entry.actionOngoing
      ? { ...entry, action: "" }
      : entry),
  };
}

/**
 * 抵达标记可能晚于同轮的站位、光线等细节。先用首次明确的地点清场，
 * 原补丁仍按顺序生效，若之后再次换场，上一站的细节不会跟随。
 * 各段可能先新增、再更新旧目标。以同一份初始账本识别旧完成项，全部合并后才裁剪。
 */
export function prepareScenePatchesForTurn(
  state: WindowSceneState,
  patches: readonly SceneLedgerPatch[],
  movements?: SceneMovements,
) {
  const first = patches.find(patch => patch.timeAndScene?.location !== undefined ||
    patch.timeAndScene?.subLocation !== undefined);
  const place = first?.timeAndScene;
  const ordered = place && place !== patches[0]?.timeAndScene &&
    ((first && movements?.get(first)?.size) || (place.location !== undefined && place.location !== state.timeAndScene.location) ||
     (place.subLocation !== undefined && place.subLocation !== state.timeAndScene.subLocation))
    ? [{ timeAndScene: { location: place.location, subLocation: place.subLocation } }, ...patches] : patches;
  const completedAtStart = completedGoalTitles(state.goals);
  let { location, subLocation } = state.timeAndScene;
  return ordered.map((patch, index) => {
    const time = patch.timeAndScene;
    const movedActors = movements?.get(index === 0 && first ? first : patch);
    const repeat = index > 0 && (time?.location ?? location) === location &&
      (time?.subLocation ?? subLocation) === subLocation;
    if (time?.location !== undefined && location !== time.location) {
      location = time.location;
      subLocation = "";
    }
    subLocation = time?.subLocation ?? subLocation;
    // 提到前面的抵达与原标签是同一次换场，不能再次抹掉本轮刚写入的站位。
    return { patch, movedActors: movedActors && repeat ? new Set<SceneMovingActor>() : movedActors,
      goalTurn: { completedAtStart, finalPatch: index === ordered.length - 1 } };
  });
}

type PresentEntry = WindowSceneState["present"][number];

/** 抽取与账本共用的持物线索。清理旧动作时还须核对完整的持握短语和物名。 */
export const scenePossession = /握|持|拿|捧|提着|抱|拎|攥|[捏夹]着|抓住|托着|手上|手中|手里|接[过住回]/u;
const directGrip = new RegExp(`^(?:[我他她])?(?:[左右双]?手)?(?:正|还|仍|一直)?(?:(?:紧紧|轻轻|牢牢|稳稳)地?)?(?:${scenePossession.source})(?:着|住|紧)?$`, "u");

export function holdsDirectly(person: PresentEntry) {
  if (!person.holding) return false;
  const action = person.action.replace(/[。！!\s]+$/u, "");
  if (!action.endsWith(person.holding)) return false;
  const verb = action.slice(0, -person.holding.length).trim();
  return directGrip.test(verb) || (verb.startsWith(person.name) && directGrip.test(verb.slice(person.name.length)));
}

function mergePresentEntry(
  previous: PresentEntry | undefined,
  patch: z.infer<typeof presentEntryPatchSchema>,
  replace: boolean,
): PresentEntry {
  // 同名主角不能通过一次改写 kind 变成可写潜台词的角色。身份变更也不能继承他人的私密内容。
  const kind = previous?.kind === "protagonist" ? "protagonist" : patch.kind ?? previous?.kind ?? "npc";
  const same = previous?.kind === kind ? previous : undefined;
  const carry = replace ? undefined : same;
  const previousAction = same?.actionOngoing ? same.action : carry?.action;
  // 明确空手或换持时只结束旧物的直接持握。并持旧物、另有活动或写了新动作时按原意接续。
  const released = patch.holding !== undefined && same?.actionOngoing && !patch.holding.includes(same.holding) && holdsDirectly(same);
  const action = patch.action ?? (patch.actionOngoing === false || released ? "" : previousAction ?? "");
  const ongoing = patch.actionOngoing ?? (patch.action === undefined && same?.actionOngoing);
  return {
    name: patch.name,
    kind,
    position: patch.position ?? carry?.position ?? "",
    action,
    ...(action && ongoing ? { actionOngoing: true } : {}),
    holding: patch.holding ?? same?.holding ?? "",
    appearanceDelta: patch.appearanceDelta ?? same?.appearanceDelta ?? "",
    mood: patch.mood ?? carry?.mood ?? "",
    // 手工备注和历史内容留在原账本，模型只读写角色自己的潜台词。
    subtext: kind === "role" ? patch.subtext ?? carry?.subtext ?? "" : same?.subtext ?? "",
  };
}

/** 仅同步本次明确的配角出入场。换地点本身不能断定谁没有同行。 */
function reconcilePresence(previous: WindowSceneState, next: WindowSceneState, patch: SceneLedgerPatch): void {
  const offscreen = new Set<string>();
  for (const profile of patch.characterProfiles ?? []) {
    if (profile.status === "offscreen") offscreen.add(profile.name);
    if (profile.status === "present") offscreen.delete(profile.name);
  }
  if (offscreen.size) {
    next.present = next.present.filter(person => person.kind !== "npc" || !offscreen.has(person.name));
  }
  const removed = new Set(patch.removePresentNames);
  const entered = new Set([...(patch.present ?? []), ...(patch.upsertPresent ?? [])].map(person => person.name));
  for (const person of previous.present) {
    if (next.present.some(current => current.name === person.name && current.kind === person.kind)) continue;
    if (person.kind === "npc") removed.add(person.name);
    if (patch.spatialRelations === undefined && next.spatialRelations.includes(person.name)) next.spatialRelations = "";
  }
  for (const profile of next.characterProfiles) {
    if (removed.has(profile.name)) profile.status = "offscreen";
    else if (entered.has(profile.name) && next.present.some(p => p.kind === "npc" && p.name === profile.name)) {
      profile.status = "present";
    }
  }
}

// 只有整段都在概括关系或气氛时，才允许沿用旧约。任一分句写了具体事情，就尊重新记录。
export function describesOnlyRapport(text: string): boolean {
  const relation = /^(?:双方|两人|彼此|互相|相互)?(?:的?关系|相处|配合|合作|交流|气氛)?(?:仍然|依然|依旧|更加|更|很|很是|比较|越来越)?(?:熟络|信任|默契|亲近|亲密|融洽|友好|熟悉|轻松|自然|自在|和睦)(?:了|些|一些)?$/u;
  const identity = /^(?:多年|老|普通|熟悉的)?(?:同学|同事|朋友|邻居|搭档|伙伴)$/u;
  const interaction = /^(?:能|可以)?(?:轻松|自在|随意|自然)(?:地)?(?:聊天|交谈|说笑|开玩笑)$/u;
  const parts = text.split(/[，,。；;、\n]+/u).map(s => s.trim()).filter(Boolean);
  return parts.some(s => relation.test(s)) &&
    parts.every(s => relation.test(s) || identity.test(s) || interaction.test(s));
}

function retainStandingAgreement(previous: string, current: string): string {
  if (!previous || !current || previous === current || !describesOnlyRapport(current)) return current;
  // 场合、地点、渠道同样可以限定约定。只沿用当前记录中的已定事项，不回溯被改写的旧值。
  if (!/说好|说定|定下|约好|约定|商定/u.test(previous) ||
      /(?:还没|尚未|未曾|没有|并未|暂未|想要|打算|如果|假如|提议|希望|拒绝|取消|撤回)(?:双方|重新|再次|之前的|原来的)?(?:说好|说定|定下|约好|约定|商定)|(?:约定|约好)(?:已|已经|被)?(?:取消|撤销|作废|失效)|待确认|尚未答应|还没同意/u.test(previous)) return current;
  // 只换掉上次的气氛前缀。保留同一条记录里的其他约定、限定和修订，不能按行挑选或截断。
  const lines = previous.split("\n");
  const first = lines.findIndex(line => !describesOnlyRapport(line));
  const terms = lines.slice(first).join("\n");
  return current.length + terms.length + 1 <= TEXT_LIMITS.relationshipDynamics ? current + "\n" + terms : terms;
}

/** 模型不得借助气氛、便签、进展和过场摘要把猜测改写成正式关系。 */
function guardSceneClaims(patch: SceneLedgerPatch, evidence: NonNullable<ScenePatchMergeOptions["relationshipEvidence"]>) {
  const guarded = { ...patch };
  if (patch.relationshipAndTone) {
    const { tone, relationshipDynamics } = patch.relationshipAndTone;
    guarded.relationshipAndTone = {
      ...(tone !== undefined && !claimsAgreement(tone) && { tone }),
      ...(relationshipDynamics !== undefined && relationshipDynamics === evidence.verified && { relationshipDynamics }),
    };
  }
  if (patch.notes?.some(claimsAgreement)) delete guarded.notes;
  if (patch.appendNotes) guarded.appendNotes = patch.appendNotes.filter(note => !claimsAgreement(note));
  if (patch.changeFlags?.summary && claimsAgreement(patch.changeFlags.summary)) {
    guarded.changeFlags = { ...patch.changeFlags, summary: "" };
  }
  const assertsTerms = (goal: NonNullable<SceneLedgerPatch["goals"]>[number]) =>
    /(?:说定|约好|达成共识|双方约定)|(?:双方|彼此|两人|我们).{0,16}(?:同意|承诺|答应|决定|授权|许可|保证|约定)/u
      .test(goal.title + (goal.progress ?? ""));
  if (patch.goals?.some(assertsTerms)) delete guarded.goals;
  if (patch.upsertGoals) guarded.upsertGoals = patch.upsertGoals.filter(goal => !assertsTerms(goal));
  return guarded;
}

export function mergeSceneLedgerPatch(
  previous: WindowSceneState,
  patch: SceneLedgerPatch,
  options: ScenePatchMergeOptions = {},
): { state: WindowSceneState; changeFlags: SceneChangeFlags } {
  const allowGroup = (key: BuiltinSceneGroupKey): boolean =>
    options.allowedBuiltinGroups === undefined ||
    options.allowedBuiltinGroups.has(key);

  if (!options.room) patch = guardSceneClaims(patch, options.relationshipEvidence ?? {});
  const next: WindowSceneState = {
    ...(previous.roleAttire === undefined ? {} : { roleAttire: { ...previous.roleAttire } }),
    ...(previous.progression === undefined ? {} : { progression: { ...previous.progression } }),
    timeAndScene: { ...previous.timeAndScene },
    present: previous.present.map((entry) => ({ ...entry })),
    spatialRelations: previous.spatialRelations,
    ...(previous.contactPresence === undefined ? {} : { contactPresence: previous.contactPresence }),
    characterProfiles: previous.characterProfiles.map((profile) => ({ ...profile })),
    goals: previous.goals.map((goal) => ({ ...goal })),
    relationshipAndTone: { ...previous.relationshipAndTone },
    // 用户锁定区只读：显式复制，绝不使用补丁中的任何内容。
    userLocked: {
      windowRules: [...previous.userLocked.windowRules],
      protagonistAppearance: previous.userLocked.protagonistAppearance,
    },
    notes: [...previous.notes],
    custom: cloneCustomEntries(previous.custom),
    capturedBlocks: { ...previous.capturedBlocks },
  };

  if (allowGroup("time_and_scene") && patch.timeAndScene !== undefined) {
    const scene = next.timeAndScene;
    const { location, subLocation, backgroundCategory } = patch.timeAndScene;
    // 给当前地点补名字、在同一地点补充细部均无需丢弃陈设。确认离开旧地点后，
    // 先解除绑定在旧场地的状态，再应用本次明确提供的新信息。
    const relocated = !!scene.location && location !== undefined && location !== scene.location;
    const movedWithin = !!scene.subLocation && subLocation !== undefined && subLocation !== scene.subLocation;
    if (relocated) {
      scene.subLocation = "";
      scene.fixedAppearance = "";
      if (!options.room && allowGroup("relationship_and_tone")) next.relationshipAndTone.tone = "";
      if (!options.room && allowGroup("present_and_spatial")) for (const person of next.present) {
        person.mood = "";
        person.subtext = "";
      }
      scene.lightingAndEnv = "";
    }
    const moved = options.movedActors;
    const clearPositions = moved === undefined ? relocated || movedWithin :
      moved.size > 0 && (location !== undefined || subLocation !== undefined);
    if (clearPositions && allowGroup("present_and_spatial")) {
      // 仅指向未移动者的站位描述可沿用。共同距离随任一参与者移动失效。
      const named = next.present.filter(person => next.spatialRelations.includes(person.name) ||
        (person.position && person.position === next.spatialRelations));
      if (!moved || !named.length || named.some(person => moved.has(sceneMovingActor(person)))) next.spatialRelations = "";
      for (const entry of next.present) {
        if (moved && !moved.has(sceneMovingActor(entry))) continue;
        entry.position = "";
        if (!entry.actionOngoing) entry.action = "";
      }
    }
    if (backgroundCategory === undefined && ((location !== undefined && location !== scene.location) ||
        (subLocation !== undefined && subLocation !== scene.subLocation))) {
      delete scene.backgroundCategory;
    }
    mergeDefined(scene, patch.timeAndScene);
  }
  if (allowGroup("present_and_spatial")) {
    if (patch.contactPresence !== undefined) next.contactPresence = patch.contactPresence;
    if (patch.roleAttire !== undefined) {
      const attire = roleAttireSchema.parse({ ...next.roleAttire, ...patch.roleAttire });
      if (attire.state !== next.roleAttire?.state) {
        if (patch.roleAttire.occlusionNote === undefined) attire.occlusionNote = "";
        if (patch.roleAttire.effectiveClothing === undefined) attire.effectiveClothing = "";
      }
      if (attire.state === "intact" || attire.state === "nude") attire.effectiveClothing = "";
      if (attire.state === "intact") attire.occlusionNote = "";
      if (attire.state === "intact" || attire.state === "nude" || attire.effectiveClothing) next.roleAttire = attire;
    }
    if (patch.spatialRelations !== undefined) {
      next.spatialRelations = patch.spatialRelations;
    } else if (next.spatialRelations && patch.upsertPresent?.some(entry => entry.position &&
        next.present.some(previous => previous.name === entry.name && previous.position === next.spatialRelations &&
          entry.position !== previous.position))) {
      next.spatialRelations = "";
    }
    if (patch.present !== undefined) {
      const byName = new Map(next.present.map(entry => [entry.name, entry]));
      next.present = patch.present.map(entry => mergePresentEntry(byName.get(entry.name), entry, true));
    }
    if (patch.upsertPresent !== undefined && patch.upsertPresent.length > 0) {
      const byName = new Map(next.present.map((entry) => [entry.name, entry]));
      for (const entry of patch.upsertPresent) {
        byName.set(entry.name, mergePresentEntry(byName.get(entry.name), entry, false));
      }
      next.present = [...byName.values()].slice(0, MAX_SCENE_PRESENT);
    }
    if (patch.removePresentNames !== undefined && patch.removePresentNames.length > 0) {
      const removed = new Set(patch.removePresentNames.map((name) => name.trim()));
      next.present = next.present.filter((entry) => !removed.has(entry.name));
    }
  }
  if (allowGroup("relationship_and_tone") && patch.relationshipAndTone !== undefined) {
    const { tone, relationshipDynamics } = patch.relationshipAndTone;
    if (tone !== undefined) next.relationshipAndTone.tone = tone;
    if (relationshipDynamics !== undefined) next.relationshipAndTone.relationshipDynamics = relationshipDynamics;
    next.relationshipAndTone.relationshipDynamics = retainStandingAgreement(
      previous.relationshipAndTone.relationshipDynamics, next.relationshipAndTone.relationshipDynamics,
    );
  }

  if (allowGroup("character_profiles") && patch.characterProfiles !== undefined) {
    const byName = new Map(next.characterProfiles.map((profile) => [profile.name, profile]));
    for (const entry of patch.characterProfiles) {
      const existing = byName.get(entry.name);
      if (existing === undefined) {
        byName.set(entry.name, {
          name: entry.name,
          appearance: entry.appearance ?? "",
          clothing: entry.clothing ?? "",
          status: entry.status ?? "present",
          offscreenLocation: entry.offscreenLocation ?? "",
          offscreenActivity: entry.offscreenActivity ?? "",
          knowledgeBoundary: entry.knowledgeBoundary ?? "",
        });
      } else {
        mergeDefined(existing, entry);
      }
    }
    next.characterProfiles = capProfiles([...byName.values()]);
  }
  if (allowGroup("present_and_spatial") && allowGroup("character_profiles") &&
      (patch.present || patch.upsertPresent || patch.removePresentNames || patch.characterProfiles)) {
    reconcilePresence(previous, next, patch);
  }

  if (allowGroup("goals")) {
    const previousByTitle = new Map(next.goals.map(goal => [goal.title, goal]));
    if (patch.goals !== undefined) {
      let rejected = false;
      const accepted = patch.goals.flatMap(goal => {
        const before = previousByTitle.get(goal.title);
        const checked = groundedGoal(before, goal, options.goalEvidence, true);
        if (!checked || (checked === before && (checked.progress !== (goal.progress ?? "") ||
            checked.status !== (goal.status ?? "active")))) rejected = true;
        return checked ? [checked] : [];
      });
      // 整组包含无依据的替换时，只增量合入可靠项，不因改名或漏列清空其他悬而未决的事。
      next.goals = dedupeGoals(rejected ? [...next.goals, ...accepted] : accepted);
    }
    if (patch.upsertGoals !== undefined && patch.upsertGoals.length > 0) {
      const byTitle = new Map(next.goals.map((goal) => [goal.title, goal]));
      for (const entry of patch.upsertGoals) {
        const checked = groundedGoal(byTitle.get(entry.title), entry, options.goalEvidence);
        if (checked) byTitle.set(entry.title, checked);
      }
      next.goals = [...byTitle.values()];
    }
    if (patch.removeGoalTitles !== undefined && patch.removeGoalTitles.length > 0) {
      const removed = new Set(patch.removeGoalTitles.map((title) => title.trim()));
      next.goals = next.goals.filter((goal) => !removed.has(goal.title));
    }
  }

  if (allowGroup("notes")) {
    let notes =
      patch.notes !== undefined
        ? patch.notes.map((note) => note)
        : next.notes.slice();
    if (patch.appendNotes !== undefined) {
      notes = [...notes, ...patch.appendNotes];
    }
    if (patch.removeNotes !== undefined && patch.removeNotes.length > 0) {
      const removed = new Set(patch.removeNotes.map((note) => note.trim()));
      notes = notes.filter((note) => !removed.has(note.trim()));
    }
    next.notes = lastNotes(notes);
  }

  if (patch.custom !== undefined) {
    for (const [key, rawVal] of Object.entries(patch.custom)) {
      if (
        options.allowedCustomSchemas !== undefined &&
        !options.allowedCustomSchemas.has(key)
      ) {
        continue;
      }
      if (
        Object.keys(next.custom).length >= MAX_CUSTOM_SCENE_FIELDS &&
        !Object.hasOwn(next.custom, key)
      ) {
        continue;
      }
      const normalized = normalizeCustomPatchEntry(
        rawVal,
        options.allowedCustomSchemas?.get(key),
        next.custom[key],
      );
      if (normalized !== null) {
        next.custom[key] = normalized;
      }
    }
  }
  if (patch.removeCustomKeys !== undefined && patch.removeCustomKeys.length > 0) {
    for (const key of patch.removeCustomKeys) {
      if (
        options.allowedCustomSchemas !== undefined &&
        !options.allowedCustomSchemas.has(key)
      ) {
        continue;
      }
      delete next.custom[key];
    }
  }

  // 先识别本轮完成的目标，避免容量裁剪让完成节点漏报。
  const changeFlags = computeChangeFlags(previous, next, patch.changeFlags);
  if (allowGroup("goals")) next.goals = capGoals(next.goals, previous.goals, options.goalTurn);

  return { state: next, changeFlags };
}

/** 将本轮抓取标签块合入账本；未提及的抓取项保留既有内容。 */
export function mergeCapturedBlocksIntoState(
  previous: WindowSceneState,
  captures: readonly { itemId: string; content: string }[],
  allowedCaptureIds?: ReadonlySet<string>,
): WindowSceneState {
  if (captures.length === 0) return previous;
  const capturedBlocks = { ...previous.capturedBlocks };
  let changed = false;
  for (const capture of captures) {
    if (allowedCaptureIds !== undefined && !allowedCaptureIds.has(capture.itemId)) {
      continue;
    }
    const content = capture.content.trim().slice(0, 12_000);
    if (content.length === 0) continue;
    if (
      Object.keys(capturedBlocks).length >= MAX_CAPTURED_SCENE_BLOCKS &&
      !Object.hasOwn(capturedBlocks, capture.itemId)
    ) {
      continue;
    }
    if (capturedBlocks[capture.itemId] !== content) {
      capturedBlocks[capture.itemId] = content;
      changed = true;
    }
  }
  return changed ? { ...previous, capturedBlocks } : previous;
}

/** 计算前后两次状态之间发生变化的分段标识，供对话页高亮「本轮更新」。 */
export function extractChangedSectionKeys(
  previous: WindowSceneState,
  next: WindowSceneState,
): string[] {
  const changed: string[] = [];
  if (JSON.stringify(previous.timeAndScene) !== JSON.stringify(next.timeAndScene)) {
    changed.push("builtin:time_and_scene");
  }
  if (
    JSON.stringify(previous.present) !== JSON.stringify(next.present) ||
    previous.spatialRelations !== next.spatialRelations ||
    previous.contactPresence !== next.contactPresence ||
    JSON.stringify(previous.roleAttire) !== JSON.stringify(next.roleAttire)
  ) {
    changed.push("builtin:present_and_spatial");
  }
  if (JSON.stringify(previous.characterProfiles) !== JSON.stringify(next.characterProfiles)) {
    changed.push("builtin:character_profiles");
  }
  if (JSON.stringify(previous.goals) !== JSON.stringify(next.goals)) {
    changed.push("builtin:goals");
  }
  if (JSON.stringify(previous.relationshipAndTone) !== JSON.stringify(next.relationshipAndTone)) {
    changed.push("builtin:relationship_and_tone");
  }
  if (JSON.stringify(previous.userLocked) !== JSON.stringify(next.userLocked)) {
    changed.push("builtin:user_locked");
  }
  if (JSON.stringify(previous.notes) !== JSON.stringify(next.notes)) {
    changed.push("builtin:notes");
  }
  if (JSON.stringify(previous.progression) !== JSON.stringify(next.progression)) {
    changed.push("builtin:progression");
  }
  const customKeys = new Set([
    ...Object.keys(previous.custom),
    ...Object.keys(next.custom),
  ]);
  for (const key of customKeys) {
    if (JSON.stringify(previous.custom[key]) !== JSON.stringify(next.custom[key])) {
      changed.push(`custom:${key}`);
    }
  }
  const captureIds = new Set([
    ...Object.keys(previous.capturedBlocks),
    ...Object.keys(next.capturedBlocks),
  ]);
  for (const id of captureIds) {
    if (previous.capturedBlocks[id] !== next.capturedBlocks[id]) {
      changed.push(`capture:${id}`);
    }
  }
  return changed;
}

/** 为过场图规划过滤：只保留启用的系统内置视觉分组（排除 custom/capturedBlocks 及禁用分组）。 */
export function filterSceneStateForSceneImage(
  state: WindowSceneState,
  enabledBuiltinGroups: ReadonlySet<BuiltinSceneGroupKey>,
): WindowSceneState {
  const empty = createEmptyWindowSceneState(
    state.timeAndScene.clockMode === "story" ? "story" : "chat",
  );
  const timeEnabled = enabledBuiltinGroups.has("time_and_scene");
  const presentEnabled = enabledBuiltinGroups.has("present_and_spatial");
  const profileEnabled = enabledBuiltinGroups.has("character_profiles");
  const goalsEnabled = enabledBuiltinGroups.has("goals");
  const toneEnabled = enabledBuiltinGroups.has("relationship_and_tone");
  const lockedEnabled = enabledBuiltinGroups.has("user_locked");
  const notesEnabled = enabledBuiltinGroups.has("notes");
  return {
    timeAndScene: timeEnabled ? { ...state.timeAndScene } : empty.timeAndScene,
    ...(state.roleAttire ? { roleAttire: { ...state.roleAttire } } : {}),
    present: presentEnabled ? state.present.map((entry) => ({ ...entry, subtext: "" })) : [],
    spatialRelations: presentEnabled ? state.spatialRelations : "",
    ...(presentEnabled && state.contactPresence ? { contactPresence: state.contactPresence } : {}),
    characterProfiles: profileEnabled
      ? state.characterProfiles.map((profile) => ({ ...profile }))
      : [],
    goals: goalsEnabled ? state.goals.map((goal) => ({ ...goal })) : [],
    relationshipAndTone: toneEnabled
      ? { ...state.relationshipAndTone }
      : empty.relationshipAndTone,
    userLocked: lockedEnabled
      ? {
          windowRules: [...state.userLocked.windowRules],
          protagonistAppearance: state.userLocked.protagonistAppearance,
        }
      : empty.userLocked,
    notes: notesEnabled ? [...state.notes] : [],
    custom: {},
    capturedBlocks: {},
  };
}

function hasCustomContent(value: CustomSceneValue): boolean {
  if (value.kind === "text") return hasContent(value.value);
  if (value.kind === "list") return value.items.some((item) => hasContent(item));
  return Object.values(value.entries).some((entry) => hasContent(entry));
}

/** 除时钟模式与用户锁定区外，其余板块及扩展字段均无实质内容即视为空账本。 */
export function isSceneLedgerEmpty(state: WindowSceneState): boolean {
  if (hasExplicitAttire(state.roleAttire)) return false;
  const scene = state.timeAndScene;
  const hasCustom = Object.values(state.custom).some(hasCustomContent);
  const hasCapture = Object.values(state.capturedBlocks).some(hasContent);
  return (
    state.present.length === 0 &&
    state.characterProfiles.length === 0 &&
    state.goals.length === 0 &&
    state.notes.length === 0 &&
    !hasCustom &&
    !hasCapture &&
    !hasContent(state.spatialRelations) &&
    (state.contactPresence === undefined || state.contactPresence === "unknown") &&
    !hasContent(state.relationshipAndTone.tone) &&
    !hasContent(state.relationshipAndTone.relationshipDynamics) &&
    !hasContent(scene.storyTime) &&
    !hasContent(scene.location) &&
    !hasContent(scene.subLocation) &&
    !hasContent(scene.fixedAppearance) &&
    !hasContent(scene.weather) &&
    !hasContent(scene.lightingAndEnv)
  );
}

/** 显式开关优先；未设置时故事模式默认开启、聊天模式默认关闭。 */
export function effectiveSceneLedgerEnabled(
  explicitEnabled: boolean | null,
  dialogueMode: DialogueMode,
): boolean {
  return explicitEnabled !== null
    ? explicitEnabled
    : dialogueMode === "story";
}

/**
 * 从账本提取可用于世界书触发的线索：只从已启用的系统分组提取
 * 地点、子地点、在场非主角人物与活跃目标标题；去重后返回。
 */
export function extractWorldbookCluesFromScene(
  state: WindowSceneState,
  enabledBuiltinGroups?: ReadonlySet<BuiltinSceneGroupKey>,
): string[] {
  const clues: string[] = [];
  const allow = (key: BuiltinSceneGroupKey): boolean =>
    enabledBuiltinGroups === undefined || enabledBuiltinGroups.has(key);
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !clues.includes(trimmed)) clues.push(trimmed);
  };
  if (allow("time_and_scene")) {
    push(state.timeAndScene.location);
    push(state.timeAndScene.subLocation);
  }
  if (allow("present_and_spatial")) {
    for (const entry of state.present) {
      if (entry.kind !== "protagonist") push(entry.name);
    }
  }
  if (allow("goals")) {
    for (const goal of state.goals) {
      if (goal.status === "active" && goal.lastStep?.step !== "declined" && goal.lastStep?.step !== "changed") {
        push(goal.title);
      }
    }
  }
  return clues;
}

const PRESENT_KIND_LABEL: Record<ScenePresentKind, string> = {
  role: "角色",
  protagonist: "主角",
  npc: "配角",
};

function joinParts(parts: readonly (string | undefined)[]): string {
  return parts.map((part) => part?.trim() ?? "").filter((part) => part.length > 0).join("，");
}

function formatPresentEntry(entry: WindowSceneState["present"][number], prior = false): string {
  const details = joinParts([
    entry.position,
    entry.actionOngoing && entry.action ? `持续动作：${entry.action}` : "",
    entry.holding.length > 0 ? `${prior ? "当时手持" : "手持"}${entry.holding}` : "",
    entry.appearanceDelta.length > 0 ? `${prior ? "当时" : "当前"}造型变化：${entry.appearanceDelta}` : "",
    entry.mood.length > 0 ? `${entry.kind === "role" ? "情绪" : "神态推测"}：${entry.mood}` : "",
    entry.kind === "role" && entry.subtext.length > 0 ? `潜台词：${entry.subtext}` : "",
  ]);
  return details.length > 0
    ? `${entry.name}（${PRESENT_KIND_LABEL[entry.kind]}）：${details}`
    : `${entry.name}（${PRESENT_KIND_LABEL[entry.kind]}）`;
}

function formatProfile(profile: WindowSceneState["characterProfiles"][number], prior: boolean): string {
  // 离场后的地点和私下活动用于档案维护，不能直接当作在场角色的已知信息。
  const head = `${profile.name}（${prior ? "上次" : ""}${profile.status === "present" ? "在场" : "离场"}）`;
  const body = joinParts([
    profile.appearance,
    profile.clothing,
    profile.knowledgeBoundary.length > 0 ? `知情边界：${profile.knowledgeBoundary}` : "",
  ]);
  return body.length > 0 ? `${head}：${body}` : head;
}

function formatGoal(goal: WindowSceneState["goals"][number], direct: boolean): string {
  const status = goal.status === "completed" ? "已完成" : "进行中";
  // active 是旧账本的存储状态。直聊有明确原话时，以实际步骤为准，不能据此推断已经动手。
  const step = goal.lastStep ? describeGoalStep(goal.lastStep, direct) : "";
  const label = step && direct && goal.status === "active" ? step : [status, step].filter(Boolean).join("，");
  return `${goal.title}（${label}${goal.progress.length > 0 ? `：${goal.progress}` : ""}）`;
}

function formatCustomValue(value: CustomSceneValue): string {
  if (value.kind === "text") return value.value.trim();
  if (value.kind === "list") return value.items.filter(hasContent).join("、");
  return Object.entries(value.entries)
    .filter(([, v]) => hasContent(v))
    .map(([k, v]) => `${k}=${v}`)
    .join("，");
}

export interface FormatScenePromptOptions {
  /** 跳时后保留上一场的物品线索，不直接断言当下仍然持有。 */
  prior?: boolean;
  directDialogue?: boolean;
  enabledBuiltinGroups?: ReadonlySet<BuiltinSceneGroupKey>;
  customItems?: readonly { title: string; customSchema: CustomSceneFieldSchema }[];
  captureItems?: readonly { id: string; title: string }[];
}

/**
 * 紧凑中文格式化，供对话 Layer 4 注入；按预设启用的分组与自定义项过滤，空区块直接跳过。
 */
export function formatSceneStateForPrompt(
  state: WindowSceneState,
  options: FormatScenePromptOptions = {},
): string {
  const allowGroup = (key: BuiltinSceneGroupKey): boolean =>
    options.enabledBuiltinGroups === undefined ||
    options.enabledBuiltinGroups.has(key);
  const lines: string[] = [];
  const scene = state.timeAndScene;
  if (allowGroup("time_and_scene")) {
    const sceneParts = joinParts([
      scene.storyTime.trim().length > 0
        ? scene.clockMode === "story"
          ? `剧情时间：${scene.storyTime}`
          : `时间：${scene.storyTime}`
        : "",
      scene.location,
      scene.subLocation,
      scene.weather.length > 0 ? `天气：${scene.weather}` : "",
      scene.lightingAndEnv,
      scene.fixedAppearance.length > 0 ? `固定样貌：${scene.fixedAppearance}` : "",
    ]);
    if (sceneParts.length > 0) lines.push(`【${options.prior ? "上次场景" : "时空与场景"}】${sceneParts}`);
  }
  if (allowGroup("present_and_spatial")) {
    if (state.contactPresence && state.contactPresence !== "unknown") {
      lines.push((options.prior ? "【上次相处状态】" : "【相处状态】") +
        (state.contactPresence === "face_to_face" ? "用户与角色面对面" : "用户与角色已分开"));
    }
    if (state.present.length > 0) {
      lines.push(`【${options.prior ? "上次在场" : "在场人物"}】${state.present.map(entry => formatPresentEntry(
        entry.kind === "role" && hasExplicitAttire(state.roleAttire) ? { ...entry, appearanceDelta: "" } : entry,
        options.prior,
      )).join("；")}`);
    }
    if (hasContent(state.spatialRelations)) {
      lines.push(`【${options.prior ? "上次空间关系" : "空间关系"}】${state.spatialRelations}`);
    }
  }
  if (allowGroup("character_profiles") && state.characterProfiles.length > 0) {
    lines.push(`【人物档案】${state.characterProfiles.map(profile => formatProfile(profile, !!options.prior)).join("；")}`);
  }
  if (allowGroup("goals") && state.goals.length > 0) {
    lines.push(`【目标账本】${state.goals.map(goal => formatGoal(goal, !!options.directDialogue)).join("；")}`);
  }
  if (allowGroup("relationship_and_tone")) {
    const tone = joinParts([
      state.relationshipAndTone.tone,
      state.relationshipAndTone.relationshipDynamics,
    ]);
    if (tone.length > 0) lines.push(`【关系与基调】${tone}`);
  }
  if (allowGroup("user_locked")) {
    const locked = joinParts([
      state.userLocked.windowRules.length > 0
        ? `窗口规则：${state.userLocked.windowRules.join("；")}`
        : "",
      state.userLocked.protagonistAppearance.length > 0
        ? `主角外观：${state.userLocked.protagonistAppearance}`
        : "",
    ]);
    if (locked.length > 0) lines.push(`【用户锁定】${locked}`);
  }
  if (allowGroup("notes") && state.notes.length > 0) {
    lines.push(`【便签】${state.notes.join("；")}`);
  }

  if (options.customItems !== undefined) {
    for (const item of options.customItems) {
      const value = state.custom[item.customSchema.key];
      if (!value) continue;
      const text = formatCustomValue(value);
      if (text.length > 0) {
        lines.push(`【${item.title}】${text}`);
      }
    }
  } else {
    for (const [key, value] of Object.entries(state.custom)) {
      const text = formatCustomValue(value);
      if (text.length > 0) lines.push(`【${key}】${text}`);
    }
  }

  if (options.captureItems !== undefined) {
    for (const item of options.captureItems) {
      const block = state.capturedBlocks[item.id]?.trim();
      if (block && block.length > 0) {
        lines.push(`【${item.title}】${block}`);
      }
    }
  } else {
    for (const [id, block] of Object.entries(state.capturedBlocks)) {
      if (block.trim().length > 0) lines.push(`【${id}】${block.trim()}`);
    }
  }

  return lines.join("\n");
}
export { BUILTIN_SCENE_GROUP_KEYS };
