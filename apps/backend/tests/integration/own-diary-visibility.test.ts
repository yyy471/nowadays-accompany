import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadAgentTools } from "../../src/application/conversation/agent-tools.js";
import { ConversationPromptBuilder } from "../../src/application/conversation/conversation-prompt-builder.js";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { MemoryQueryService } from "../../src/application/memory/memory-query-service.js";
import { directAudience, type ExperienceAudience } from "../../src/domain/experience-visibility.js";
import type { ModelEvent, ModelMessage, ModelRequest } from "../../src/domain/model.js";
import { DiaryWriteJournalStore } from "../../src/storage/memory/diary-write-journal-store.js";
import { linkedDiary } from "../../src/storage/memory/linked-diary-store.js";
import { createFixture, createFixtureWithModel, ScriptedChatModel, seedEvent } from "../fixtures/conversation-fixture.js";

test("直聊自动召回不因时段或日常动作反复带出私记，明确问及同一件事时仍可回想", async t => {
  let at = "2032-05-07T14:45:00.000Z";
  const now = () => new Date(at);
  const f = createFixture([], { now });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const audience = directAudience(roleId, windowId, "phone");
  const event = seedEvent(f, { occurredAt: at, content: "留下了两盏台灯。", title: "台灯", summary: "仓库有两盏台灯。" });
  const diary = app.services.memory.createDiary(roleId, {
    content: "下午下班，拿着独角戏的报名表走到门前又退了出来。还没告诉搭档。",
  });
  at = "2032-05-08T02:15:00.000Z";
  const builder = new ConversationPromptBuilder({
    now, timeZone: "Asia/Shanghai", maxToolRounds: 2, autoRecallLimit: 4, memory: app.services.memory,
  });
  async function recall(content: string) {
    const { executionId } = app.roleAccess.withStore(roleId, ({ business }) =>
      business.createExecution({ roleId, windowId, triggerType: "user_message" }));
    const result = await builder.autoRecall(roleId, executionId, [
      { content, messageId: executionId, windowId, sourcePlatform: "nowadays", sequence: 1, createdAt: at },
    ], [], "", false, undefined, now(), audience);
    assert.equal(result.warning, null);
    return result.briefs;
  }
  assert.deepEqual((await recall("下午，帮我找找那两盏台灯。")).map(b => b.id), [event.eventId]);
  assert.deepEqual(await recall("下班，去挑个水壶？"), []);
  const [hit] = await recall("报名表，还想再填一次吗？");
  assert.equal(hit?.id, diary.diaryId);
  assert.equal(hit?.snippet, diary.content);
});

test("向量相似不能单独带回不相干的私人正文，显式语义检索仍可用", async t => {
  const sent: string[] = [];
  const f = createFixture([], { embeddingPort: {
    modelKey: "offline-equal",
    async embed(texts) {
      sent.push(...texts);
      return texts.map(() => new Float32Array([1, 0]));
    },
  } });
  t.after(() => f.close());
  const { app: { services: { memory } }, roleId, windowId } = f;
  const diary = memory.createDiary(roleId, { content: "给最后那场演唱会录的唱片，我还没敢拆封。" });
  const audience = directAudience(roleId, windowId, "scene");
  const directText = "列个买菜清单。";
  const auto = await memory.searchHybrid(roleId, { query: directText }, { mode: "auto", directText, audience });
  assert.deepEqual(auto.items, []);
  assert.ok(!sent.some(text => text.includes(diary.content)));
  const manual = await memory.searchHybrid(roleId, { query: "旧专辑" });
  assert.equal(manual.items[0]?.id, diary.diaryId);
  assert.ok(!JSON.stringify(manual).includes("diaryHash"));
});

