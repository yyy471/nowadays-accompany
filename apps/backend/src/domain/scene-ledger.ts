/**
 * DL-210 窗口级实时场景与故事账本（WindowSceneState）。
 *
 * 该状态按对话窗口独立维护，记录当前时空、固定地点样貌、动态环境、在场人物
 * 站位／动作／手持物、空间关系、配角持久档案、目标账本、互动基调与用户锁定区。
 * 模型每轮通过 `[[nd:scene]]` 增量补丁更新；用户锁定区 `userLocked` 只读，
 * 合并补丁时严格原样保留，不接受来自模型的任何修改。
 */

import { z } from "zod";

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
  fixedAppearance: textField(TEXT_LIMITS.fixedAppearance),
  weather: textField(TEXT_LIMITS.weather),
  lightingAndEnv: textField(TEXT_LIMITS.lightingAndEnv),
});

/** 在场人物：主角默认只记录空间位置／动作／手持物／情绪，不强制外貌。 */
const presentEntrySchema = z.object({
  name: text(TEXT_LIMITS.presentName).min(1),
  kind: presentKindSchema.default("npc"),
  position: textField(TEXT_LIMITS.presentPosition),
  action: textField(TEXT_LIMITS.presentAction),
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

/** 窗口级场景账本完整状态；缺失板块自动归一化为空值。 */
export const windowSceneStateSchema = z.object({
  timeAndScene: timeAndSceneSchema.prefault({}),
  present: z.array(presentEntrySchema).max(MAX_SCENE_PRESENT).default([]),
  spatialRelations: textField(TEXT_LIMITS.spatialRelations),
  characterProfiles: z.array(characterProfileSchema).max(MAX_SCENE_PROFILES).default([]),
  goals: z.array(goalSchema).max(MAX_SCENE_GOALS * 2).default([]),
  relationshipAndTone: relationshipAndToneSchema.prefault({}),
  userLocked: userLockedSchema.prefault({}),
  // 超限条目在归一化时裁掉最旧，因此这里放宽到 100 以免整块校验失败。
  notes: z.array(text(TEXT_LIMITS.note)).max(100).default([]),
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
});

export type SceneChangeFlags = z.infer<typeof sceneChangeFlagsSchema>;

// 补丁中的嵌套板块只覆盖显式提供的字段，避免模型少写字段时误清空既有内容。
const timeAndScenePatchSchema = z.object({
  clockMode: clockModeSchema.optional(),
  storyTime: text(TEXT_LIMITS.storyTime).optional(),
  location: text(TEXT_LIMITS.location).optional(),
  subLocation: text(TEXT_LIMITS.subLocation).optional(),
  fixedAppearance: text(TEXT_LIMITS.fixedAppearance).optional(),
  weather: text(TEXT_LIMITS.weather).optional(),
  lightingAndEnv: text(TEXT_LIMITS.lightingAndEnv).optional(),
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
 * 增量补丁：每个顶层字段均可选；`present`／`characterProfiles`／`goals`／`notes`
 * 既可整体更新数组，也可通过删除／追加字段局部变更。
 * 不包含 `userLocked`；即使模型误传，也会被 Zod 默认剥离而非写入。
 */
export const sceneLedgerPatchSchema = z.object({
  timeAndScene: timeAndScenePatchSchema.optional(),
  present: z.array(presentEntrySchema).max(MAX_SCENE_PRESENT).optional(),
  spatialRelations: text(TEXT_LIMITS.spatialRelations).optional(),
  characterProfiles: z.array(characterProfilePatchSchema).max(MAX_SCENE_PROFILES).optional(),
  goals: z.array(goalPatchSchema).max(MAX_SCENE_GOALS * 2).optional(),
  relationshipAndTone: relationshipAndTonePatchSchema.optional(),
  notes: z.array(text(TEXT_LIMITS.note)).max(100).optional(),
  removePresentNames: z.array(text(TEXT_LIMITS.presentName)).max(MAX_SCENE_PRESENT).optional(),
  removeGoalTitles: z.array(text(TEXT_LIMITS.goalTitle)).max(MAX_SCENE_GOALS).optional(),
  appendNotes: z.array(text(TEXT_LIMITS.note)).max(20).optional(),
  removeNotes: z.array(text(TEXT_LIMITS.note)).max(20).optional(),
  changeFlags: sceneChangeFlagsPatchSchema.optional(),
});

export type SceneLedgerPatch = z.infer<typeof sceneLedgerPatchSchema>;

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

/** 目标超限时优先清理已完成的旧目标，仍超限再从最早的活跃目标开始清理。 */
function capGoals(goals: SceneGoalValue[]): SceneGoalValue[] {
  if (goals.length <= MAX_SCENE_GOALS) {
    return goals;
  }
  const kept = goals.slice();
  for (let index = kept.length - 1; index >= 0 && kept.length > MAX_SCENE_GOALS; ) {
    if (kept[index]?.status === "completed") {
      kept.splice(index, 1);
    }
    index -= 1;
  }
  while (kept.length > MAX_SCENE_GOALS) {
    kept.shift();
  }
  return kept;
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
export function mergeSceneLedgerPatch(
  previous: WindowSceneState,
  patch: SceneLedgerPatch,
): { state: WindowSceneState; changeFlags: SceneChangeFlags } {
  const next: WindowSceneState = {
    timeAndScene: { ...previous.timeAndScene },
    present: previous.present.map((entry) => ({ ...entry })),
    spatialRelations: previous.spatialRelations,
    characterProfiles: previous.characterProfiles.map((profile) => ({ ...profile })),
    goals: previous.goals.map((goal) => ({ ...goal })),
    relationshipAndTone: { ...previous.relationshipAndTone },
    // 用户锁定区只读：显式复制，绝不使用补丁中的任何内容。
    userLocked: {
      windowRules: [...previous.userLocked.windowRules],
      protagonistAppearance: previous.userLocked.protagonistAppearance,
    },
    notes: [...previous.notes],
  };

  if (patch.timeAndScene !== undefined) {
    mergeDefined(next.timeAndScene, patch.timeAndScene);
  }
  if (patch.spatialRelations !== undefined) {
    next.spatialRelations = patch.spatialRelations;
  }
  if (patch.relationshipAndTone !== undefined) {
    mergeDefined(next.relationshipAndTone, patch.relationshipAndTone);
  }

  if (patch.present !== undefined) {
    next.present = patch.present.map((entry) => ({ ...entry }));
  }
  if (patch.removePresentNames !== undefined && patch.removePresentNames.length > 0) {
    const removed = new Set(patch.removePresentNames.map((name) => name.trim()));
    next.present = next.present.filter((entry) => !removed.has(entry.name));
  }

  if (patch.characterProfiles !== undefined) {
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

  if (patch.goals !== undefined) {
    next.goals = dedupeGoals(
      patch.goals.map((goal) => ({
        title: goal.title,
        progress: goal.progress ?? "",
        status: goal.status ?? "active",
      })),
    );
  }
  if (patch.removeGoalTitles !== undefined && patch.removeGoalTitles.length > 0) {
    const removed = new Set(patch.removeGoalTitles.map((title) => title.trim()));
    next.goals = next.goals.filter((goal) => !removed.has(goal.title));
  }
  next.goals = capGoals(next.goals);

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

  const changeFlags = computeChangeFlags(previous, next, patch.changeFlags);

  return { state: next, changeFlags };
}

/** 除时钟模式与用户锁定区外，其余板块均无实质内容即视为空账本。 */
export function isSceneLedgerEmpty(state: WindowSceneState): boolean {
  const scene = state.timeAndScene;
  return (
    state.present.length === 0 &&
    state.characterProfiles.length === 0 &&
    state.goals.length === 0 &&
    state.notes.length === 0 &&
    !hasContent(state.spatialRelations) &&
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
 * 从账本提取可用于世界书触发的线索：地点、子地点、在场非主角人物与活跃目标标题。
 * 去重后返回，供后续世界书匹配复用。
 */
export function extractWorldbookCluesFromScene(
  state: WindowSceneState,
): string[] {
  const clues: string[] = [];
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !clues.includes(trimmed)) clues.push(trimmed);
  };
  push(state.timeAndScene.location);
  push(state.timeAndScene.subLocation);
  for (const entry of state.present) {
    if (entry.kind !== "protagonist") push(entry.name);
  }
  for (const goal of state.goals) {
    if (goal.status === "active") push(goal.title);
  }
  return clues;
}

const PRESENT_KIND_LABEL: Record<ScenePresentKind, string> = {
  role: "AI 角色",
  protagonist: "主角",
  npc: "配角",
};

function joinParts(parts: readonly (string | undefined)[]): string {
  return parts.map((part) => part?.trim() ?? "").filter((part) => part.length > 0).join("，");
}

function formatPresentEntry(entry: WindowSceneState["present"][number]): string {
  const details = joinParts([
    entry.position,
    entry.action,
    entry.holding.length > 0 ? `手持${entry.holding}` : "",
    entry.appearanceDelta,
    entry.mood.length > 0 ? `情绪：${entry.mood}` : "",
    entry.subtext.length > 0 ? `潜台词：${entry.subtext}` : "",
  ]);
  return details.length > 0
    ? `${entry.name}（${PRESENT_KIND_LABEL[entry.kind]}）：${details}`
    : `${entry.name}（${PRESENT_KIND_LABEL[entry.kind]}）`;
}

function formatProfile(profile: WindowSceneState["characterProfiles"][number]): string {
  const head =
    profile.status === "present"
      ? `${profile.name}（在场）`
      : `${profile.name}（离场${profile.offscreenLocation.length > 0 ? `，位于${profile.offscreenLocation}` : ""}）`;
  const body = joinParts([
    profile.appearance,
    profile.clothing,
    profile.offscreenActivity,
    profile.knowledgeBoundary.length > 0 ? `知情边界：${profile.knowledgeBoundary}` : "",
  ]);
  return body.length > 0 ? `${head}：${body}` : head;
}

function formatGoal(goal: WindowSceneState["goals"][number]): string {
  const status = goal.status === "completed" ? "已完成" : "进行中";
  return `${goal.title}（${status}${goal.progress.length > 0 ? `：${goal.progress}` : ""}）`;
}

/**
 * 紧凑中文格式化，供对话 Layer 4 注入；空区块直接跳过。
 */
export function formatSceneStateForPrompt(state: WindowSceneState): string {
  const lines: string[] = [];
  const scene = state.timeAndScene;
  const sceneParts = joinParts([
    scene.clockMode === "story" ? `剧情时间：${scene.storyTime}` : scene.storyTime.length > 0 ? `时间：${scene.storyTime}` : "",
    scene.location,
    scene.subLocation,
    scene.weather.length > 0 ? `天气：${scene.weather}` : "",
    scene.lightingAndEnv,
    scene.fixedAppearance.length > 0 ? `固定样貌：${scene.fixedAppearance}` : "",
  ]);
  if (sceneParts.length > 0) lines.push(`【时空与场景】${sceneParts}`);
  if (state.present.length > 0) {
    lines.push(`【在场人物】${state.present.map(formatPresentEntry).join("；")}`);
  }
  if (hasContent(state.spatialRelations)) {
    lines.push(`【空间关系】${state.spatialRelations}`);
  }
  if (state.characterProfiles.length > 0) {
    lines.push(`【人物档案】${state.characterProfiles.map(formatProfile).join("；")}`);
  }
  if (state.goals.length > 0) {
    lines.push(`【目标账本】${state.goals.map(formatGoal).join("；")}`);
  }
  const tone = joinParts([
    state.relationshipAndTone.tone,
    state.relationshipAndTone.relationshipDynamics,
  ]);
  if (tone.length > 0) lines.push(`【关系与基调】${tone}`);
  const locked = joinParts([
    state.userLocked.windowRules.length > 0
      ? `窗口规则：${state.userLocked.windowRules.join("；")}`
      : "",
    state.userLocked.protagonistAppearance.length > 0
      ? `主角外观：${state.userLocked.protagonistAppearance}`
      : "",
  ]);
  if (locked.length > 0) lines.push(`【用户锁定】${locked}`);
  if (state.notes.length > 0) {
    lines.push(`【便签】${state.notes.join("；")}`);
  }
  return lines.join("\n");
}
