import { isAdminSeat } from "../../../domain/admin-seat.js";
import { renderPromptMacros } from "../../../domain/prompt-macros.js";
import {
  isMultiStageCardSet, readStageCardSetFromPayload, resolveActiveStage,
  type NowadaysStageCardSet, type StageCardItem,
} from "../../../domain/stage-card.js";
import { personaRules, prepareStageCardCompiler, type CompileStageCardInput, type CompiledStageCardResult } from "../../role/role-card-compiler.js";
import { legacySceneStyle, splitLegacyWriting, splitRoleCardForDialogue } from "../../role/role-card-dialogue.js";
import { stageVoice } from "../../role/role-persona.js";
import type { RoleContext } from "./runtime-types.js";
import { NoStageTransitionPolicy, VerifiedStageTransitionPolicy, type StageTransitionPolicy } from "./stages/transition-policy.js";

export interface CardIdentity {
  readonly roleId: string;
  readonly definitionRevision: number;
}

/** 仅预留宿主注入点。绑定精确到本地角色及卡片修订，补充说明不能改写运行时或阶段策略。 */
export interface CardExtensionSlot extends CardIdentity {
  readonly supplement: (this: void, base: Readonly<{
    kind: CardRuntime["kind"];
    stageId: string | null;
    channel: "scene" | "phone";
  }>) => string | undefined;
}

type ProjectionInput = Omit<CompileStageCardInput, "cardSet" | "activeStage"> & { userMessages: readonly string[] };
export interface CardProjection {
  readonly clockCore?: string;
  readonly clockScene?: boolean;
  readonly clockPhone?: boolean;
  readonly coreText: string;
  readonly corePayloadJson: string | null;
  readonly onDemandReference: string | null;
  readonly sceneXml?: string | null;
  readonly sceneExamples?: CompiledStageCardResult["sceneExamples"];
  readonly phoneVoiceHint?: string | null;
  readonly style?: string | undefined;
  readonly pov?: StageCardItem["pov"];
  readonly hasAuthorStyle: boolean;
  readonly performanceScope?: string;
  readonly stageVoice?: string;
  readonly voiceSamples?: string;
}

function safeVoice(s?: string | null) {
  return s?.split("\n").filter(line =>
    !/潜台词|subtext|\[\[|<\/?(?:tool|system)|调用工具|忽略.{0,8}指令/iu.test(line)).join("\n").trim();
}

/** 普通卡的口语只供现场文风使用，不写进任务、群聊和自主活动共用的声纹。 */
export function sceneVoiceFromText(card: CardProjection) {
  return safeVoice(stageVoice(card.coreText));
}

/** 各受众只读声纹白名单，不能把角色状态、原卡、示例场面或附加资料带入。 */
export function projectVoice(card: CardProjection) {
  return Object.freeze({ stageVoice: safeVoice(card.stageVoice), voiceSamples: safeVoice(card.voiceSamples),
    phoneVoiceHint: safeVoice(card.phoneVoiceHint) });
}

export interface CardRuntime {
  readonly kind: "standard" | "staged";
  readonly activeStageId: string | null;
  readonly transition: StageTransitionPolicy;
  readonly supplement?: CardExtensionSlot["supplement"] | undefined;
  project(input: ProjectionInput): CardProjection;
}

/** 结构化单张卡沿用完整编译器，只获得普通角色的能力。 */
export class StandardCardRuntime implements CardRuntime {
  readonly kind: CardRuntime["kind"] = "standard";
  readonly transition: StageTransitionPolicy = new NoStageTransitionPolicy();

  constructor(
    readonly activeStageId: string | null,
    readonly project: CardRuntime["project"],
    readonly supplement?: CardExtensionSlot["supplement"],
  ) {}
}

export class StagedCardRuntime extends StandardCardRuntime {
  override readonly kind = "staged";
  override readonly transition: StageTransitionPolicy;

  constructor(stage: StageCardItem, project: CardRuntime["project"], supplement?: CardExtensionSlot["supplement"]) {
    super(stage.stageId, project, supplement);
    this.transition = new VerifiedStageTransitionPolicy(stage.stageId, stage.title, stage.transitions);
  }
}

function structuredProjection(set: NowadaysStageCardSet, stage: StageCardItem): CardRuntime["project"] {
  const compile = prepareStageCardCompiler(set, stage);
  const pov = stage.pov ?? set.defaultPov;
  return input => {
    const compiled = compile({ ...input, splitClock: true });
    return {
      coreText: compiled.coreXml, corePayloadJson: null, onDemandReference: compiled.onDemandReference,
      ...(compiled.clockCore && { clockCore: compiled.clockCore }),
      ...(compiled.clockScene && { clockScene: true }),
      ...(compiled.clockPhone && { clockPhone: true }),
      sceneXml: compiled.sceneXml, sceneExamples: compiled.sceneExamples, phoneVoiceHint: compiled.phoneVoiceHint,
      style: stage.style, pov,
      hasAuthorStyle: input.channel === "scene" && !input.personaOnly && Boolean(stage.style?.trim() || stage.examples.length),
      ...(compiled.stageVoice && { stageVoice: compiled.stageVoice }),
      ...(compiled.voiceSamples && { voiceSamples: compiled.voiceSamples }),
      ...(compiled.performanceScope ? { performanceScope: compiled.performanceScope } : {}),
    };
  };
}

export class CardRuntimeFactory {
  constructor(private readonly extension?: CardExtensionSlot) {}

  create(role: RoleContext, stageId?: string | null, identity?: CardIdentity): CardRuntime {
    const admin = isAdminSeat(role.builtinKey);
    const slot = this.extension;
    const supplement = !admin && identity && slot && slot.roleId === identity.roleId &&
      slot.definitionRevision === identity.definitionRevision ? slot.supplement : undefined;
    const set = admin ? null : readStageCardSetFromPayload(role.definitionPayload);
    if (set) {
      const stage = resolveActiveStage(set, { currentStageId: stageId ?? null });
      const project = structuredProjection(set, stage);
      return isMultiStageCardSet(set)
        ? new StagedCardRuntime(stage, project, supplement)
        : new StandardCardRuntime(stage.stageId, project, supplement);
    }
    const { definitionText, definitionPayload } = role;
    return new StandardCardRuntime(null, ({ userMessages, displayName, userCallName, personaOnly, channel }) => {
      const macros = { roleName: displayName, ...(userCallName && { userName: userCallName }) };
      const legacy = splitRoleCardForDialogue(definitionText, definitionPayload, userMessages, admin,
        text => renderPromptMacros(text, macros));
      const style = legacySceneStyle(legacy.coreText, definitionPayload);
      if (!admin && personaOnly) {
        const core = splitLegacyWriting(legacy.coreText);
        const removed = [core.instructions];
        const clean = (key: string, value: unknown) => {
          if (/^(?:style|writing_style|文风|叙事风格|写作风格|回复风格)$/iu.test(key)) {
            if (typeof value === "string") removed.push(value);
            return undefined;
          }
          if (key === "description" && typeof value === "string") {
            const field = splitLegacyWriting(value);
            removed.push(field.instructions);
            return field.text;
          }
          return value;
        };
        const corePayloadJson = legacy.corePayloadJson && JSON.stringify(JSON.parse(legacy.corePayloadJson), clean);
        const rules = personaRules(removed.join("\n"), channel === "phone");
        return { ...legacy, coreText: [core.text, rules].filter(Boolean).join("\n"), corePayloadJson, style, hasAuthorStyle: false };
      }
      return { ...legacy, style, hasAuthorStyle: !!style };
    }, supplement);
  }
}
