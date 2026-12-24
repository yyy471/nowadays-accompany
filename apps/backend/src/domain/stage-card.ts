import { z } from "zod";
import { AppError } from "./errors.js";

/** Nowadays 统一规范多阶段角色卡协议标识（DL-235 / DL-236）。 */
export const STAGE_CARD_BUNDLE_SPEC = "nowadays.stage-card-bundle/v1" as const;
export const MAX_STAGE_CARD_COUNT = 20;
export const MAX_STAGE_EVENTS = 16;
export const MAX_STAGE_CARD_TOTAL_CHARS = 400_000;

export interface StageTransitionRule {
  toStageId: string;
  /** 进入该阶段必须已经发生的明确剧情/世界/关系事实 */
  trigger: string;
  /** 易混淆但不得触发切换的排除情形（可选） */
  exclude?: string | undefined;
  evidenceMode?: "event" | "progressive" | undefined;
  actorScope?: "user" | "role" | "mutual" | undefined;
  minimumDistinctEvents?: number | undefined;
}

export interface StageExampleItem {
  /** 独立于原始问答的人物取舍，不能作为经历或流转证据。 */
  reaction?: string | undefined;
  title?: string | undefined;
  category?: string | undefined;
  user: string;
  assistant: string;
  turns?: Array<{ speaker: "user" | "assistant"; content: string }> | undefined;
}

export interface StageExtraSection {
  title: string;
  content: string;
}

export interface StageCardItem {
  stageId: string;
  order: number;
  title: string;
  pov?: "auto" | "first_person" | "third_person" | undefined;
  /** 渠道中立核（进 Block 0 coreStable） */
  profile: string;
  appearance?: string | undefined;
  behavior?: string | undefined;
  boundary?: string | undefined;
  extraSections?: StageExtraSection[] | undefined;
  /** 现场演出层（仅 scene 渠道进 Block 1 sessionStable） */
  style?: string | undefined;
  phoneVoiceHint?: string | undefined;
  examples: StageExampleItem[];
  /** 标准流转表（进 Layer 4 可达简目 + 1.B 复核器，绝不重复塞入 Block 0） */
  transitions: StageTransitionRule[];
  terminalNote?: string | undefined;
  authorNotes?: string | undefined;
}

export interface StageCardGreeting {
  id: string;
  title: string;
  content: string;
  stageId?: string | undefined;
}

export interface NowadaysStageCardSet {
  spec: typeof STAGE_CARD_BUNDLE_SPEC;
  name: string;
  englishName?: string | undefined;
  bio?: string | undefined;
  defaultStageId: string;
  defaultPov?: "auto" | "first_person" | "third_person" | undefined;
  stages: StageCardItem[];
  greetings: StageCardGreeting[];
}

export interface StageProgressSummary {
  stageId: string;
  order: number;
  title: string;
}

const stageIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/, "阶段 ID 只允许字母、数字、下划线、点或连字符");

const povSchema = z.enum(["auto", "first_person", "third_person"]);

export const stageTransitionRuleSchema = z.object({
  toStageId: stageIdSchema,
  trigger: z.string().trim().min(1).max(8_000),
  exclude: z.string().trim().min(1).max(8_000).optional(),
  evidenceMode: z.enum(["event", "progressive"]).optional(),
  actorScope: z.enum(["user", "role", "mutual"]).optional(),
  minimumDistinctEvents: z.number().int().min(1).max(MAX_STAGE_EVENTS).optional(),
});

export const stageExampleItemSchema = z.object({
  reaction: z.string().trim().min(1).max(140).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().min(1).max(120).optional(),
  user: z.string().max(20_000),
  assistant: z.string().max(40_000),
  turns: z.array(z.object({
    speaker: z.enum(["user", "assistant"]),
    content: z.string().min(1).max(40_000),
  })).min(1).max(200).optional(),
}).refine((value) => value.turns
  ? value.user === "" && value.assistant === ""
  : value.user.length > 0 && value.assistant.length > 0,
{ message: "示例须包含传统问答或有序原文轮次" });

export const stageExtraSectionSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(100_000),
});

