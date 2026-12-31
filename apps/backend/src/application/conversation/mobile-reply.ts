import { recordDelivery } from "../../storage/role/mobile-cognition-store.js";
import { verifyBurst } from "../../storage/role/mobile-burst.js";
import { readOnlyCapabilities } from "../../domain/mobile-cognition.js";
import { readonlyCognition } from "./roleplay/readonly-cognition.js";
import { sceneTurnTime } from "../../domain/player-input.js";
import { nearbySceneTime } from "./roleplay/time-scope.js";
import type { AgentRunResult } from "../../domain/conversation.js";
import { AppError, ModelRequestFailedError } from "../../domain/errors.js";
import type { ModelMessage } from "../../domain/model.js";
import { phoneSpeech } from "../../domain/phone-speech.js";
import { mentionsReplyChannelLabel } from "../../domain/reply-channel-header.js";
import { localDateTimeLabelFromIso } from "../../storage/memory/evidence.js";
import { desktopReplyHistory, mobileExecutionOwner, mobileQuotedEvidence } from "../../storage/role/mobile-history.js";
import { mobileReplyContext } from "../../storage/role/mobile-recall.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { callOwner } from "../../storage/core/mobile-live-store.js";
import { replyMediaMode, mobileImageInfo, mobileReplyAttachment } from "../../storage/role/mobile-images.js";
import { mobileModelImage } from "../mobile/mobile-images.js";
import type { ConversationContext, RunExecutionInput } from "./conversation-internal-types.js";
import { prepareRoleplayTurn } from "./conversation-roleplay-turn.js";
import type { TurnEngineDeps } from "./turn-engine.js";
import { turnHost } from "./turn-host.js";

function forbidden(): never {
  throw new AppError(403, "MOBILE_REPLY_ONLY", "手机会话只能回复文字");
}

