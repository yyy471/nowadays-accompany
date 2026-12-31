import { isAdminSeat } from "../../../domain/admin-seat.js";
import type { RpOutputMode } from "../../../domain/conversation.js";
import { filterPresetItemsByChannel, selectGuardrailRules } from "../../../domain/dialogue-preset.js";
import type { StageCompileChannel } from "../../role/role-card-compiler.js";
import type { RoleplayPromptInput } from "./prompt-input.js";
import { canExtractScene } from "./scene-extraction/index.js";
import type { ChannelKind } from "./runtime-types.js";

export type PresentationMode = "direct_scene" | "direct_phone" | "task_working" | "task_return" |
  "task_waiting" | "task_failed" | "internal";

// 仅决定说话方式，不能借展示状态派发、续行或结算任务。
function presentation(input: RoleplayPromptInput, direct: boolean, phone: boolean): PresentationMode {
  if (!direct) return "internal";
  const { taskBrief: task, segmentHalt: stop, toolOutcome } = input;
  if (stop === "pause_requested" || task?.status === "paused") return "task_waiting";
  if (stop === "circuit_breaker" || task?.status === "failed" || toolOutcome === "failed") return "task_failed";
  if (input.hasUnsettledAction || stop === "continue_requested" || toolOutcome === "pending") return "task_working";
  const last = task?.toolCalls.at(-1);
  if (last?.status === "failed") return "task_failed";
  if (toolOutcome === "success" || (last?.status === "success" && (task?.settledForegroundRead ||
      task?.status === "completed" || input.continuation || stop))) return "task_return";
  return task || input.continuation ? "task_working" : phone ? "direct_phone" : "direct_scene";
}

/** 授权与恢复只由执行器决定。这里再核对投影渠道和预设，不能把评测选项当成模型授权。 */
export function resolveRpOutputMode(input: RoleplayPromptInput, kind: ChannelKind): RpOutputMode {
  const { sceneOutputMode: mode, dialoguePreset: preset } = input;
  if (kind !== "scene" || preset?.customSceneItems.length || preset?.tagCaptureItems.length ||
      preset?.captureSpecs.length) return "inline";
  if (mode === "prose_experiment") return input.comparisonEvaluation === true ? mode : "inline";
  if (!preset || !canExtractScene(preset)) return "inline";
  return mode === "assisted" || mode === "assisted_once" || mode === "deferred" || mode === "shadow" ? mode : "inline";
}

/** 角色身份、运行环境和文本渠道是独立维度。群聊共享手机及现场表达规则，私有写入权限各自独立。 */
export class ChannelPolicyFactory {
  create(input: RoleplayPromptInput, crossedDate = false) {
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
    const lightweight = outputMode === "assisted" || outputMode === "assisted_once" || outputMode === "deferred";
    const writableSceneOutput = sceneReply && !lightweight && !proseOnly &&
      (resolvedPreset?.hasAnyWritableSceneOutput ?? input.sceneLedger?.enabled === true);
    const guardrailsEnabled = input.autonomy === null && (resolvedPreset?.guardrailsEnabled ?? true);
    const activeGuardrailRules = guardrailsEnabled
      ? selectGuardrailRules(resolvedPreset?.guardrailRules, sceneFeatureActive ? "scene" : "conversation")
      : [];
    // 分组控制能否读出场记。关掉它不会把故事窗口切回设备日期，手机私聊仍用现实钟。
    const timeline = input.sceneLedger?.state.timeAndScene;
    const storyWindow = (groupChat && !!input.room) ||
      (sceneReply && (input.dialogueMode === "story" || timeline?.clockMode === "story"));
    const visibleTime = sceneFeatureActive && (resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") ?? true)
      ? timeline?.storyTime.trim() : undefined;
    const priorScene = !input.room?.declaredPlace && !!(input.laterScene || input.returningFromPhone ||
      (sceneReply && !storyWindow && (crossedDate || input.realtimeSceneGap)));
    const sceneTime = sceneReply ? input.playerTime || (!priorScene ? visibleTime : undefined) : undefined;
    const sceneClockIsStory = storyWindow || !!sceneTime || (sceneReply && !!input.laterScene);
    const inlinePerf = sceneReply && !proseOnly ? input.inlinePerformance ?? null : null;
    const hasOutfitTag = sceneReply && !proseOnly && (input.outfitBrief?.items.length ?? 0) > 0;
    const hasPlaceTag = sceneReply && !proseOnly && resolvedPreset?.enabledBuiltinGroups.has("time_and_scene") === true;
    const hasSpriteOrVoiceTag = !!inlinePerf && (inlinePerf.sprites.length > 0 || inlinePerf.voiceEmotion);
    const shortForegroundTask = directCharacterReply && !input.continuation && input.taskBrief?.settledForegroundRead
      ? input.taskBrief : null;
    const roleplay = (directCharacterReply || groupChat) && !adminSeat && !input.autonomy && !exchange &&
      !input.continuation && (!input.taskBrief || !!shortForegroundTask);
    return {
      presentationMode: presentation(input, directCharacterReply, phoneReply),
      kind, cardChannel, channelScope, adminSeat, groupChat, exchange, phoneReply, sceneReply, directCharacterReply,
      resolvedPreset, promptPresetItems, sceneFeatureActive, writableSceneOutput, guardrailsEnabled, activeGuardrailRules,
      antiOmniscience: guardrailsEnabled && (resolvedPreset?.guardrailRules.antiOmniscience ?? true),
      sceneClockIsStory, sceneTime, priorScene, inlinePerf, hasOutfitTag, hasPlaceTag, hasSpriteOrVoiceTag, shortForegroundTask, roleplay,
      outputMode, lightweight, proseOnly,
    };
  }
}

export type ChannelPolicy = ReturnType<ChannelPolicyFactory["create"]>;
