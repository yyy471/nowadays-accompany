import { reasoningLevels } from "./reasoning.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "./errors.js";
import { writingSelection, type WritingSelection } from "./writing-style.js";
import { renderPromptMacros, stripPromptComments, type PromptMacroContext } from "./prompt-macros.js";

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

export const SCENE_REPLY_FORMAT_PROMPT_TEXT =
  "现场回复采用外部可见的客观白描。人物实际说出口的话用中文双引号“...”括住，可见动作和环境用单星号 *...* 标出，旁白人称与角色卡设定或示例保持一致。不要用括号夹带动作，也不要在公开正文展开角色内心独白。";

/** 故事模式叙述指令（与前端详情小窗共用唯一文案源）。 */
export const STORY_MODE_PROMPT_TEXT =
  "当前是故事模式。以小说叙述从本幕已经走到的时刻接下去，让时间随眼前的事自然流逝。提及别的日子、商量以后的事都不等于换场。优先遵循用户本轮的节奏与篇幅要求。";

/** 故事模式空输入自动推进叙述指令。 */
export const STORY_AUTO_CONTINUE_PROMPT_TEXT =
  "当前是故事模式自动推进。本轮没有新的玩家发言，沿用这一幕的节奏。可以接着写人物自己的行动或周围的变化。玩家还没拿定主意的事可以空着，不替玩家行动、答应或选择，也不必再问一遍。";

/** 防穿帮与防复读约束（正向措辞，共 5 条可组合子守则）。 */
export const CONSISTENCY_GUARDRAIL_TITLE = "防穿帮与防复读约束";
export const CONSISTENCY_GUARDRAIL_SUMMARY =
  "按启用的子守则维持剧情一致性。反全知和防复读也适用于未开启场景分组的普通对话。";
export const CONSISTENCY_GUARDRAIL_INTRO =
  "本轮已启用场景一致性约束。以角色卡明确设定、当前情节和作者明确要求的文风、动作格式为准，其余写法遵循已开启的守则：";
export const CONSISTENCY_GUARDRAIL_RULES: readonly string[] = [
  "1. 空间与物理连续性：承接上一轮的位置、接触、手持物、冷暖与风雨；人物移动、拿放物品都要有过程，不得瞬移或凭空换手。",
  "2. 反全知与信息差：用户在问一个已经存在、可核实的名称、营业安排、标识、规则或旧事时，依据当前角色实际见闻、明确设定或可获证据回答；缺依据就让角色自然地承认不清楚、问在场的人，或提议一起看告示和核实。可以即兴描写此刻发生的新动作或用户明确让你创作的新环境，却不要把未建立的具体事实、熟悉路线或个人回忆写成早已知道。角色只可表达自己的想法；他人内心由本人表达，观察只写可见行为，推测保持为推测。",
  "3. 鲜活表达与口吻保持：用角色自己的口吻直接接住新话题。已有的位置、接触或姿态可自然持续，有真实变化时才特意写动作或切换差分；同一动作、身体细节与话尾不用反复描写，也别换近义词再演一遍。日常问答和小决定可以只写台词；按作者明确要求安排文风和动作节拍。",
  "4. 情绪内驱与推进感：用角色自己的语气、用词或确有变化的动作表达情绪；情绪与推进也可以体现在一句回应或一个决定里。",
  "5. 着装暴露与阶段边界连续性：严格延续当前在身着装、掀开位移或裸露状态，未经明确穿回整理不得自行恢复整齐衣着；严格贴合当前阶段定位与权限边界回应。",
];

export const presetPromptChannelScopeSchema = z.enum(["scene", "all", "phone"]);
export type PresetPromptChannelScope = z.infer<typeof presetPromptChannelScopeSchema>;

export const narrationPovSchema = z.enum(["auto", "first_person", "third_person"]);
export type NarrationPov = z.infer<typeof narrationPovSchema>;

export const interiorityModeSchema = z.enum(["subtext_only", "allow_inline"]);
export type InteriorityMode = z.infer<typeof interiorityModeSchema>;