/** 独立组装手机出站内容。普通短信的窗口摘要、角色状态和工具证据可能来自其他渠道。 */
export function prepareMobileReply(
  ctx: Pick<ConversationContext, "prompt" | "now" | "timeZone" | "tokenCountCache" | "onModelCallFinished" | "mobileCallContext" | "mobileCognition">,
  input: RunExecutionInput,
  checkRunning: () => void,
  checkStopBoundary: () => void,
  desktop?: NonNullable<ReturnType<import("../mobile/mobile-cognition-authority.js").MobileCognitionAuthority["prepare"]>>,
) {
  const { storage, store, execution, running } = input;
  const { executionId, roleId, windowId } = execution;
  if (!windowId || execution.triggerType !== "user_message" || input.taskId != null || input.autonomy ||
      running.autonomous || running.roleId !== roleId || running.windowId !== windowId ||
      running.executionId !== executionId || store.getPrimaryExecutionTask(executionId)) forbidden();

  const db = storage.business.db;
  function authorize() {
    checkRunning();
    if (!desktop && running.mobileAuthorized?.() !== true) {
      throw new AppError(403, "MOBILE_AUTHORIZATION_REVOKED", "手机会话授权已失效");
    }
    const claimed = store.listClaimedMessages(executionId);
    const message = claimed[0];
    if (!message || (desktop ? claimed.length !== 1 : !verifyBurst(db, executionId, message.messageId, claimed.length)) || message.messageId !== execution.triggerMessageId ||
        message.windowId !== windowId || message.channel !== (desktop ? "scene" : "phone") || message.sourcePlatform !== "nowadays" ||
        (message.references?.length ?? 0) > 1 || store.hasAssistantAttachment(executionId)) forbidden();
    if (desktop) {
      desktop.check();
      if (message.attachments?.length || message.references?.length || running.mobileAuthorized) forbidden();
      return { message, image: undefined };
    }
    // 桌面模型视图会隐藏手机引用。只核对引用关系，正文仍须经过手机可见性与修订投影。
    const reference = db.prepare(`SELECT s.reply_message_id FROM mobile_submissions s
      LEFT JOIN message_references r ON r.source_message_id=s.message_id
      WHERE s.message_id=? GROUP BY s.message_id
      HAVING (s.reply_message_id IS NULL AND count(r.reference_id)=0)
        OR (count(r.reference_id)=1 AND r.role_id=? AND r.window_id=? AND r.target_kind='message'
          AND r.target_message_id=s.reply_message_id AND r.target_attachment_id IS NULL)`).pluck();
    for (const item of claimed) {
      if (reference.get(item.messageId,roleId,windowId) === undefined) forbidden();
      if (item.windowId !== windowId || item.channel !== "phone" || item.sourcePlatform !== "nowadays" ||
          (item.references?.length ?? 0) > 1 || claimed.length > 1 && (item.attachments?.length ||
          mobileReplyAttachment(db, executionId, item.messageId) !== null)) forbidden();
    }
    const attachmentId = mobileReplyAttachment(db, executionId, message.messageId);
    const attachments = message.attachments ?? [];
    if (attachmentId === undefined || attachments.length !== (attachmentId === null ? 0 : 1)) forbidden();
    const image = attachmentId ? mobileImageInfo(db, roleId, message.windowId, message.messageId) : undefined;
    if (attachmentId !== null &&
        (image?.attachmentId !== attachmentId || attachments[0]?.attachmentId !== attachmentId)) forbidden();
    const ref = reference.get(message.messageId,roleId,windowId);
    if (ref && !mobileQuotedEvidence(db, executionId)) forbidden();
    return { message: claimed.length === 1 ? message : { ...message,
      content: claimed.map(m => m.content).join("\n") }, image };
  }

  const { message: current, image } = authorize();
  const mode = replyMediaMode(db, current.messageId);
  const captionOnly = mode?.caption_only === 1;
  const quoted = mobileQuotedEvidence(db, executionId);
  const quote = quoted?.text;
  const owner = mobileExecutionOwner(db, executionId);
  const readMemory = () => owner && ctx.mobileCallContext?.(callOwner(owner, owner.chatId, roleId, windowId));
  const shared = desktop ?? (owner && ctx.mobileCognition?.prepare(db, roleId, windowId, "futureSms", owner.chatId));
  const remembered = readMemory();
  const stated = desktop ? nearbySceneTime([{ sender: "user", channel: "scene", content: current.content }]) : undefined;
  const readHistory = () => {
    if (!desktop) return mobileReplyContext(db, executionId, current.content, remembered ?? "", ctx.timeZone);
    const previous = new SceneLedgerStore(db, roleId).readonlyStoryTime(windowId, store.getExecutionStoryContext(executionId).dialogueMode);
    const { at, historyTime } = sceneTurnTime(previous, stated);
    const recent = desktopReplyHistory(db, roleId, windowId, current.sequence, historyTime);
    // 本地原话也随派发和发布复查，删改后不能继续使用旧快照。
    return { recent, at, revision: JSON.stringify([previous, at, recent]), earlier: "", topic: "", topicRefs: [], topicRevision: undefined };
  };
  const history = readHistory();
  function checkMessage() {
    const latest = authorize();
    if (latest.message.content !== current.content || latest.image?.attachmentId !== image?.attachmentId ||
        latest.image?.sha256 !== image?.sha256) forbidden();
  }
  function checkCurrent() {
    checkMessage();
    shared?.check();
    if (JSON.stringify(mobileQuotedEvidence(db, executionId)) !== JSON.stringify(quoted)) forbidden();
    if (remembered && remembered !== readMemory()) forbidden();
    const latest = readHistory();
    if (history.revision !== latest.revision || history.topic !== latest.topic) forbidden();
  }
  function beforeModelDispatch() {
    checkCurrent();
    checkStopBoundary();
  }
  checkStopBoundary();
  const { initialRoleMeta, cardRuntime, resolvedPreset } = prepareRoleplayTurn({
    db: storage.business.db, store, execution, windowId, directDialogue: true,
    dialogueMode: "chat", replyChannel: "phone", cards: ctx.prompt.runtime.cards, resumedStage: undefined,
  });
  const { displayName, definitionPayload } = initialRoleMeta;
  const clock = localDateTimeLabelFromIso(ctx.now().toISOString(), ctx.timeZone);
  const card = cardRuntime.project({
    ...clock, channel: "phone", displayName, userMessages: [], personaOnly: true,
    userCallName: typeof definitionPayload.userCallName === "string" ? definitionPayload.userCallName : undefined,
  });
  const portrait = readonlyCognition(db, roleId, initialRoleMeta.builtinKey, card, "direct", current.content, resolvedPreset ?? undefined);
  const system = desktop ? [
    `你是「${displayName}」，正在和对方进行一对一的角色对话。只回应眼前的对话。`,
    desktop.text, "只回复对话正文，不能调用工具、操作电脑、委托任务、修改状态或记忆。不要声称执行过操作。"
  ].join("\n") : [
    `你是角色「${displayName}」，正在与对方单独发短信。`,
    portrait.identity, portrait.style, portrait.known,
    store.listClaimedMessages(executionId).length > 1 && "这些是对方按顺序连发的短信。结合最后一句理解整段情绪变化，只整体回复一次。",
    remembered, shared?.text, history.topic, quoted?.image && "引用短信只有图片标记和配文，未重新发送被引原图，不能编造其内容。", captionOnly && "图片未识别，本轮只根据配文继续，不得编造画面。",
    "只接这段短信里能知道的事。沿用自己的称呼和口吻，直接发简短口语，不写动作、旁白、心理、渠道标签或演出标记。",
    "本次只能回复文字，不能查其他会话、操作电脑、修改状态或代发消息。不要声称完成了这些操作。",
  ].filter(Boolean).join("\n");
  const messages: ModelMessage[] = history.recent.map(message => ({
    role: message.sender === "user" ? "user" : "assistant", content: message.text,
    source: { messageChannel: desktop ? "scene" : "phone", sentAt: message.createdAt },
  }));
  messages.push({
    role: "user", content: quote ? `[引用短信]\n${quote}\n[本条短信]\n${current.content}` : current.content,
    source: { messageChannel: desktop ? "scene" : "phone", sentAt: current.createdAt, currentUserRequest: true,
      media: { mediaIntent: image || captionOnly ? "currentImage" : quoted?.image ? "quotedImage" : history.topic ? "retainedImageTopic" : "none",
        mediaCount: image || quoted?.image ? 1 : 0,
        mediaRevision: !image && quoted?.image ? quoted.revision : !image && history.topicRevision ? history.topicRevision : Number(db.prepare("SELECT revision FROM mobile_message_versions WHERE message_id=?").pluck().get(current.messageId) ?? 0),
        imageAvailability: image && !captionOnly ? "authorized" : captionOnly || quoted?.image || history.topic ? "unavailable" : "none",
        imageDispatch: captionOnly || (!image && (quoted?.image || history.topic)) ? "omitted" : "notRequested" } },
  });

  // 只借用原有模型计量端口。工具和任务端口不交付真实写入能力。
  const { modelCalls } = turnHost(store, storage.business);
  const deps: Omit<TurnEngineDeps, "resolveModel" | "emitDelta"> = {
    executionChannel: desktop ? "desktop_rp_readonly" : "mobile",
    dispatchPolicy: "singleAttempt", replyOnly: true, capabilities: readOnlyCapabilities, tools: [], selectEvidence: () => [], purpose: "user_chat",
    ensureTask: forbidden, checkDispatch: forbidden, markToolDispatched: forbidden,
    taskSteps: {
      checkActive: (_, taskId) => { if (taskId !== null) forbidden(); },
      bind: forbidden, hasUnsettledAction: forbidden, failureStreak: forbidden,
    },
    toolCalls: {
      recover: forbidden, begin: forbidden, started: forbidden, dispatched: forbidden, background: forbidden,
      settle: forbidden, beginInternal: forbidden, settleInternal: forbidden,
    },
    // 不把二进制加入执行状态、历史或检查点。无视觉能力时由图统一向模型说明。
    ...(image && !captionOnly && { async prepareModelMessages(input, options) {
      if (options?.visionSupported === false) return [...input];
      checkMessage();
      const encoded = await mobileModelImage(storage, image, running.controller.signal);
      checkMessage();
      return input.map(item => item.role === "user" && item.source?.currentUserRequest === true
        ? { ...item, images: [encoded], source: { ...item.source,
          media: { ...item.source.media!, imageDispatch: "attached" as const } } } : item);
    } }),
    // 登记后还要等待代理解析。到实际发出请求时，用同一份授权与原文再核对一次。
    beforeModelDispatch,
    modelCalls: {
      ...modelCalls, attachWireCallIds: forbidden,
      start(call) {
        if (call.executionId !== executionId || call.taskId !== null || call.purpose !== "user_chat") forbidden();
        beforeModelDispatch();
        // 在首个模型请求前写依赖证明，崩溃后不可把共享检查点作为有工具的普通执行恢复。
        shared?.publish(executionId);
        if (history.topicRefs.length && owner) recordDelivery(db,roleId,executionId,
          "topic:" + owner.chatId,1,"futureSms",history.topicRefs);
        if (owner) ctx.mobileCognition?.reserve(owner.chatId, executionId);
        if (db.prepare(`SELECT 1 FROM mobile_bursts JOIN mobile_reply_batch_inputs USING(batch_id)
          WHERE message_id=?`).get(current.messageId)) {
          const firstDispatch = db.prepare(`UPDATE mobile_bursts SET phase='dispatched' WHERE phase='claimed' AND batch_id IN
            (SELECT batch_id FROM mobile_reply_batch_inputs WHERE message_id=?)`).run(current.messageId);
          if (firstDispatch.changes !== 1) forbidden();
        }
        return modelCalls.start(call);
      },
    },
    checkRunning, checkStopBoundary, signal: running.controller.signal, now: ctx.now,
    tokenCountCache: ctx.tokenCountCache,
    ...(ctx.onModelCallFinished && { onModelCallFinished: ctx.onModelCallFinished }),
    ...(resolvedPreset?.sampling && { sampling: resolvedPreset.sampling }),
    systemPrompt: () => ({
      required: system, optional: history.earlier ? [history.earlier] : [], stripContinuityTags: true,
      dialogueClock: { today: clock.localDate, timeZone: ctx.timeZone },
    }),
    stripReplyChannelHeader: !mentionsReplyChannelLabel(current.content),
    inlinePerformanceTags: { spriteWhitelist: new Set() },
    inlineSceneTags: {},
    ...(resolvedPreset?.captureSpecs.length && { inlineCaptureTags: { specs: resolvedPreset.captureSpecs } }),
  };
  return {
    displayName, messages, deps, shared, readonlyStoryTime: "at" in history ? history.at : undefined,
    accept(result: AgentRunResult) {
      checkCurrent();
      if (result.taskId !== null || result.taskAction !== null ||
          result.rounds.length || Object.keys(result.statePatch).length || result.segment.stopKind !== null ||
          result.segment.successfulToolCalls || result.segment.progressNotes) forbidden();
      const text = desktop ? result.text.trim() : phoneSpeech(result.text, { preserveChannelLabels: true });
      if (!text) throw new ModelRequestFailedError("模型没有产生可保存的短信文字", { reason: "EMPTY_RESPONSE" });
      return text;
    },
  };
}
