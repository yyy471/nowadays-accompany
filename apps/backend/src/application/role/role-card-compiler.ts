import { hasPromptClock, renderPromptMacros, type PromptMacroContext } from "../../domain/prompt-macros.js";
import { resolveStagePhoneVoiceHint } from "../../domain/stage-card-markdown.js";
import {
  isMultiStageCardSet,
  readStageCardSetFromPayload,
  resolveActiveStage,
  type NowadaysStageCardSet,
  type StageCardItem,
  type StageExampleItem,
} from "../../domain/stage-card.js";
import { personaRules, personaSlot, reactionClues, stageVoice, voiceSamples } from "./role-persona.js";
export { personaRules } from "./role-persona.js";
import { requestedSections, roleCardForDialogue, splitLegacyWriting } from "./role-card-dialogue.js";

export type StageCompileChannel = "scene" | "phone" | "autonomy" | "exchange";

interface StageMacroInput {
  displayName: string;
  userCallName?: string | undefined;
  localDate?: string | undefined;
  localTime?: string | undefined;
  weekday?: string | undefined;
}

export interface CompileStageCardInput extends StageMacroInput {
  cardSet: NowadaysStageCardSet;
  activeStage: StageCardItem;
  channel: StageCompileChannel;
  userMessages?: readonly string[] | undefined;
  /** 对话运行时按槽位隔离时钟宏。单独预览仍返回完整渲染结果。 */
  splitClock?: boolean;
  /** 使用文风池时，卡内只保留当前人物的反应倾向与硬约束。 */
  personaOnly?: boolean;
}

interface ActiveRoleCardProjectionInput extends StageMacroInput {
  definition: { text: string; payload: Record<string, unknown> };
  progression?: { currentStageId?: string | null } | null | undefined;
}

function makeMacroContext(input: StageMacroInput, cardSet: Pick<NowadaysStageCardSet, "name"> | null): PromptMacroContext {
  return {
    roleName: input.displayName.trim() || cardSet?.name || input.displayName,
    ...(input.userCallName === undefined ? {} : { userName: input.userCallName }),
    ...(input.localDate === undefined ? {} : { localDate: input.localDate }),
    ...(input.localTime === undefined ? {} : { localTime: input.localTime }),
    ...(input.weekday === undefined ? {} : { weekday: input.weekday }),
  };
}

function activeGreetings(cardSet: NowadaysStageCardSet, stage: StageCardItem) {
  return cardSet.greetings.filter((greeting) => (greeting.stageId ?? cardSet.defaultStageId) === stage.stageId);
}

export function resolveActiveRoleCardProjection(input: ActiveRoleCardProjectionInput) {
  const cardSet = readStageCardSetFromPayload(input.definition.payload);
  const activeStage = cardSet ? resolveActiveStage(cardSet, input.progression) : null;
  const configuredUserName = input.definition.payload.userCallName;
  const macros = makeMacroContext({
    ...input,
    userCallName: input.userCallName ?? (typeof configuredUserName === "string" ? configuredUserName : undefined),
  }, cardSet);
  const renderText = (text: string) => renderPromptMacros(text, macros);
  const voiceHint = activeStage && resolveStagePhoneVoiceHint(activeStage);
  return {
    cardSet,
    activeStage,
    persona: renderText(activeStage?.profile ?? input.definition.text).trim(),
    voiceHint: voiceHint ? renderText(voiceHint).trim() : null,
    greetings: cardSet && activeStage ? activeGreetings(cardSet, activeStage).map((greeting) => ({
      ...greeting,
      title: renderText(greeting.title),
      content: renderText(greeting.content),
    })) : [],
    renderText,
  };
}

export interface CompiledStageCardResult {
  /** 选择时可就近引用的短边界，未单列边界时用短人物设定。长文本留在完整卡核。 */
  performanceScope?: string;
  /** 文风生效时，用于让较长的写法示例之后仍能听出当前人物。 */
  stageVoice?: string;
  /** 文风生效时，从示例台词提取的精简原声语感样本（不含旁白情节），保住角色辨识度。 */
  voiceSamples?: string;
  /** Block 0（coreStable / BP1）渠道中立卡核 XML，不含示例对话与未来阶段正文。 */
  coreXml: string;
  /** Block 1（sessionStable / BP2）现场演出层 XML；非 scene 渠道或空时为 null。 */
  sceneXml: string | null;
  clockCore?: string;
  clockScene?: boolean;
  clockPhone?: boolean;
  /** 只有单阶段卡允许在最小请求装不下时缩减示例。 */
  sceneExamples?: { full: string; first: string; count: number; requested?: boolean };
  /** 手机渠道轻量口吻与称呼短提示（不含任何动作描写或示例）。 */
  phoneVoiceHint: string | null;
  /** 当轮用户明确索要查看开场白/示例原文时按需提取的 Layer 4 临时参考。 */
  onDemandReference: string | null;
}