export const modelSamplingParamsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  frequencyPenalty: z.number().min(-2).max(2).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  reasoningEffort: z.enum(["default", ...reasoningLevels]).optional(),
}).strict();

export const replyPacingSchema = z.enum(["auto", "concise", "balanced", "rich"]);
export type ReplyPacing = z.infer<typeof replyPacingSchema>;

export function buildReplyPacingInstruction(
  mode: "chat" | "story", pacing: ReplyPacing, hasAuthorStyle: boolean, speechOnly = false,
): string {
  if (pacing === "auto" && hasAuthorStyle) return "依照当前角色卡作者的叙事风格与示例节拍安排篇幅和段落。";
  if (speechOnly && pacing !== "auto") {
    if (pacing === "rich") return "只用人物说出口的话充分展开本轮内容，保留自己的语气和节奏。";
    return pacing === "concise" ? "用一两句台词回应。" : "用一段自然对白接住眼前的话。";
  }
  if (pacing === "concise") {
    return mode === "story"
      ? "用一个紧凑短段完成当前情节节拍，集中写必要的对白或动作。"
      : "直接回应眼前的话，一两句自然表达即可，意思说完就停。";
  }
  if (pacing === "rich") {
    return mode === "story"
      ? "用数段连贯叙述展开当前情节，铺开对白、动作与可感的环境细节，推进一个完整情节节拍。"
      : "围绕眼前情境写出多拍互动，充分展开神态、动作细节与对话层次。";
  }
  if (pacing === "balanced") {
    return mode === "story"
      ? "用两三个紧凑段落推进一个情节变化，让对白和必要的动作相互承接。"
      : "用一个自然短段回应，加入贴合情境的一两处动作或语气细节。";
  }
  return mode === "story"
    ? "随情节安排详略。寻常的过程可以一笔带过，人物在意的片刻不妨多停一停。"
    : "按日常交流的自然篇幅直接回应眼前的话。";
}

export const guardrailRulesPatchSchema = z.object({
  spatialContinuity: z.boolean().optional(),
  antiOmniscience: z.boolean().optional(),
  antiRepetition: z.boolean().optional(),
  emotionalDrive: z.boolean().optional(),
  attireAndStageBoundary: z.boolean().optional(),
}).strict();

export const guardrailRulesConfigSchema = guardrailRulesPatchSchema.extend({
  spatialContinuity: z.boolean().default(true),
  antiOmniscience: z.boolean().default(true),
  antiRepetition: z.boolean().default(true),
  emotionalDrive: z.boolean().default(true),
  attireAndStageBoundary: z.boolean().default(true),
});
export type GuardrailRulesConfig = z.infer<typeof guardrailRulesConfigSchema>;

export function defaultGuardrailRulesConfig(): GuardrailRulesConfig {
  return {
    spatialContinuity: true,
    antiOmniscience: true,
    antiRepetition: true,
    emotionalDrive: true,
    attireAndStageBoundary: true,
  };
}

/** 按用途投影当前开启的守则。复核只检查已经发生的事实，不指挥下一句写法。 */
export function selectGuardrailRules(
  rules: GuardrailRulesConfig = defaultGuardrailRulesConfig(),
  scope: "scene" | "conversation" | "verification" = "scene",
): string[] {
  const active: string[] = [];
  if (scope === "verification") {
    if (rules.spatialContinuity) active.push("检查空间、接触与物品移动的连续性。");
    if (rules.antiOmniscience) active.push("按各人实际见闻核对信息来源，推测不能证明他人所想或已发生的结果。");
    if (rules.attireAndStageBoundary) active.push("核对着装变化、当前阶段定位与权限边界。");
    return active;
  }
  const scene = scope === "scene";
  if (scene && rules.spatialContinuity) active.push(CONSISTENCY_GUARDRAIL_RULES[0]!);
  if (rules.antiOmniscience) active.push(CONSISTENCY_GUARDRAIL_RULES[1]!);
  if (rules.antiRepetition) active.push(CONSISTENCY_GUARDRAIL_RULES[2]!);
  if (scene && rules.emotionalDrive) active.push(CONSISTENCY_GUARDRAIL_RULES[3]!);
  if (scene && rules.attireAndStageBoundary) active.push(CONSISTENCY_GUARDRAIL_RULES[4]!);
  return active;
}