export const stageCardItemSchema = z.object({
  stageId: stageIdSchema,
  order: z.number().int().min(1).max(MAX_STAGE_CARD_COUNT * 10),
  title: z.string().trim().min(1).max(200),
  pov: povSchema.optional(),
  profile: z.string().max(200_000),
  appearance: z.string().max(100_000).optional(),
  behavior: z.string().max(150_000).optional(),
  boundary: z.string().max(100_000).optional(),
  extraSections: z.array(stageExtraSectionSchema).max(64).optional(),
  style: z.string().max(100_000).optional(),
  phoneVoiceHint: z.string().trim().min(1).max(2_000).optional(),
  examples: z.array(stageExampleItemSchema).max(80).default([]),
  transitions: z.array(stageTransitionRuleSchema).max(20).default([]),
  terminalNote: z.string().trim().min(1).max(4_000).optional(),
  authorNotes: z.string().max(40_000).optional(),
});

export const stageCardGreetingSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(80_000),
  stageId: stageIdSchema.optional(),
});

export function measureStageCardTotalChars(set: {
  name: string;
  englishName?: string | undefined;
  bio?: string | undefined;
  stages: readonly StageCardItem[];
  greetings: readonly StageCardGreeting[];
}): number {
  let total = set.name.length + (set.englishName?.length ?? 0) + (set.bio?.length ?? 0);
  for (const stage of set.stages) {
    total +=
      stage.stageId.length +
      stage.title.length +
      stage.profile.length +
      (stage.appearance?.length ?? 0) +
      (stage.behavior?.length ?? 0) +
      (stage.boundary?.length ?? 0) +
      (stage.style?.length ?? 0) +
      (stage.phoneVoiceHint?.length ?? 0) +
      (stage.terminalNote?.length ?? 0) +
      (stage.authorNotes?.length ?? 0);
    for (const extra of stage.extraSections ?? []) {
      total += extra.title.length + extra.content.length;
    }
    for (const ex of stage.examples) {
      total += (ex.reaction?.length ?? 0) + (ex.title?.length ?? 0) + (ex.category?.length ?? 0) + ex.user.length + ex.assistant.length;
      for (const turn of ex.turns ?? []) total += turn.content.length;
    }
    for (const tr of stage.transitions) {
      total += tr.toStageId.length + tr.trigger.length + (tr.exclude?.length ?? 0);
    }
  }
  for (const g of set.greetings) {
    total += g.id.length + g.title.length + g.content.length;
  }
  return total;
}

const buildStageCardSetSchema = (allowExternalTransitions: boolean) => z
  .object({
    spec: z.literal(STAGE_CARD_BUNDLE_SPEC),
    name: z.string().trim().min(1).max(200),
    englishName: z.string().trim().min(1).max(160).optional(),
    bio: z.string().trim().max(4_000).optional(),
    defaultStageId: stageIdSchema,
    defaultPov: povSchema.optional(),
    stages: z.array(stageCardItemSchema).min(1).max(MAX_STAGE_CARD_COUNT),
    greetings: z.array(stageCardGreetingSchema).max(40).default([]),
  })
  .superRefine((val, ctx) => {
    const idSet = new Set<string>();
    for (let i = 0; i < val.stages.length; i += 1) {
      const stage = val.stages[i]!;
      if (idSet.has(stage.stageId)) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", i, "stageId"],
          message: `阶段标识重复：${stage.stageId}`,
        });
      }
      idSet.add(stage.stageId);
    }
    if (!idSet.has(val.defaultStageId)) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultStageId"],
        message: `defaultStageId 指向了不存在的阶段：${val.defaultStageId}`,
      });
    }
    for (let i = 0; i < val.stages.length; i += 1) {
      const stage = val.stages[i]!;
      for (let j = 0; j < stage.transitions.length; j += 1) {
        const rule = stage.transitions[j]!;
        if (rule.toStageId === stage.stageId) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", i, "transitions", j, "toStageId"],
            message: `阶段 ${stage.stageId} 的流转目标禁止指向自身`,
          });
        } else if (!allowExternalTransitions && !idSet.has(rule.toStageId)) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", i, "transitions", j, "toStageId"],
            message: `阶段 ${stage.stageId} 的流转目标 ${rule.toStageId} 不存在`,
          });
        }
      }
    }
    for (let i = 0; i < val.greetings.length; i += 1) {
      const g = val.greetings[i]!;
      if (g.stageId !== undefined && !idSet.has(g.stageId)) {
        ctx.addIssue({
          code: "custom",
          path: ["greetings", i, "stageId"],
          message: `开场白 ${g.title} 绑定了不存在的阶段：${g.stageId}`,
        });
      }
    }
    const totalChars = measureStageCardTotalChars(val);
    if (totalChars > MAX_STAGE_CARD_TOTAL_CHARS) {
      ctx.addIssue({
        code: "custom",
        path: ["stages"],
        message: `阶段卡总字符数（${totalChars}）超过上限 ${MAX_STAGE_CARD_TOTAL_CHARS}`,
      });
    }
  });