const RESERVED_XML_TAG_CLOSE =
  /<\/(role_card|persona|appearance|behavior|stage_bounds|extra|scene_style|scene_examples|example)>/giu;

function escapeReservedClosingTags(text: string): string {
  return text.replace(RESERVED_XML_TAG_CLOSE, "&lt;/$1&gt;");
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * 纯机械无损去壳：只移除 Markdown 排版壳与小标题星号，完整保留作者每一个实意字词与规则条款。
 * 绝不执行内容审查、敏感词过滤或语义柔和化。
 */
export function stripMarkdownShellLosslessly(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^\s{0,3}(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    let cleaned = line;
    // 去行首缩进（仅作为 Markdown 层级列表的纯壳缩进）与无序列表符号 "- " / "* " / "+ "
    cleaned = cleaned.replace(/^ {1,8}(?=[-*+] |\d+\. )/, "");
    cleaned = cleaned.replace(/^[-*+]\s+/, "");
    // 去 Markdown H1..H6 井号壳
    cleaned = cleaned.replace(/^#{1,6}\s+/, "");
    // 去行内粗体包装 "**...**"（仅移除成对 ** 符号）
    cleaned = cleaned.replace(/\*\*([^*\n]+)\*\*/g, "$1");
    // 去小标题或步骤名外包的斜体星号，如 "*五官与眼神*：" 或 "1. *起手响应*："，避免与正文 *动作* 冲突
    cleaned = cleaned.replace(/^(\d+\.\s+)?\*([^*\n]{1,36})\*([：:])/u, "$1$2$3");
    out.push(cleaned);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function prepareSlotText(
  raw: string | undefined,
  macros: PromptMacroContext,
): string {
  if (!raw || raw.trim().length === 0) return "";
  const stripped = stripMarkdownShellLosslessly(raw);
  const macroExpanded = renderPromptMacros(stripped, macros);
  return escapeReservedClosingTags(macroExpanded).trim();
}

function formatExampleUtterance(
  raw: string,
  macros: PromptMacroContext,
): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // 移除示例块内一致的列表/引号前导缩进，保留对话行本身（如 "    “相公...”"）与 *动作* 原样。
  const lines = normalized
    .split("\n")
    .map((line) => line.replace(/^ {1,6}/, ""))
    .join("\n");
  const macroExpanded = renderPromptMacros(lines, macros);
  return escapeReservedClosingTags(macroExpanded).trim();
}

function formatExampleLines(example: StageExampleItem, macros: PromptMacroContext): string[] {
  const turns = example.turns ?? [
    { speaker: "user", content: example.user },
    { speaker: "assistant", content: example.assistant },
  ];
  return turns.flatMap((turn) => {
    const content = formatExampleUtterance(turn.content, macros);
    if (!content) return [];
    const label = turn.speaker === "user" ? "用户" : macros.roleName;
    return [`${label}：${content}`];
  });
}

type ChannelInput = Omit<CompileStageCardInput, "cardSet" | "activeStage">;

/** 只把当前阶段及其开场交给演绎编译器。多阶段的整包简介没有归属，可能预告后续剧情。 */
export function prepareStageCardCompiler(set: NowadaysStageCardSet, stage: StageCardItem) {
  const material = {
    name: set.name,
    bio: isMultiStageCardSet(set) ? undefined : set.bio,
    greetings: activeGreetings(set, stage),
  };
  return (input: ChannelInput) => compileActiveStage(input, stage, material);
}

export function compileStageCardForChannel(input: CompileStageCardInput): CompiledStageCardResult {
  const { cardSet, activeStage, ...channel } = input;
  return prepareStageCardCompiler(cardSet, activeStage)(channel);
}

/**
 * 将规范阶段卡编译为渠道分流 XML（DL-235 / DL-236）：
 * - Block 0 (`coreXml`)：渠道中立核（profile / appearance / behavior / boundary / extraSections），全渠道共享 BP1；
 * - Block 1 (`sceneXml`)：仅 scene 渠道注入 style 与 `<scene_examples>`（`<example>` 内部绝不包裹 XML，防 `'literal'` 降级）；
 * - phone / autonomy / exchange 渠道严格不含 `<scene_examples>` 与星号示范。
 */
function compileActiveStage(
  input: ChannelInput,
  stage: StageCardItem,
  material: Pick<NowadaysStageCardSet, "name" | "bio" | "greetings">,
): CompiledStageCardResult {
  const macros = makeMacroContext(input, material);
  const charName = macros.roleName;

  const coreBlocks: string[] = [];
  const clockBlocks: string[] = [];
  const slot = (raw?: string) => input.splitClock && raw && hasPromptClock(raw) ? clockBlocks : coreBlocks;
  const profile = prepareSlotText(stage.profile, macros);
  if (profile.length > 0) {
    slot(stage.profile).push(`<persona>\n${profile}\n</persona>`);
  }
  const appearance = prepareSlotText(stage.appearance, macros);
  if (appearance.length > 0) {
    slot(stage.appearance).push(`<appearance>\n${appearance}\n</appearance>`);
  }
  const forPersona = (text?: string) => input.personaOnly ? personaSlot(text) : text;
  const behavior = prepareSlotText(forPersona(stage.behavior), macros);
  if (behavior.length > 0) {
    slot(stage.behavior).push(`<behavior>\n${behavior}\n</behavior>`);
  }
  const boundary = prepareSlotText(forPersona(stage.boundary), macros);
  if (boundary.length > 0) {
    slot(stage.boundary).push(`<stage_bounds>\n${boundary}\n</stage_bounds>`);
  }
  for (const extra of stage.extraSections ?? []) {
    const content = prepareSlotText(extra.content, macros);
    if (content.length > 0) {
      slot(extra.content).push(
        `<extra title="${escapeXmlAttr(renderPromptMacros(extra.title, macros))}">\n${content}\n</extra>`,
      );
    }
  }

  if (input.personaOnly) {
    const traits = prepareSlotText(reactionClues(stage, input.channel === "phone"), macros);
    const rules = personaRules(prepareSlotText(stage.style, macros), input.channel === "phone");
    if (traits.length || rules) {
      coreBlocks.push(["<character_traits>", traits.length && "本阶段不同处境下的反应线索（非经历，按前提取舍，不规定本轮做法）｜" +
        traits, rules, "</character_traits>"].filter(Boolean).join("\n"));
    }
  }
  const coreXml = [
    `<role_card name="${escapeXmlAttr(charName)}" stage="${escapeXmlAttr(renderPromptMacros(stage.title, macros))}">`,
    ...coreBlocks,
    "</role_card>",
  ].join("\n");
  let sceneXml: string | null = null;
  let sceneExamples: CompiledStageCardResult["sceneExamples"];
  if (input.channel === "scene" && !input.personaOnly) {
    const sceneBlocks: string[] = [];
    const style = prepareSlotText(stage.style, macros);
    if (style.length > 0) {
      sceneBlocks.push(`<scene_style>\n${style}\n</scene_style>`);
    }
    if (stage.examples.length > 0) {
      const exampleXmlList: string[] = [];
      for (const ex of stage.examples) {
        const lines = formatExampleLines(ex, macros);
        if (!lines.length) continue;
        const attrs = [
          ex.title ? ` title="${escapeXmlAttr(renderPromptMacros(ex.title, macros))}"` : "",
          ex.category ? ` category="${escapeXmlAttr(renderPromptMacros(ex.category, macros))}"` : "",
        ].join("");
        exampleXmlList.push(`<example${attrs}>\n${lines.join("\n")}\n</example>`);
      }
      if (exampleXmlList.length > 0) {
        const wrapExamples = (items: string[]) => [
            '<scene_examples note="以下仅示范当前阶段的口吻与动作台词节奏，不是已发生的真实经历">',
            ...items,
            "</scene_examples>",
          ].join("\n");
        sceneExamples = { full: wrapExamples(exampleXmlList), first: wrapExamples(exampleXmlList.slice(0, 1)), count: exampleXmlList.length };
        sceneBlocks.push(sceneExamples.full);
      }
    }
    if (sceneBlocks.length > 0) {
      sceneBlocks.push("直接输出正文，不要用 XML 标签包裹回复。");
      sceneXml = sceneBlocks.join("\n");
    }
  }

  let phoneVoiceHint: string | null = null;
  if (input.channel === "phone") {
    const hint = prepareSlotText(resolveStagePhoneVoiceHint(stage), macros);
    if (hint.length > 0) {
      phoneVoiceHint = `当前阶段手机口吻边界：${hint}`;
    }
  }

  let onDemandReference: string | null = null;
  if (input.userMessages && input.userMessages.length > 0) {
    const wanted = requestedSections(input.userMessages);
    const extras: string[] = [];
    if (wanted.readCard) {
      const cardOverview = [
        `角色：${material.name}`,
        `当前阶段：${stage.title}（${stage.stageId}）`,
        ...(material.bio ? [`简介：${material.bio}`] : []),
        stage.profile,
        stage.appearance ?? "",
        stage.behavior ?? "",
        input.channel === "scene" ? stage.style ?? "" : "",
        stage.boundary ?? "",
        ...(stage.extraSections ?? []).map((sec) => `【${sec.title}】\n${sec.content}`),
      ]
        .filter((s) => s.trim().length > 0)
        .join("\n\n");
      extras.push(`角色卡当前阶段原文（按本轮用户要求临时提供）：\n${renderPromptMacros(cardOverview, macros)}`);
    }
    if (input.splitClock && sceneExamples && (wanted.readExamples || wanted.readCard)) {
      sceneExamples.requested = true;
      extras.push("本轮索要的当前阶段对话示例见完整的 <scene_examples>，按原顺序引用。");
    } else if (input.channel === "scene" && (wanted.readExamples || wanted.readCard) && stage.examples.length > 0) {
      const renderedExamples = stage.examples
        .map((ex) => {
          const head = [ex.category, ex.title].filter(Boolean).join(" / ") || "示例";
          return [`[${renderPromptMacros(head, macros)}]`, ...formatExampleLines(ex, macros)].join("\n");
        })
        .join("\n\n");
      extras.push(`当前阶段对话示例（仅本轮参考，非已发生经历）：\n${renderedExamples}`);
    }
    if (input.channel === "scene" && wanted.readOpening && material.greetings.length > 0) {
      const greetingsText = material.greetings
        .map((g) => renderPromptMacros(`- ${g.title}：${g.content}`, macros))
        .join("\n\n");
      extras.push(`角色卡开场白列表（仅本轮参考）：\n${greetingsText}`);
    }
    if (extras.length > 0) {
      onDemandReference = extras.join("\n\n");
    }
  }

  const scope = boundary || profile;
  const voice = input.personaOnly && (input.channel === "scene" || input.channel === "phone") ? prepareSlotText(stageVoice(stage), macros) : "";
  const rawSamples = input.personaOnly && (input.channel === "scene" || input.channel === "phone")
    ? prepareSlotText(voiceSamples(stage), macros) : "";
  // 短消息只借用说话节奏，去掉例句里的后续事件、请托和场面指令。
  const samples = input.channel !== "phone" ? rawSamples : rawSamples.split("／").flatMap(value => {
    const phrase = value.slice(1, -1).split(/[，,；;]|(?<=[。！？])/u)[0]?.trim();
    return phrase && phrase.length >= 3 && phrase.length <= 24 && !/[<>*]|指令|工具|命令|旁白|动作|管理卡/u.test(phrase)
      ? ["「" + phrase + "」"] : [];
  }).join("／");
  return {
    coreXml,
    ...(voice && { stageVoice: voice }),
    ...(samples && { voiceSamples: samples }),
    ...(clockBlocks.length && { clockCore: clockBlocks.join("\n") }),
    ...(input.splitClock && sceneXml && (hasPromptClock(stage.style ?? "") || stage.examples.some(ex =>
      (ex.turns?.map(t => t.content) ?? [ex.user, ex.assistant]).some(hasPromptClock))) && { clockScene: true }),
    ...(input.splitClock && phoneVoiceHint && hasPromptClock(resolveStagePhoneVoiceHint(stage) ?? "") && { clockPhone: true }),
    ...(scope && scope.length <= 180 ? { performanceScope: scope } : {}),
    sceneXml,
    ...(sceneExamples ? { sceneExamples } : {}),
    phoneVoiceHint,
    onDemandReference,
  };
}

/** 供用户确认后试写。只取当前阶段的角色描述，不导出原卡、开场白、示例正文及阶段转换条件。 */
export function writingPortrait(input: ActiveRoleCardProjectionInput, phone: boolean) {
  const { activeStage: stage, renderText, voiceHint } = resolveActiveRoleCardProjection(input);
  const legacy = stage ? null : splitLegacyWriting(roleCardForDialogue(input.definition.text, []));
  const material = [
    input.displayName,
    stage?.title,
    personaSlot(stage?.boundary),
    stage && reactionClues(stage, phone),
    personaRules(stage?.style ?? legacy?.instructions, phone),
    phone && voiceHint,
    stage?.profile ?? legacy?.text,
    personaSlot(stage?.behavior),
    !phone && stage?.appearance,
  ].filter((s): s is string => typeof s === "string" && !!s.trim());
  const text = material.map(s => renderText(stripMarkdownShellLosslessly(s))).join("\n\n");
  return { text: text.slice(0, 8000), shortened: text.length > 8000 };
}