/** 按渠道过滤静态提示条目（B-09）："scene" 仅面对面，"phone" 仅手机，"all" 全渠道生效；缺省视为 "scene"。 */
export function filterPresetItemsByChannel<T extends { channelScope?: PresetPromptChannelScope | undefined }>(
  items: readonly T[],
  channel: "scene" | "phone",
): T[] {
  return items.filter((item) => {
    const scope = item.channelScope ?? "scene";
    return scope === "all" || scope === channel;
  });
}

/** 只解释作者的风格栏。现场正文、收束节奏和提醒共用同一份表达范围。 */
export function resolveSceneExpression(style = "") {
  // 保留分段器本来支持的作者标记。只识别明确的全局用法，引用例句和条件规则仍按原卡理解。
  const clauses = style.split(/[。；！？\n]/u).filter(line =>
    !/短信|手机|线上|私信|微信|若|如果|仅在|只在|除非|当.{0,18}时|时(?:才|[，,：:]|用)|场合|例如|反例|示例|有时|可选|均可|任选|未必|不必|无需/u.test(line))
    .flatMap(line => line.split(/[，,]/u));
  const instructions = clauses.filter(line => !/禁止|别|勿|不|避免|严禁|无需|无须/u.test(line));
  const quotes = instructions
    .filter(line =>
      /(?:台词|说话|对白|对话).{0,12}(?:用|以)|(?:用|以).{0,15}(?:台词|对白|对话)/u.test(line))
    .flatMap(line => [line.includes("「」") && "「...」", line.includes("『』") && "『...』"].filter(Boolean));
  const quote = quotes.length && quotes.every(q => q === quotes[0]) ? quotes[0] : "中文双引号“...”";
  const speechOnly = instructions.some(line => /(?:只写|仅输出|只输出|只允许).{0,20}(?:台词|对白)/u.test(line)) &&
      clauses.some(line => /^(?:[-*※\s]*)(?:不写|禁止|不要|不得)(?:写|加入|添加|出现|输出)?(?:任何)?旁白[。*\s]*$/u.test(line));
  // 英文风格栏同样只接受无条件、独立成句的指令，不能拿场景中的一句对白充当全局设定。
  const english = style.split(/[.;\n]/u).map(s => s.trim()).filter(Boolean);
  const dialogue = /^(?:(?:speak|reply|write|respond|output)\s+(?:in\s+)?)?(?:only\s+(?:in\s+)?(?:dialogue|speech)|(?:dialogue|speech)\s+only)(,?\s+(?:without|no)\s+(?:narration|stage directions))?$/iu;
  const noDirections = english.some(line => /^(?:no|without)\s+(?:narration|stage directions)$/iu.test(line));
  const spoken = english.some(line => {
    const match = dialogue.exec(line);
    return !!match && (!!match[1] || noDirections);
  });
  return { quote, speechOnly: speechOnly || spoken };
}

