import { isAdminSeat } from "../../../domain/admin-seat.js";
import type { RpOutputMode } from "../../../domain/conversation.js";
import { filterPresetItemsByChannel, selectGuardrailRules } from "../../../domain/dialogue-preset.js";
import type { StageCompileChannel } from "../../role/role-card-compiler.js";
import type { RoleplayPromptInput } from "./prompt-input.js";
import { canExtractScene } from "./scene-extraction/index.js";
import type { ChannelKind } from "./runtime-types.js";

/** 授权与恢复只由执行器决定。这里再核对投影渠道和预设，不能把评测选项当成模型授权。 */
export function resolveRpOutputMode(input: RoleplayPromptInput, kind: ChannelKind): RpOutputMode {
  const { sceneOutputMode: mode, dialoguePreset: preset } = input;
  if (kind !== "scene" || preset?.customSceneItems.length || preset?.tagCaptureItems.length ||
      preset?.captureSpecs.length) return "inline";
  if (mode === "prose_experiment") return input.comparisonEvaluation === true ? mode : "inline";
  if (!preset || !canExtractScene(preset)) return "inline";
  return mode === "assisted" || mode === "deferred" || mode === "shadow" ? mode : "inline";
}

/** 角色身份、运行环境和文本渠道是独立维度。群聊共享手机及现场表达规则，私有写入权限各自独立。 */
export class ChannelPolicyFactory {
  create(input: RoleplayPromptInput) {
    const adminSeat = isAdminSeat(input.roleContext.builtinKey);
    const groupChat = input.groupChat === true;
    const exchange = input.tools.some(tool => tool.name === "role_chat_reply");
    const phoneReply = !exchange && input.autonomy === null && input.replyChannel === "phone";
    const sceneReply = !exchange && input.autonomy === null && !phoneReply;
    const channelScope: "scene" | "phone" = phoneReply ? "phone" : "scene";
    const cardChannel: StageCompileChannel = exchange ? "exchange" : input.autonomy ? "autonomy" : channelScope;
    const kind: ChannelKind = adminSeat ? "admin" : groupChat ? "group" : cardChannel;
    const directCharacterReply = kind === "scene" || kind === "phone";
    const preset = input.dialoguePreset ?? null;
    const resolvedPreset = groupChat && preset ? {
      ...preset, customSceneItems: [], tagCaptureItems: [],
      hasAnyWritableSceneOutput: preset.hasAnyWritableBuiltinGroup,
      hasAnySceneFeatureForGuardrails: preset.enabledBuiltinGroups.size > 0,
    } : preset;
    const promptPresetItems = input.autonomy === null && !exchange
      ? filterPresetItemsByChannel(resolvedPreset?.promptItems ?? [], channelScope) : [];
    const sceneFeatureActive = sceneReply && (resolvedPreset?.hasAnySceneFeatureForGuardrails ?? input.sceneLedger?.enabled === true);
    const outputMode = resolveRpOutputMode(input, kind);
    const proseOnly = outputMode === "prose_experiment";
    const lightweight = outputMode === "assisted" || outputMode === "deferred";
    const writableSceneOutput = sceneReply && !lightweight && !proseOnly &&
      (resolvedPreset?.hasAnyWritableSceneOutput ?? input.sceneLedger?.enabled === true);
    const guardrailsEnabled = input.autonomy === null && (resolvedPreset?.guardrailsEnabled ?? true);
    const activeGuardrailRules = guardrailsEnabled
      ? selectGuardrailRules(resolvedPreset?.guardrailRules, sceneFeatureActive ? "scene" : "conversation")
      : [];
    const sceneClockIsStory = sceneReply && (resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") ?? true) &&
      input.sceneLedger?.state.timeAndScene.clockMode === "story";
    const inlinePerf = sceneReply && !proseOnly ? input.inlinePerformance ?? null : null;
    const hasOutfitTag = sceneReply && !proseOnly && (input.outfitBrief?.items.length ?? 0) > 0;
    const hasPlaceTag = sceneReply && !proseOnly && resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") === true;
    const hasSpriteOrVoiceTag = !!inlinePerf && (inlinePerf.sprites.length > 0 || inlinePerf.voiceEmotion);
    const shortForegroundTask = directCharacterReply && !input.continuation && input.taskBrief?.settledForegroundRead
      ? input.taskBrief : null;
    const roleplay = (directCharacterReply || groupChat) && !adminSeat && !input.autonomy && !exchange &&
      !input.continuation && (!input.taskBrief || !!shortForegroundTask);
    return {
      kind, cardChannel, channelScope, adminSeat, groupChat, exchange, phoneReply, sceneReply, directCharacterReply,
      resolvedPreset, promptPresetItems, sceneFeatureActive, writableSceneOutput, guardrailsEnabled, activeGuardrailRules,
      antiOmniscience: guardrailsEnabled && (resolvedPreset?.guardrailRules.antiOmniscience ?? true),
      sceneClockIsStory, inlinePerf, hasOutfitTag, hasPlaceTag, hasSpriteOrVoiceTag, shortForegroundTask, roleplay,
      outputMode, lightweight, proseOnly,
    };
  }
}

export type ChannelPolicy = ReturnType<ChannelPolicyFactory["create"]>;
