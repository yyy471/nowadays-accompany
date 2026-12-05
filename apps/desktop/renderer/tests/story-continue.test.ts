// DL-203：故事续写入口判定与就地文案。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import * as target from "../src/conversation/story-continue.ts";
import type { MessagePageView, StoryContinueIntentView } from "../src/conversation/api-types.ts";
import { hydratePage } from "../src/conversation/session-snapshot.ts";
import { createEmptyState, type SessionContext } from "../src/conversation/session-types.ts";

const base = { dialogueMode: "story", storyAutoContinue: true, draft: "", busy: false } as const;

test("仅故事模式开启自动推进且输入为空时提供推进故事", () => {
  assert.equal(target.canOfferStoryContinue(base), true);
  assert.equal(target.canOfferStoryContinue({ ...base, dialogueMode: "chat" }), false);
  assert.equal(target.canOfferStoryContinue({ ...base, storyAutoContinue: false }), false);
  assert.equal(target.canOfferStoryContinue({ ...base, draft: "继续写" }), false);
  assert.equal(target.canOfferStoryContinue({ ...base, draft: "   " }), true);
  assert.equal(target.canOfferStoryContinue({ ...base, busy: true }), false);
});

test("故事等待文案区分停止、缺模型与排队，不复用消息回执措辞", () => {
  assert.match(target.storyWaitText("ROLE_STOPPED"), /角色已停止/);
  assert.match(target.storyWaitText("MODEL_MISSING"), /对话模型/);
  assert.match(target.storyWaitText("WINDOW_BLOCKED"), /无法续写/);
  assert.match(target.storyWaitText("QUEUE_PENDING"), /排队/);
  assert.match(target.storyWaitText(null), /等待处理/);
  assert.doesNotMatch(target.storyWaitText(null), /消息已接收/);
});

test("推进故事等待文本区分回执与续写", () => {
  assert.match(target.storySubmissionText(true), /提交/);
  assert.match(target.storySubmissionText(false), /续写/);
});

test("失败续写原因与服务端意图错误码对齐，未知错误保留通用提示", () => {
  assert.match(target.storyFailureText("STORY_MODE_REQUIRED"), /不是故事模式/);
  assert.match(target.storyFailureText("STORY_AUTO_CONTINUE_DISABLED"), /自动推进已关闭/);
  assert.match(target.storyFailureText("NEW_MESSAGE"), /取代/);
  assert.match(target.storyFailureText(null), /没有完成/);
});

test("整页重载后快照恢复同一失败续写意图，新轮次投影清空", () => {
  const intent: StoryContinueIntentView = {
    intentId: "intent-reload",
    roleId: "role",
    windowId: "window",
    submissionId: "submission",
    status: "failed",
    executionId: "execution",
    errorCode: "MODEL_REQUEST_FAILED",
    dialogueMode: "story",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  const state = createEmptyState();
  state.windowId = intent.windowId;
  const ctx = {
    state: { current: state },
    roleRef: { current: intent.roleId },
    rowIds: { current: null },
    source: { current: null },
    submissions: { current: new Map() },
    storySubmissions: { current: new Map() },
    draftConfirmationSequence: { current: 0 },
    emit: () => {},
    refresh: () => {}
  } as SessionContext;
  const page = (storyRetry: MessagePageView["storyRetry"]): MessagePageView => ({
    items: [],
    nextAfter: null,
    nextBefore: null,
    segments: [],
    activeReply: null,
    cursor: 0,
    storyRetry
  });
  // 重载后的后续读取仍得到同一意图；不可重试时服务端投影为 null，入口随之收起。
  hydratePage(ctx, page(intent));
  assert.deepEqual(state.storyRetry, { intentId: intent.intentId, errorCode: intent.errorCode });
  hydratePage(ctx, page(intent));
  assert.deepEqual(state.storyRetry, { intentId: intent.intentId, errorCode: intent.errorCode });
  hydratePage(ctx, page(null));
  assert.equal(state.storyRetry, null);
});

test("有附件时即使正文为空也走普通发送，不提供故事续写", () => {
  assert.equal(target.canOfferStoryContinue({ ...base, hasAttachments: true }), false);
  assert.equal(target.canOfferStoryContinue({ ...base, hasAttachments: false }), true);
});