/** 按视角与内心描写策略拼装现场客观白描指令，消除对第三人称角色卡的冲突。 */
export function buildSceneReplyFormatInstruction(options: {
  pooled?: boolean;
  sceneStyle?: string;
  expression?: ReturnType<typeof resolveSceneExpression>;
  narrationPov?: NarrationPov;
  interiority?: InteriorityMode;
  replyPacing?: ReplyPacing;
  dialogueMode?: "chat" | "story";
} = {}): string {
  const pov = options.narrationPov ?? "auto";
  const interiority = options.interiority ?? "subtext_only";
  const povClause =
    pov === "first_person"
      ? "采用第一人称（我）视角进行外部可见的客观白描"
      : pov === "third_person"
        ? "采用第三人称旁白视角进行外部可见的客观白描"
        : options.pooled ? "只写当前可见的变化，保持既定人称" : "采用外部可见的客观白描，旁白人称与角色卡设定或示例保持一致";
  const shortClause =
    options.dialogueMode === "chat" && (options.replyPacing === "concise" || (options.replyPacing ?? "auto") === "auto")
      ? options.pooled ? "简短对话可只保留台词。" : "若角色卡未规定动作拆拍节奏，简短对话可只保留台词。"
      : "";
  const interiorClause =
    interiority === "allow_inline"
      ? "不要用括号夹带动作，允许适量自然的内心感受穿插。"
      : "不要用括号夹带动作，也不要在公开正文展开角色内心独白。";
  const { quote, speechOnly } = options.expression ?? resolveSceneExpression(options.sceneStyle);
  if (speechOnly) {
    return "现场正文只写角色说出口的台词，用" + quote + "括住，不加旁白和动作。";
  }
  return `正文遵循角色卡明示的语言和表达范围。人物实际说出口的话用${quote}括住。允许旁白时才写动作和环境，用单星号 *...* 标出，${povClause}。${shortClause}${interiorClause}`;
}

export interface BuiltinSceneGroupDetail {
  key: BuiltinSceneGroupKey;
  label: string;
  summary: string;
  writable: boolean;
  fields: readonly string[];
  promptSample?: string;
}

export interface SystemDialoguePresetDetails {
  storyMode: {
    title: string;
    summary: string;
    promptText: string;
    autoContinuePromptText: string;
  };
  guardrails: {
    title: string;
    summary: string;
    intro: string;
    rules: readonly string[];
  };
  builtinGroups: Record<BuiltinSceneGroupKey, BuiltinSceneGroupDetail>;
}

export const BUILTIN_SCENE_GROUP_DETAILS: Record<
  BuiltinSceneGroupKey,
  BuiltinSceneGroupDetail
