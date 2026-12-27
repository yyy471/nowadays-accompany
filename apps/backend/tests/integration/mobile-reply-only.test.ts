import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { findAgentEvidence } from "../../src/application/conversation/conversation-history.js";
import { selectCycleHistory, tryCommitWindowSummary } from "../../src/application/conversation/window-context-cycle.js";
import type { TurnEngineDeps } from "../../src/application/conversation/turn-engine.js";
import type { AgentExecutionState } from "../../src/domain/conversation.js";
import { storeMobileInput } from "../../src/storage/role/mobile-history.js";
import { createFixture, createFixtureWithModel, GatedChatModel, ScriptedChatModel, seedEvent, withStorage,
  type Fixture } from "../fixtures/conversation-fixture.js";

function send(f: Fixture, text: string, fromSequence = 1) {
  const { roleId, windowId } = f;
  const { source } = withStorage(f, ({ business }) => business.db.transaction(() => storeMobileInput(business, {
    kind: "direct", windowId, chatId: "chat", canSend: true, fromSequence,
    peer: { roleId, memberId: "role", name: "阿澄" },
  }, { hostId: "host", deviceId: "device", chatId: "chat", submissionId: randomUUID(), text }, () => true))());
  f.app.conversation.notifyMobileMessage(roleId, windowId);
  return source;
}

test("手机原文与回声不会经带权限的任务续行检索或滚动摘要重新带入，跨段摘要可提交", async t => {
  const f = createFixture(["原回复。", "海边密语回复。", "新回复。"].map(text =>
    [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }]));
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  app.conversation.setMobileAuthorization(() => true);
  const desktop = async (content: string) => {
    app.conversation.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays", channel: "phone" });
    await app.conversation.waitForIdle(roleId);
  };
  await desktop("第一轮");
  const mobile = send(f, "海边密语");
  await app.conversation.waitForIdle(roleId);
  await desktop("本地后续");
  withStorage(f, ({ business: { db } }) => {
    const matches = findAgentEvidence(db, { roleId, windowId, taskId: randomUUID(), scope: "window" },
      "海边密语 " + mobile.messageId, [], true, undefined, true);
    assert.doesNotMatch(JSON.stringify(matches), /海边密语/);
    const now = new Date().toISOString();
    const cycle = selectCycleHistory(db, roleId, windowId, new Set(), now, { baseMessages: 2, triggerNewMessages: 2 }, true);
    assert.doesNotMatch(JSON.stringify(cycle.messages), /海边密语/);
    const plan = cycle.compaction;
    assert.ok(plan);
    assert.equal(plan.proposedLeftSequence, plan.targetCoveredUntilSequence + 3);
    assert.ok(tryCommitWindowSummary(db, {
      windowId, roleId, now, summaryText: "电脑首轮交流", expectedSummaryVersion: cycle.state.summaryVersion,
      coveredUntilSequence: plan.targetCoveredUntilSequence, proposedLeftSequence: plan.proposedLeftSequence,
      latestCommittedSequence: plan.latestCommittedSequence,
    }).committed);
  });
});