export const nowadaysStageCardSetSchema = buildStageCardSetSchema(false);
const stageAppendSourceSchema = buildStageCardSetSchema(true);

/**
 * 校验并解析规范多阶段角色卡，不合法时抛出带明确中文原因的 `STAGE_CARD_INVALID`。
 */
export function parseNowadaysStageCardSet(raw: unknown, options: { allowExternalTransitions?: boolean } = {}): NowadaysStageCardSet {
  const parsed = (options.allowExternalTransitions ? stageAppendSourceSchema : nowadaysStageCardSetSchema).safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path?.length ? `（${issue.path.join(".")}）` : "";
    throw new AppError(
      400,
      "STAGE_CARD_INVALID",
      `角色阶段卡规范校验失败${where}：${issue?.message ?? "格式不合法"}`,
    );
  }
  return parsed.data as NowadaysStageCardSet;
}

/**
 * 从角色 `definitionPayload` 中读取已校验的多阶段卡；若不含或非当前规范则返回 `null`。
 */
export function readStageCardSetFromPayload(
  payload: Record<string, unknown> | null | undefined,
): NowadaysStageCardSet | null {
  if (!payload || typeof payload !== "object") return null;
  const candidate = payload.stageCardSet;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const parsed = nowadaysStageCardSetSchema.safeParse(candidate);
  return parsed.success ? (parsed.data as NowadaysStageCardSet) : null;
}

/**
 * 安全阶段解析与热回退：窗口阶段为空或指向已被删除/改名的旧 stageId 时，自动回退至 defaultStageId，绝不抛错。
 */
export function resolveActiveStage(
  stageCardSet: NowadaysStageCardSet,
  progression?: { currentStageId?: string | null } | null,
): StageCardItem {
  const ordered = [...stageCardSet.stages].sort((a, b) => a.order - b.order);
  const requestedId = progression?.currentStageId?.trim();
  if (requestedId) {
    const found = ordered.find((s) => s.stageId === requestedId);
    if (found) return found;
  }
  const def = ordered.find((s) => s.stageId === stageCardSet.defaultStageId);
  return def ?? ordered[0]!;
}

/** 是否为多阶段角色卡（超过 1 个阶段时在 chat 模式下也启用阶段流转链路）。 */
export function isMultiStageCardSet(set: NowadaysStageCardSet | null | undefined): boolean {
  return (set?.stages.length ?? 0) > 1;
}

/** 构造前端舞台与场景面板用的轻量阶段目录（绝不含各阶段正文）。 */
export function summarizeStageCardCatalog(set: NowadaysStageCardSet | null): {
  defaultStageId: string;
  stages: StageProgressSummary[];
} | null {
  if (!set) return null;
  return {
    defaultStageId: set.defaultStageId,
    stages: [...set.stages]
      .sort((a, b) => a.order - b.order)
      .map((s) => ({ stageId: s.stageId, order: s.order, title: s.title })),
  };
}

/**
 * 从多阶段角色卡提取可读文本摘要写入 `roles.definition_text`（供关系页列表展示及传统搜索兜底，绝不删改作者原意）。
 */
export function buildStageCardSummaryText(set: NowadaysStageCardSet): string {
  const ordered = [...set.stages].sort((a, b) => a.order - b.order);
  const defaultStage = ordered.find((s) => s.stageId === set.defaultStageId) ?? ordered[0]!;
  const lines: string[] = [set.name + (set.englishName ? ` (${set.englishName})` : "")];
  if (set.bio?.trim()) {
    lines.push(set.bio.trim());
  }
  if (ordered.length > 1) {
    lines.push(`包含阶段（共 ${ordered.length} 阶段）：${ordered.map((s) => s.title).join(" → ")}`);
  }
  const profileBody = defaultStage.profile.trim();
  if (profileBody.length > 0) {
    lines.push(profileBody);
  }
  return lines.join("\n\n");
}