> = {
  time_and_scene: {
    key: "time_and_scene",
    label: BUILTIN_SCENE_GROUP_LABELS.time_and_scene,
    summary: "记录剧情/现实时间、地点与环境氛围，同时联动世界书与过场图构图。",
    writable: true,
    fields: ["clockMode（现实/剧情时钟）", "storyTime（剧情时间）", "location / subLocation（地点与分区）", "fixedAppearance（固定环境陈设）", "weather（天气）", "lightingAndEnv（光线氛围）"],
    promptSample: "{\"timeAndScene\":{\"storyTime\":\"傍晚\",\"location\":\"书房\",\"fixedAppearance\":\"靠窗有一张桌子\"}}",
  },
  present_and_spatial: {
    key: "present_and_spatial",
    label: BUILTIN_SCENE_GROUP_LABELS.present_and_spatial,
    summary: "按人物记录站位、动作、手持物和持续的造型变化，供后续对话与过场图沿用。",
    writable: true,
    fields: ["present / upsertPresent（姓名、身份、位置、动作、手持物品、情绪神态、潜台词）", "appearanceDelta（仍有效的外貌与穿着变化，省略沿用，空串恢复默认）", "removePresentNames（移除离场人）", "spatialRelations（人与物体的空间相对位置）", "contactPresence（face_to_face 面对面 / apart 分开 / unknown 未知，仅明确见面或分开时更新）"],
    promptSample: "{\"upsertPresent\":[{\"name\":\"角色名\",\"kind\":\"role\",\"position\":\"窗边\",\"holding\":\"咖啡杯\",\"appearanceDelta\":\"头发已扎成高马尾，已脱下开衫\"}],\"spatialRelations\":\"隔着书桌\"}",
  },
  character_profiles: {
    key: "character_profiles",
    label: BUILTIN_SCENE_GROUP_LABELS.character_profiles,
    summary: "记录主要/在场与离场角色的长期外貌、当前穿着、离场去向与信息未知边界，联动世界书与过场图。",
    writable: true,
    fields: ["name（姓名）", "status（在场 present / 离场 offscreen）", "appearance（长期外貌）", "clothing（当下衣着）", "offscreenLocation / offscreenActivity（离场去向）", "knowledgeBoundary（信息未知边界）"],
    promptSample: "{\"characterProfiles\":[{\"name\":\"配角名\",\"status\":\"offscreen\",\"offscreenLocation\":\"走廊\"}]}",
  },
  goals: {
    key: "goals",
    label: BUILTIN_SCENE_GROUP_LABELS.goals,
    summary: "追踪当前剧情目标、未解悬念与推进状态，支持按标题增量更新或标记完成。",
    writable: true,
    fields: ["goals / upsertGoals（标题、进展摘要、状态 active/completed）", "removeGoalTitles（移除目标）"],
    promptSample: "{\"upsertGoals\":[{\"title\":\"阅读来信\",\"status\":\"active\",\"progress\":\"刚拆开信封\"}]}",
  },
  relationship_and_tone: {
    key: "relationship_and_tone",
    label: BUILTIN_SCENE_GROUP_LABELS.relationship_and_tone,
    summary: "维护当下对话氛围基调与双方互动张力变化。",
    writable: true,
    fields: ["tone（氛围基调）", "relationshipDynamics（关系与互动动态）"],
    promptSample: "{\"relationshipAndTone\":{\"tone\":\"平静\"}}",
  },
  user_locked: {
    key: "user_locked",
    label: BUILTIN_SCENE_GROUP_LABELS.user_locked,
    summary: "用户在「对话情景 → 编辑」中锁定的永久规则与主角外观；模型绝对只读，不可改写。",
    writable: false,
    fields: ["windowRules（本窗永久规则，最多 20 条）", "protagonistAppearance（主角固定外观，可触发双人镜头锚定）"],
  },
  notes: {
    key: "notes",
    label: BUILTIN_SCENE_GROUP_LABELS.notes,
    summary: "记录不宜归入其他栏目的短期细节或物品备忘（最多保留最新 10 条）。",
    writable: true,
    fields: ["notes / appendNotes / removeNotes（便签列表，最多 10 条）"],
    promptSample: "{\"appendNotes\":[\"桌上还有一封未拆的信\"]}",
  },
};

export function buildSystemDialoguePresetDetails(): SystemDialoguePresetDetails {
  return {
    storyMode: {
      title: "故事模式",
      summary: "以小说式自然段落推进剧情，自动区隔旁白与引号对白，且与任意预设自由叠加；「空输入推进」可在不发送新台词时直接续写下一段。",
      promptText: STORY_MODE_PROMPT_TEXT,
      autoContinuePromptText: STORY_AUTO_CONTINUE_PROMPT_TEXT,
    },
    guardrails: {
      title: CONSISTENCY_GUARDRAIL_TITLE,
      summary: CONSISTENCY_GUARDRAIL_SUMMARY,
      intro: CONSISTENCY_GUARDRAIL_INTRO,
      rules: [...CONSISTENCY_GUARDRAIL_RULES],
    },
    builtinGroups: { ...BUILTIN_SCENE_GROUP_DETAILS },
  };
}

/** 避免自定义结构化字段与 `[[nd:scene]]` 内置根键发生歧义。 */
const RESERVED_CUSTOM_SCENE_KEYS = new Set([
  "timeAndScene",
  "roleAttire",
  "present",
  "upsertPresent",
  "spatialRelations",
  "contactPresence",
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
  "progression",
  "stageProposal",
]);

const CUSTOM_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/u;

const itemIdSchema = z.string().trim().min(1).max(160);
const titleSchema = z.string().trim().min(1).max(160);
const textSchema = z.string().trim().min(1).max(24_000);
const customValueKindSchema = z.enum(["text", "kv", "list"]);
export type CustomSceneValueKind = z.infer<typeof customValueKindSchema>;