test("独处日记只有本人私下可查，工具回执带来源，同毫秒改写也撤下旧摘录", async t => {
  const at = "2035-04-15T12:40:00.000Z";
  const f = createFixture([], { now: () => new Date(at) });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const { roleAccess, appStore, services: { memory } } = app;
  const audience = directAudience(roleId, windowId, "phone");
  const { executionId, workspaceDir } = roleAccess.withStore(roleId, ({ business, paths }) => ({
    executionId: business.createExecution({ roleId, windowId, triggerType: "autonomous" }).executionId,
    workspaceDir: paths.workspaceDir,
  }));
  const catalog = await loadAgentTools({
    appRoot: f.root, roleId, appStore, roleAccess, workspaceDir, memory, audience, soloActivity: true,
  });
  t.after(() => catalog.close());
  const ctx = { roleId, windowId, executionId, taskId: null, autonomous: true, signal: new AbortController().signal };
  const write = catalog.tools.find(tool => tool.name === "memory_write")!;
  const query = catalog.tools.find(tool => tool.name === "memory_query")!;
  const entry = "摔坏了师姐的眼镜，决定先自己去修。";
  const result = await write.execute({ action: "diary", content: entry }, { ...ctx, toolCallId: "spectacles" });
  assert.equal(result.status, "success");
  const { diaryId } = result.adaptedResult as { diaryId: string };
  const provenance = (id: string) => roleAccess.withStore(roleId, ({ business }) =>
    new DiaryWriteJournalStore(business.db, roleId).getByOperationId(id)?.metadata.soloEntry);
  assert.deepEqual(provenance("diary:spectacles"), { executionId });
  memory.createDiary(roleId, { content: "清点零钱。", operationId: "diary:counter" });
  assert.equal(provenance("diary:counter"), undefined);

  const project = (message: ModelMessage, scope: ExperienceAudience = audience) => roleAccess.withStore(roleId, ({ business }) =>
    new ExperienceResolver(business.db, roleId, scope).projectMessages([message], at)[0]!);
  const outcomes = [
    await query.execute({ action: "search", query: "眼镜" }, ctx),
    await query.execute({ action: "diary", diaryId }, ctx),
  ];
  const receipts = outcomes.map((outcome): ModelMessage => {
    assert.equal(outcome.status, "success");
    assert.ok(outcome.memoryReads?.[0]?.diaryHash);
    assert.ok(!JSON.stringify([outcome.adaptedResult, outcome.rawResponse]).includes("diaryHash"));
    return { role: "tool", toolName: "memory_query", toolCallId: "read", source: { memoryReads: outcome.memoryReads },
      content: JSON.stringify({ status: outcome.status, result: outcome.adaptedResult }) };
  });
  // 同一份无版本的旧搜索回执，只有仍能核对到当前正文时才可回放。
  receipts.push({ ...receipts[0]!, source: {} });
  for (const receipt of receipts) {
    const projected = project(receipt);
    assert.match(projected.content, /眼镜/);
    assert.match(projected.content, /私人日记/);
    assert.ok(!JSON.stringify(projected).includes("diaryHash"));
  }
  for (const scope of [
    { ...audience, presentIds: [...audience.presentIds, "guest"] },
    { ...audience, recipientIds: ["guest"] },
    { ...audience, scope: { kind: "room", roomId: "porch", revision: 2 } },
    { ...audience, scope: { kind: "exchange", sessionId: "call" } },
  ] satisfies ExperienceAudience[]) {
    assert.deepEqual(memory.search(roleId, { query: "师姐" }, { mode: "agent", audience: scope }).items, []);
    assert.throws(() => memory.getDiarySegment(roleId, diaryId, { audience: scope }), { code: "MEMORY_EVIDENCE_NOT_VISIBLE" });
    assert.match(project(receipts[0]!, scope).content, /MEMORY_EVIDENCE_NOT_VISIBLE/);
  }
  memory.updateDiary(roleId, diaryId, { mode: "rewrite", content: "镜片没事，盒子磕了个角。" }, audience);
  for (const receipt of receipts) {
    const stale = project(receipt);
    assert.match(stale.content, /MEMORY_EVIDENCE_NOT_VISIBLE/);
    assert.deepEqual(stale.source?.memoryReads, []);
  }
  assert.match(memory.getDiarySegment(roleId, diaryId, { audience }).content, /镜片没事/);
});

function invoke(name: string, args: Record<string, unknown>): ModelEvent[] {
  return [{ type: "tool_call", name, arguments: args, callId: randomUUID() }, { type: "completed", stopReason: "tool_calls" }];
}

