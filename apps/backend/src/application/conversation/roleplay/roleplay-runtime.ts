import { createFrame } from "./roleplay-frame.js";
import { CardRuntimeFactory, type CardExtensionSlot } from "./card-runtime.js";
import { ChannelPolicyFactory } from "./channel-policy.js";
import { ContextAssembler } from "./context/context-assembler.js";
import { ContextProviderFactory } from "./context/context-provider-factory.js";
import { ContextDraft } from "./context/provider.js";
import type { RoleplayPromptInput, RuntimeSettings } from "./prompt-input.js";
import type { AgentSystemPrompt } from "../agent-system-prompt.js";

/** 每个会话服务独立配置。卡片按执行冻结，渠道与上下文按模型轮重建。 */
export class RoleplayRuntimeFactory {
  readonly cards: CardRuntimeFactory;
  private readonly channels = new ChannelPolicyFactory();
  private readonly providers = new ContextProviderFactory();
  private readonly assembler = new ContextAssembler();

  constructor(private readonly settings: RuntimeSettings, extension?: CardExtensionSlot) {
    this.cards = new CardRuntimeFactory(extension);
  }

  create(input: RoleplayPromptInput): AgentSystemPrompt {
    const card = input.cardRuntime ?? this.cards.create(input.roleContext,
      input.activeStageId ?? input.sceneLedger?.state.progression?.currentStageId);
    const frame = createFrame(input, this.settings, card, this.channels);
    const draft = new ContextDraft();
    for (const provide of this.providers.create(frame)) provide(frame, draft);
    const examples = frame.projection.sceneExamples;
    if (examples) draft.reductions.push({ full: examples.first, compact: "", minimumOnly: true });
    const { sceneClockIsStory, antiOmniscience, resolvedPreset } = frame.policy;
    return {
      ...this.assembler.assemble(draft.blocks),
      ...(draft.reductions.length ? { sessionReductions: draft.reductions } : {}),
      ...(antiOmniscience ? { remindWhenWorldbookAbsent: true } : {}),
      ...(sceneClockIsStory ? {} : { dialogueClock: {
        today: frame.localClock.localDate, timeZone: this.settings.timeZone,
      } }),
      stripThinkingTags: resolvedPreset?.stripThinkingTags ?? true,
    };
  }
}