export const dialoguePresetItemKindSchema = z.enum([
  "prompt",
  "recency",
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
  channelScope: presetPromptChannelScopeSchema.optional(),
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
  channelScope?: PresetPromptChannelScope;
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
  "recommended",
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
    (kind === "prompt" || kind === "recency") ? false : (parsed.showInDialogue ?? true);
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
    kind,
    text: parsed.text,
    enabled: parsed.enabled,
    showInDialogue: false,
    ...(parsed.channelScope === undefined ? {} : { channelScope: parsed.channelScope }),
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
  validateRecencyBudget(normalized);
  return normalized;
}

export const RECENCY_REMINDER_LIMIT = 400;

export function validateRecencyBudget(items: readonly DialoguePresetItem[]): void {
  const reminders = items.filter((item) => item.kind === "recency" && item.enabled);
  if (reminders.map((item) => stripPromptComments(item.text).trim()).filter(Boolean).join("\n").length > RECENCY_REMINDER_LIMIT) {
    throw new AppError(400, "DIALOGUE_PRESET_RECENCY_TOO_LONG", "已启用的临场提醒合计不能超过 400 字。");
  }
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
  warnings: z.array(skippedDetailSchema).max(400).optional(),
  defaultDialogueMode: z.enum(["chat", "story"]).optional(),
  defaultStoryAutoContinue: z.boolean().optional(),
  defaultGuardrailsEnabled: z.boolean().optional(),
  defaultBuiltinGroups: defaultBuiltinGroupsOverrideSchema,
  defaultSampling: modelSamplingParamsSchema.optional(),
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
    isBuiltin: preset.sourceKind === "recommended",
    itemCount: preset.items.length,
    sceneItemCount: preset.items.filter((item) => item.kind === "custom_scene" || item.kind === "tag_capture").length,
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
  writing: writingSelection.optional(),
  presetId: z.union([z.literal(SYSTEM_DIALOGUE_PRESET_ID), z.string().uuid()]),
  presetName: titleSchema.default(SYSTEM_DIALOGUE_PRESET_NAME),
  sourceKind: dialoguePresetSourceKindSchema.default("system"),
  templateVersion: z.number().int().min(1).default(1),
  version: z.number().int().min(1).default(1),
  dialogueMode: z.enum(["chat", "story"]).default("chat"),
  storyAutoContinue: z.boolean().default(false),
  guardrailsEnabled: z.boolean().default(true),
  narrationPov: narrationPovSchema.default("auto"),
  interiority: interiorityModeSchema.default("subtext_only"),
  replyPacing: replyPacingSchema.default("auto"),
  stripThinkingTags: z.boolean().default(true),
  sampling: modelSamplingParamsSchema.optional(),
  guardrailRules: guardrailRulesConfigSchema.default(() => defaultGuardrailRulesConfig()),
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
    narrationPov?: NarrationPov;
    interiority?: InteriorityMode;
    replyPacing?: ReplyPacing;
    stripThinkingTags?: boolean;
    guardrailRules?: GuardrailRulesConfig;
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
    narrationPov: overrides?.narrationPov ?? "auto",
    interiority: overrides?.interiority ?? "subtext_only",
    replyPacing: overrides?.replyPacing ?? "auto",
    stripThinkingTags: overrides?.stripThinkingTags ?? true,
    guardrailRules: overrides?.guardrailRules ? { ...overrides.guardrailRules } : defaultGuardrailRulesConfig(),
    builtinGroupsFollowMode: followMode,
    builtinGroups: groups,
    presetSnapshot: null,
    itemOverrides: [],
    migratedFromMixedWindows: false,
    updatedAt: now,
  };
}