test("工作区变更后，旧概况和旧工具摘录退出下一轮请求，仍可查当前原文", async t => {
  let edit: () => void;
  let kept: string;
  const f = createFixture([
    invoke("memory_query", { action: "search", query: "天文台", types: ["diary"] }),
    () => {
      edit();
      return invoke("memory_query", { action: "diary", diaryId: kept });
    },
    [{ type: "text_delta", text: "看天气再说吧。" }, { type: "completed", stopReason: "stop" }],
  ], { now: () => new Date("2030-03-05T07:20:00.000Z"), batchDelayMs: 0, autonomyReflection: { enabled: false } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const { memory } = app.services;
  const workspace = app.roleAccess.withStore(roleId, s => s.paths.workspaceDir);
  const amended = memory.createDiary(roleId, { content: "天文台安排了夜班。钥匙藏在风箱里。" });
  const gone = memory.createDiary(roleId, { content: "想从天文台后门溜走，省得又撞见阿源。" });
  kept = memory.createDiary(roleId, { content: "天文台的风向标又转了。" }).diaryId;
  edit = () => {
    fs.writeFileSync(path.join(workspace, amended.relativePath), amended.content.replace("风箱", "纸盒"));
    fs.unlinkSync(path.join(workspace, gone.relativePath));
  };
  app.conversation.submitMessage(roleId, windowId, {
    content: "天文台，还想去看看吗？", sourcePlatform: "nowadays", channel: "phone", submissionId: randomUUID(),
  });
  await app.conversation.waitForQuiescent(roleId);
  const requests = (f.model as ScriptedChatModel).requests;
  assert.equal(requests.length, 3);
  assert.match(requests[0]!.turnContext ?? "", /风箱/);
  assert.match(JSON.stringify(requests[1]!.messages), /阿源/);
  assert.doesNotMatch(JSON.stringify(requests[2]), /风箱|阿源/);
  assert.match(JSON.stringify(requests[2]!.messages), /风向标/);
  assert.deepEqual(memory.search(roleId, { query: "天文台" }).items.map(i => i.id), [kept]);

  const sent: string[] = [];
  const hybrid = new MemoryQueryService(app.roleAccess, { resolveEmbeddingPort: () => ({
    modelKey: "offline-observatory",
    async embed(texts) { sent.push(...texts); return texts.map(() => new Float32Array([0, 1])); },
  }) });
  t.after(() => hybrid.close());
  const hits = await hybrid.searchHybrid(roleId, { query: "观星" });
  assert.deepEqual(hits.items.map(i => i.id), [kept]);
  assert.doesNotMatch(sent.join(" "), /风箱|阿源/);
  const page = memory.getDiarySegment(roleId, amended.diaryId, { audience: directAudience(roleId, windowId, "phone") });
  assert.match(page.content, /纸盒/);
  assert.equal(memory.search(roleId, { query: "纸盒" }).items[0]?.id, amended.diaryId);
});

test("工作区变更后，关联事件仍在，独处回顾不带回已改删的今日摘录和往日标题", async t => {
  let clock = Date.parse("2034-08-19T05:10:00Z");
  const now = () => new Date(clock);
  const steps: ModelEvent[][] = [];
  const requests: ModelRequest[] = [];
  const f = createFixtureWithModel({
    async *stream(request) {
      requests.push(request);
      const step = steps.shift();
      if (step) return yield* step;
      yield { type: "text_delta", text: "我得先回去一趟。" };
      yield { type: "completed", stopReason: "stop" };
    },
  }, { now, batchDelayMs: 0, timeZone: "Asia/Shanghai", autonomyReflection: {
    idleBaseMs: 86_400_000, idleJitterMaxMs: 0, eveningJitterMaxMs: 0, startupDelayBaseMs: 0, startupJitterMaxMs: 0,
  } });
  t.after(() => f.close());
  const { app, roleId, windowId } = f;
  const { eventId } = seedEvent(f, {
    content: "展柜留给你了。", title: "展柜", summary: "靠窗的展柜空出来了。", occurredAt: now().toISOString(),
  });
  steps.push(invoke("memory_write", { action: "diary", content: "要展示那幅山雀图，我还有点犹豫。", eventIds: [eventId] }),
    invoke("autonomy_finish", { outcome: "noted", digest: "写下一点感想。" }));
  app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(clock + 60_000).toISOString(), intent: "整理几张旧画。" });
  clock += 60_000;
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForQuiescent(roleId);
  const original = app.roleAccess.withStore(roleId, s => linkedDiary(s.business.db, roleId, windowId, eventId, now().toISOString()));
  assert.ok(original);
  const { memory } = app.services;
  const workspace = app.roleAccess.withStore(roleId, s => s.paths.workspaceDir);
  const old = memory.createDiary(roleId, { content: "去小溪边洗笔。", occurredAt: "2034-08-18T04:11:00Z" });
  memory.createDiary(roleId, { content: "今天试了新调的靛蓝。" });
  fs.writeFileSync(path.join(workspace, memory.getDiary(roleId, original.id).relativePath), "不参展了。");
  fs.unlinkSync(path.join(workspace, old.relativePath));
  clock += 60_000;
  app.conversation.submitMessage(roleId, windowId, {
    content: "展柜，你想用哪一层？", sourcePlatform: "nowadays", channel: "phone", submissionId: randomUUID(),
  });
  await app.conversation.waitForQuiescent(roleId);
  const direct = requests.at(-1)!;
  assert.match(direct.turnContext ?? "", /靠窗的展柜/);
  assert.doesNotMatch(JSON.stringify(direct), /山雀图/);
  clock = Date.parse("2034-08-19T13:05:00Z");
  const start = requests.length;
  app.conversation.refreshWakeTimer(roleId);
  const deadline = Date.now() + 8000;
  while (requests.length === start && Date.now() < deadline) await delay(20);
  await app.conversation.waitForQuiescent(roleId);
  const reflection = requests.slice(start).find(request => request.turnContext?.includes("晚间回顾时间"));
  assert.ok(reflection);
  assert.match(reflection.turnContext!, /靛蓝/);
  assert.doesNotMatch(JSON.stringify(reflection), /山雀图|小溪边/);
});
