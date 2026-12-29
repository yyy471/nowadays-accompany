import { createFrame } from "./roleplay-frame.js";
import { CardRuntimeFactory, projectVoice, type CardExtensionSlot } from "./card-runtime.js";
export { projectVoice } from "./card-runtime.js";
import { ChannelPolicyFactory } from "./channel-policy.js";
import { ContextAssembler } from "./context/context-assembler.js";
import { ContextProviderFactory } from "./context/context-provider-factory.js";
import { ContextDraft } from "./context/provider.js";
import type { RoleplayPromptInput, RuntimeSettings } from "./prompt-input.js";
import type { AgentSystemPrompt } from "../agent-system-prompt.js";

/** 工具续轮只替换角色状态和本轮材料。身份、阶段、输入、协议与时间沿用执行快照。 */
export type RoleplayTurnSnapshot = Readonly<Pick<RoleplayPromptInput,
  | "roleContext" | "cardRuntime" | "stageJustChanged" | "pendingMessages" | "dialogueMode"
  | "userCallName" | "userPersona"
  | "storyContinue" | "dialoguePreset" | "replyChannel" | "nowIso" | "sceneLedger" | "sceneOutputMode" | "comparisonEvaluation"
>>;
export type RoundInput = Omit<RoleplayPromptInput, keyof RoleplayTurnSnapshot> & {
  roleState: Pick<RoleplayPromptInput["roleContext"], "state" | "stateVersion">;
};

/** 每个会话服务独立配置。卡片按执行冻结，渠道与上下文按模型轮重建。 */
export class RoleplayRuntimeFactory {
  readonly cards: CardRuntimeFactory;
  private readonly channels = new ChannelPolicyFactory();
  private readonly providers = new ContextProviderFactory();
  private readonly assembler = new ContextAssembler();

  constructor(private readonly settings: RuntimeSettings, extension?: CardExtensionSlot) {
    this.cards = new CardRuntimeFactory(extension);
  }

  /** 无执行副作用。共享调用者可复用已冻结的角色卡，不读取任何会话资料。 */
  projectVoice(input: Pick<RoleplayPromptInput, "roleContext" | "cardRuntime" | "activeStageId" | "userCallName">,
    channel: "scene" | "phone" | "autonomy" = "scene") {
    const card = input.cardRuntime ?? this.cards.create(input.roleContext, input.activeStageId);
    return projectVoice(card.project({ channel, displayName: input.roleContext.displayName, userMessages: [],
      userCallName: input.userCallName, personaOnly: true }));
  }

  forExecution(snapshot: RoleplayTurnSnapshot) {
    const { roleContext, ...fixed } = snapshot;
    const nowIso = fixed.nowIso ?? this.settings.now().toISOString();
    const cardRuntime = fixed.cardRuntime ?? this.cards.create(roleContext, fixed.sceneLedger?.state.progression?.currentStageId);
    return {
      assembleRound: ({ roleState, ...round }: RoundInput): AgentSystemPrompt => this.create({
        ...round, ...fixed, cardRuntime, nowIso,
        roleContext: { ...roleContext, state: roleState.state, stateVersion: roleState.stateVersion },
      }),
    };
  }

  create(input: RoleplayPromptInput): AgentSystemPrompt {
    const card = input.cardRuntime ?? this.cards.create(input.roleContext,
      input.activeStageId ?? input.sceneLedger?.state.progression?.currentStageId);
    const frame = createFrame(input, this.settings, card, this.channels);
    const draft = new ContextDraft();
    for (const provide of this.providers.create(frame)) provide(frame, draft);
    const { sceneClockIsStory, antiOmniscience, resolvedPreset } = frame.policy;
    return {
      ...this.assembler.assemble(draft.blocks),
      ...(draft.reductions.length ? { sessionReductions: draft.reductions } : {}),
      ...(antiOmniscience ? { remindWhenWorldbookAbsent: true, worldbookQuestion: frame.risk.hasWorldbookQuestion } : {}),
      ...(sceneClockIsStory ? {} : { dialogueClock: {
        today: frame.localClock.localDate, timeZone: this.settings.timeZone,
      } }),
      stripThinkingTags: resolvedPreset?.stripThinkingTags ?? true,
    };
  }
}