export function defaultStageCardDialoguePresetConfig(now = ""): RoleDialoguePresetConfig {
  const config = createDefaultRoleDialoguePresetConfig(now);
  config.builtinGroupsFollowMode = false;
  for (const key of ["time_and_scene", "present_and_spatial", "character_profiles", "goals", "relationship_and_tone"] as const) {
    config.builtinGroups[key].enabled = true;
  }
  return config;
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
  channelScope: PresetPromptChannelScope;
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
  writing?: WritingSelection;
  presetId: string;
  presetName: string;
  version: number;
  dialogueMode: "chat" | "story";
  storyAutoContinue: boolean;
  guardrailsEnabled: boolean;
  narrationPov: NarrationPov;
  interiority: InteriorityMode;
  replyPacing: ReplyPacing;
  stripThinkingTags: boolean;
  guardrailRules: GuardrailRulesConfig;
  builtinGroups: RoleBuiltinGroupsConfig;
  enabledBuiltinGroups: ReadonlySet<BuiltinSceneGroupKey>;
  visibleBuiltinGroups: ReadonlySet<BuiltinSceneGroupKey>;
  hasAnyEnabledBuiltinGroup: boolean;
  hasAnyWritableBuiltinGroup: boolean;
  promptItems: readonly ResolvedPromptPresetItem[];
  recencyItems: readonly ResolvedPromptPresetItem[];
  sampling?: z.infer<typeof modelSamplingParamsSchema>;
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
            item.kind === "prompt" || item.kind === "recency"
              ? false
              : (ov?.showInDialogue ?? item.showInDialogue);
          return {
            ...item,
            enabled,
            showInDialogue,
          };
        });

  const promptItems: ResolvedPromptPresetItem[] = [];
  const recencyItems: ResolvedPromptPresetItem[] = [];
  const customSceneItems: ResolvedCustomSceneItem[] = [];
  const tagCaptureItems: ResolvedTagCaptureItem[] = [];
  const allowedCustomSchemas = new Map<string, CustomSceneFieldSchema>();
  const visibleCustomKeys = new Set<string>();
  const visibleCaptureIds = new Set<string>();
  const captureSpecs: Array<{ itemId: string; open: string; close: string }> = [];

  for (const item of effectiveItems) {
    if (!item.enabled) continue;
    if (item.kind === "prompt" || item.kind === "recency") {
      (item.kind === "recency" ? recencyItems : promptItems).push({
        id: item.id,
        title: item.title,
        text: item.text,
        channelScope: item.channelScope ?? "scene",
      });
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
      // 旧预设可继续读取，但保留协议不能同时注册为自定义捕获。
      if (/nd-continuity/iu.test(item.captureTags.open + item.captureTags.close)) continue;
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
    ...(config.writing && { writing: config.writing }),
    presetName: snapshot?.name ?? config.presetName,
    version: config.version,
    dialogueMode: config.dialogueMode,
    storyAutoContinue: config.storyAutoContinue,
    guardrailsEnabled: config.guardrailsEnabled,
    narrationPov: config.narrationPov,
    interiority: config.interiority,
    replyPacing: config.replyPacing,
    stripThinkingTags: config.stripThinkingTags,
    guardrailRules: { ...config.guardrailRules },
    builtinGroups: effectiveBuiltinGroups,
    enabledBuiltinGroups,
    visibleBuiltinGroups,
    hasAnyEnabledBuiltinGroup,
    hasAnyWritableBuiltinGroup,
    promptItems,
    recencyItems,
    ...(config.sampling === undefined ? {} : { sampling: config.sampling }),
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
  defaultSampling: modelSamplingParamsSchema.optional(),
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
    ...(parsed.defaultSampling === undefined ? {} : { defaultSampling: parsed.defaultSampling }),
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
  defaultSampling: modelSamplingParamsSchema.optional(),
});

