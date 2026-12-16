import { isAdminSeat } from "../../../domain/admin-seat.js";
import { filterPresetItemsByChannel, selectGuardrailRules } from "../../../domain/dialogue-preset.js";
import type { StageCompileChannel } from "../../role/role-card-compiler.js";
import type { RoleplayPromptInput } from "./prompt-input.js";
import { canExtractScene } from "./scene-extraction/index.js";
import type { ChannelKind } from "./runtime-types.js";

/** 角色身份、运行环境和文本渠道是独立维度。群聊沿用现场排版，不能借用直聊的私有写入权限。 */
export class ChannelPolicyFactory {
  create(input: RoleplayPromptInput) {
    const adminSeat = isAdminSeat(input.roleContext.builtinKey);
    const groupChat = input.groupChat === true;
    const exchange = input.tools.some(tool => tool.name === "role_chat_reply");
    const phoneReply = input.autonomy === null && input.replyChannel === "phone";
    const sceneReply = input.autonomy === null && !phoneReply;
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
    const promptPresetItems = input.autonomy === null
      ? filterPresetItemsByChannel(resolvedPreset?.promptItems ?? [], channelScope) : [];
    const sceneFeatureActive = sceneReply && (resolvedPreset?.hasAnySceneFeatureForGuardrails ?? input.sceneLedger?.enabled === true);
    const assisted = kind === "scene" && (input.sceneOutputMode === "assisted" || input.sceneOutputMode === "deferred") &&
      resolvedPreset !== null && canExtractScene(resolvedPreset);
    const writableSceneOutput = sceneReply && !assisted &&
      (resolvedPreset?.hasAnyWritableSceneOutput ?? input.sceneLedger?.enabled === true);
    const guardrailsEnabled = input.autonomy === null && (resolvedPreset?.guardrailsEnabled ?? true);
    const activeGuardrailRules = guardrailsEnabled
      ? selectGuardrailRules(resolvedPreset?.guardrailRules, sceneFeatureActive ? "scene" : "conversation")
      : [];
    const sceneClockIsStory = sceneReply && (resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") ?? true) &&
      input.sceneLedger?.state.timeAndScene.clockMode === "story";
    const inlinePerf = sceneReply ? input.inlinePerformance ?? null : null;
    const hasOutfitTag = sceneReply && (input.outfitBrief?.items.length ?? 0) > 0;
    const hasSpriteOrVoiceTag = !!inlinePerf && (inlinePerf.sprites.length > 0 || inlinePerf.voiceEmotion);
    const shortForegroundTask = directCharacterReply && !input.continuation && input.taskBrief?.settledForegroundRead
      ? input.taskBrief : null;
    const roleplay = (directCharacterReply || groupChat) && !adminSeat && !input.autonomy && !exchange &&
      !input.continuation && (!input.taskBrief || !!shortForegroundTask);
    return {
      kind, cardChannel, channelScope, adminSeat, groupChat, exchange, phoneReply, sceneReply, directCharacterReply,
      resolvedPreset, promptPresetItems, sceneFeatureActive, writableSceneOutput, guardrailsEnabled, activeGuardrailRules,
      antiOmniscience: guardrailsEnabled && (resolvedPreset?.guardrailRules.antiOmniscience ?? true),
      sceneClockIsStory, inlinePerf, hasOutfitTag, hasSpriteOrVoiceTag, shortForegroundTask, roleplay,
    };
  }
}

export type ChannelPolicy = ReturnType<ChannelPolicyFactory["create"]>;