test("手机只把角色卡及已授权短信交给模型，越界工具调用不派发、不回放，桌面短信保留工具", async t => {
  const seen: TurnEngineDeps[] = [];
  const f = createFixture([
    [
      { type: "text_delta", text: "[短信]\n我在。[[nd:scene]]{\"private\":true}[[/nd:scene]]" },
      { type: "tool_call", callId: "unexpected", name: "state_update", arguments: { patch: { mood: "越界" } } },
      { type: "completed", stopReason: "tool_calls", rawResponse: { unsafe: "越界" },
        continuation: { protocol: "openai-chat", baseUrl: "", modelName: "offline-chat", items: [{ tool: "越界" }] } },
    ],
    [{ type: "text_delta", text: "好的。" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: "在电脑上。" }, { type: "completed", stopReason: "stop" }],
  ], {
    createTurnEngine(deps, checkpoints) {
      seen.push(deps);
      if (!deps.replyOnly) return new AgentGraphRunner(deps, checkpoints);
      // 即使宿主误装了工具目录，图也必须在读取目录前拒绝。
      return new AgentGraphRunner({ ...deps, get tools(): never { throw new Error("UNEXPECTED_TOOL_CATALOG"); } }, checkpoints);
    },
  });
  t.after(() => f.close());
  const { roleId, windowId, app } = f;
  app.conversation.setMobileAuthorization(() => true);
  for (const [content, channel, sourcePlatform] of [
    ["授权前短信", "phone", "nowadays"], ["现场私事", "scene", "nowadays"], ["异平台私信", "phone", "qq"],
  ] as const) seedEvent(f, { content, channel, sourcePlatform, title: content, summary: content, occurredAt: new Date().toISOString() });
  const current = send(f, "你在吗？", 2);
  await app.conversation.waitForIdle(roleId);
  const model = f.model as ScriptedChatModel;
  assert.equal(model.requests.length, 1);
  const request = model.requests[0]!;
  assert.match(request.system, /阿澄/);
  assert.doesNotMatch(JSON.stringify(request), /授权前短信|现场私事|异平台私信|平静|state_update|worldbook_lookup/);
  assert.deepEqual(request.messages.map(m => m.content), ["你在吗？"]);
  assert.deepEqual(request.tools, []);
  const deps = seen[0]!;
  assert.equal(deps.replyOnly, true);
  assert.deepEqual(deps.tools, []);
  assert.throws(deps.ensureTask, { code: "MOBILE_REPLY_ONLY" });
  assert.throws(() => deps.checkDispatch?.(), { code: "MOBILE_REPLY_ONLY" });
  withStorage(f, ({ business, checkpoint }) => {
    const { db } = business;
    const id = db.prepare("SELECT processed_by_execution_id FROM messages WHERE message_id=?").pluck().get(current.messageId) as string;
    assert.ok(id);
    assert.deepEqual(db.prepare("SELECT channel, content, status FROM messages WHERE execution_id=? AND sender='assistant'").get(id),
      { channel: "phone", content: "我在。", status: "completed" });
    assert.equal(db.prepare("SELECT count(*) FROM tasks").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM tool_calls").pluck().get(), 0);
    assert.equal(business.getRole(roleId).state.mood, "平静");
    assert.deepEqual(db.prepare("SELECT task_id,status,raw_response_json FROM model_calls WHERE execution_id=?").get(id),
      { task_id: null, status: "succeeded", raw_response_json: null });
    const saved = checkpoint.loadLatestCheckpoint(id);
    assert.equal(saved?.nextNode, "done");
    assert.doesNotMatch(JSON.stringify(saved), /越界|state_update|现场私事|异平台私信/);
  });
  send(f, "那就好", 2);
  await app.conversation.waitForIdle(roleId);
  const history = model.requests[1]!.messages;
  assert.deepEqual(history.map(m => m.role), ["user", "assistant", "user"]);
  assert.deepEqual(history.map(m => m.content.split("\n").at(-1)), ["你在吗？", "我在。", "那就好"]);
  app.conversation.submitMessage(roleId, windowId, {
    content: "桌面短信", submissionId: randomUUID(), sourcePlatform: "nowadays", channel: "phone",
  });
  await app.conversation.waitForIdle(roleId);
  assert.ok(model.requests[2]!.tools.some(tool => tool.name === "state_update"));
  assert.doesNotMatch(JSON.stringify(model.requests[2]!.messages), /你在吗？|我在。|那就好/);
});

test("手机在模型返回期间撤权，结算调用但不提交正文，也不阻塞桌面消息", { timeout: 15_000 }, async t => {
  const model = new GatedChatModel("不可见的手机");
  const f = createFixtureWithModel(model);
  t.after(async () => { model.release.resolve(); await f.close(); });
  const { roleId, windowId, app } = f;
  let allowed = true;
  app.conversation.setMobileAuthorization(() => allowed);
  send(f, "现在有空吗？");
  await model.started.promise;
  allowed = false;
  model.release.resolve();
  await app.conversation.waitForIdle(roleId);
  withStorage(f, ({ business: { db } }) => {
    assert.deepEqual(db.prepare("SELECT status, task_id FROM model_calls").all(), [{ status: "succeeded", task_id: null }]);
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE sender='assistant' AND status='completed'").pluck().get(), 0);
    assert.equal(db.prepare("SELECT status FROM executions").pluck().get(), "failed");
  });
  app.conversation.submitMessage(roleId, windowId, {
    content: "桌面恢复发言", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  await app.conversation.waitForIdle(roleId);
  assert.equal(model.requests.length, 2);
  assert.equal(app.services.messages.list(roleId, windowId, null, 10).items.at(-1)?.content, "新回复");
});

test("手机短信在模型派发前遇到停止，释放原件且不建任务，恢复后重新鉴权并只答一次", async t => {
  let beforeDispatch = () => {};
  const f = createFixture([[{ type: "text_delta", text: "回来啦。" }, { type: "completed", stopReason: "stop" }]], {
    createTurnEngine(deps, checkpoints) {
      return new AgentGraphRunner({
        ...deps,
        systemPrompt(...args) {
          const prompt = deps.systemPrompt(...args);
          beforeDispatch();
          return prompt;
        },
      }, checkpoints);
    },
  });
  t.after(() => f.close());
  const { roleId, app } = f;
  const model = f.model as ScriptedChatModel;
  let authorizations = 0;
  app.conversation.setMobileAuthorization(() => { authorizations++; return true; });
  beforeDispatch = () => {
    beforeDispatch = () => {};
    app.services.activity.requestStop(roleId);
  };
  const original = send(f, "在吗");
  await app.conversation.waitForQuiescent(roleId);
  assert.equal(app.services.activity.view(roleId).state, "stopped");
  assert.equal(model.requests.length, 0);
  withStorage(f, ({ business: { db } }) => {
    assert.equal(db.prepare("SELECT status FROM executions").pluck().get(), "paused");
    assert.equal(db.prepare("SELECT count(*) FROM tasks").pluck().get(), 0);
    assert.deepEqual(db.prepare("SELECT claimed_by_execution_id,processed_by_execution_id FROM messages WHERE message_id=?")
      .get(original.messageId), { claimed_by_execution_id: null, processed_by_execution_id: null });
  });
  const prior = authorizations;
  app.services.activity.resume(roleId);
  await app.conversation.waitForIdle(roleId);
  assert.ok(authorizations > prior);
  assert.equal(model.requests.length, 1);
  assert.deepEqual(model.requests[0]!.tools, []);
  assert.deepEqual(app.services.messages.list(roleId, f.windowId, null, 10).items.map(m => m.content), ["在吗", "回来啦。"]);
});

test("只读图拒绝工具节点、带任务或补丁的检查点，也不能绕过入口派发", async t => {
  const entries: TurnEngineDeps[] = [];
  const f = createFixture([[{ type: "text_delta", text: "收到" }, { type: "completed", stopReason: "stop" }]], {
    createTurnEngine(deps, checkpoints) {
      entries.push(deps);
      return new AgentGraphRunner(deps, checkpoints);
    },
  });
  t.after(() => f.close());
  f.app.conversation.setMobileAuthorization(() => true);
  send(f, "测试");
  await f.app.conversation.waitForIdle(f.roleId);
  const saved = withStorage(f, ({ checkpoint, business }) => {
    const id = business.db.prepare("SELECT execution_id FROM executions WHERE status='completed'").pluck().get() as string;
    return checkpoint.loadLatestCheckpoint(id);
  });
  assert.ok(saved);
  const { executionId, roleId, windowId } = saved.state;
  const input = { executionId, roleId, windowId, resume: true, taskId: null, messages: [] };
  for (const [nextNode, patch] of [
    ["tools", {}], ["done", { taskId: "desktop" }], ["done", { statePatch: { mood: "越界" } }],
    ["done", { pendingCalls: [{ wireCallId: "one", name: "state_update", arguments: {} }] }],
    ["model", { messages: [{ role: "user", content: "不可信的私信" }] }],
  ] satisfies Array<["tools" | "model" | "done", Partial<AgentExecutionState>]>) {
    const graph = new AgentGraphRunner(entries[0]!, {
      loadLatestCheckpoint: () => ({ ...saved, nextNode, state: { ...saved.state, ...patch } }),
      saveCheckpoint: () => assert.fail("不应推进无效检查点"),
    });
    await assert.rejects(graph.run(input), { code: "REPLY_ONLY_STATE_INVALID" });
    await assert.rejects(graph.toolsNode(saved.state), { code: "REPLY_ONLY_TOOL_FORBIDDEN" });
  }
  assert.equal((f.model as ScriptedChatModel).requests.length, 1);
});