const orderEntry = z.object({ identifier: itemIdSchema, enabled: z.boolean() });
const tavernPreset = z.object({
  temperature: z.unknown().optional(),
  top_p: z.unknown().optional(),
  frequency_penalty: z.unknown().optional(),
  presence_penalty: z.unknown().optional(),
  prompts: z
    .array(
      z.object({
        identifier: itemIdSchema,
        name: titleSchema.optional(),
        content: z.string().max(24_000).optional(),
        marker: z.boolean().optional(),
        role: z.string().optional(),
        injection_position: z.number().optional(),
        injection_depth: z.number().optional(),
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
      ...(nativeV2.data.defaultSampling === undefined ? {} : { defaultSampling: nativeV2.data.defaultSampling }),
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
  const warnings: Array<{ title: string; reason: string }> = [];
  let recencyLength = 0;
  for (const [id, enabled] of ordered) {
    const prompt = byId.get(id);
    if (!prompt) continue;
    const label = prompt.name ?? id;
    const content = stripPromptComments(prompt.content ?? "").trim();
    const position = prompt.injection_position ?? 0;
    const depth = prompt.injection_depth;
    const recency = position === 1 && depth !== undefined && Number.isInteger(depth) && depth >= 0 && depth <= 4;
    const unsupportedMacro = /\{\{/u.test(
      (content ?? "").replace(/\{\{\s*(?:char|user|date|today|time|weekday)\s*\}\}/giu, ""),
    );
    let skipReason: string | null = null;
    if (prompt.marker) skipReason = "酒馆占位标记条目";
    else if (prompt.role !== undefined && prompt.role !== "system") {
      skipReason = `非 system 角色类型（${prompt.role}）`;
    } else if (position !== 0 && !recency) {
      skipReason = "深度注入超出受支持的 @D0～@D4 范围";
    } else if (recency && content.length > RECENCY_REMINDER_LIMIT) {
      skipReason = "深度条目超过 400 字临场提醒上限";
    } else if ((prompt.injection_trigger?.length ?? 0) > 0) {
      skipReason = "包含条件触发器";
    } else if (unsupportedMacro) {
      skipReason = "包含不受支持的模板宏";
    }

    if (skipReason !== null) {
      skipped.push(label);
      skippedDetails.push({ title: label, reason: skipReason });
    } else if (content) {
      let enabledOnImport = enabled;
      if (recency) {
        const nextLength = recencyLength + content.length + Number(recencyLength > 0);
        const exceedsBudget = enabled && nextLength > RECENCY_REMINDER_LIMIT;
        const reason = `@D${depth} 已近似映射到统一临场尾锚，原历史插入位置不保留。`;
        warnings.push({
          title: label,
          reason: exceedsBudget ? `${reason} 已超合计 400 字上限，导入后默认停用。` : reason,
        });
        enabledOnImport = enabled && !exceedsBudget;
        if (enabledOnImport) recencyLength = nextLength;
      }
      if (/<\/?(?:think|thinking|thought)\b/iu.test(content)) {
        warnings.push({ title: label, reason: "检测到思考标签指令，建议保持思考标签清洗开启。" });
      }
      importedItems.push({
        id,
        title: label,
        kind: recency ? "recency" : "prompt",
        text: content,
        enabled: enabledOnImport,
        showInDialogue: false,
      });
    }
  }
  if (importedItems.length === 0) throw invalid();
  validateDialoguePresetItems(importedItems);
  const sampling: z.infer<typeof modelSamplingParamsSchema> = {};
  for (const [wire, key] of [
    ["temperature", "temperature"], ["top_p", "topP"], ["frequency_penalty", "frequencyPenalty"], ["presence_penalty", "presencePenalty"],
  ] as const) {
    const value = tavern.data[wire];
    if (value === undefined) continue;
    const parsed = modelSamplingParamsSchema.shape[key].safeParse(value);
    if (parsed.success) sampling[key] = parsed.data;
    else warnings.push({ title: wire, reason: "采样值超出支持范围，未写入模板。" });
  }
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
    ...(warnings.length === 0 ? {} : { warnings: warnings.slice(0, 400) }),
    ...(Object.keys(sampling).length === 0 ? {} : { defaultSampling: sampling }),
  };
}

export function renderDialoguePresetText(
  text: string,
  roleName: string,
  extra?: Omit<PromptMacroContext, "roleName">,
): string {
  return renderPromptMacros(text, { roleName, ...extra });
}
