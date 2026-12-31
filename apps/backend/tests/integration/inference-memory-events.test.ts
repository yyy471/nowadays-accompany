import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import type { MemoryEvidenceInput } from "../../src/domain/memory.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { registerMessageEvidence, upsertEvidence } from "../../src/storage/memory/evidence.js";
import { MemoryFactStore } from "../../src/storage/memory/memory-fact-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

test("亲历的群聊中只有发言人自己的材料能证明玩家的承诺与进展，保留听众自己的疑虑", async t => {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role;
  const roleId = randomUUID(), roomId = randomUUID(), now = "2032-11-08T04:15:00.000Z";
  role.createRoleRecord({ roleId, displayName: "季维", definitionText: "民俗馆讲解员", definitionPayload: {}, initialState: {} });
  const register = (seq: number, actorId: string, content: string) => {
    const sourceId = randomUUID();
    db.prepare("INSERT INTO group_turn_mirrors VALUES(?,?,?,?,?,?,?,?,?)").run(sourceId, roomId, "馆藏", 1, seq,
      actorId === "player" ? null : actorId, actorId === "player" ? "访客" : "季维", content, now);
    upsertEvidence(db, { roleId, sourceKind: "group_turn", sourceId, windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt: now, localDate: now.slice(0, 10),
      room: { actorId, witnessIds: [roleId, "player"], recipientIds: [], revision: 1 } }, now);
  };
  register(1, roleId, "你愿意修补壁毯吗？");
  register(2, "player", "“我答应编写图录。”");
  register(3, "player", "我已经完成了木偶编号。");
  const memory = new MemoryStore(db);
  const impression = "我有点担心她会嫌费事。";
  const service = new MemoryService(memory, { async form({ evidence }) {
    const parts = ["用户已完成修补壁毯。", "用户答应编写图录。", "玩家已完成木偶编号。"];
    return { operations: [{
      op: "create_event", localKey: "exhibit", title: "用户答应修补壁毯", summary: parts.join(""),
      subjectiveExperience: impression, occurredAtStart: now, experienceDate: now.slice(0, 10),
      evidenceIds: evidence.map(e => e.evidenceId),
      claims: parts.map((text, index) => ({ kind: "observation", text, evidenceId: evidence[index]!.evidenceId })),
    }] };
  } }, { now: () => new Date(now) });
  service.enqueueManual(roleId);
  const result = await service.runBatch(roleId, { includeAllPending: true });
  assert.equal(result.status, "completed", JSON.stringify(result));
  const event = memory.listEvents(roleId)[0]!;
  assert.equal(event.summary, "用户答应编写图录。玩家已完成木偶编号。");
  assert.equal(event.subjectiveExperience, impression);
  assert.deepEqual(memory.listEventClaims(roleId, event.eventId).map(c => c.text), ["用户答应编写图录。", "玩家已完成木偶编号。"]);
  assert.doesNotMatch(JSON.stringify(memory.getSearchDocument(roleId, "event", event.eventId)), /修补壁毯/u);
});

test("检索正文不能把求助、角色猜测或别条记录的结果记成实践成功，仍保留失败和本人完成的事", async t => {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role;
  const roleId = randomUUID(), now = "2033-04-09T03:05:00.000Z";
  const { window: { windowId } } = role.createRoleRecord({
    roleId, displayName: "元朗", definitionText: "果园的看守人", definitionPayload: {}, initialState: {},
  });
  const messageIds = ["帮我把嫁接记录发送给农技站。", "我刚刚完成了果树挂牌。", "我给种植户发短信失败了。"].map(content =>
    role.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" }, now).message.messageId);
  registerMessageEvidence(db, { roleId, messageIds, executionId: null, now });
  const memory = new MemoryStore(db);
  const service = new MemoryService(memory, { async form({ evidence }) {
    const practice = (index: number, key: string, scope: string, outcome: string) => ({
      kind: "practice", text: key, evidenceId: evidence[index]!.evidenceId, practice: { key, scope, outcome },
    });
    return { operations: [{
      op: "create_event", localKey: "garden", title: "春季记事", summary: "聊了园里的活。",
      occurredAtStart: now, experienceDate: now.slice(0, 10), evidenceIds: evidence.map(e => e.evidenceId),
      claims: [
        practice(0, "分次寄送", "嫁接记录", "嫁接记录已经发送成功"),
        practice(0, "先分区", "挂牌", "已完成果树挂牌"),
        { kind: "observation", text: "用户同意发送整本嫁接记录。", evidenceId: evidence[0]!.evidenceId },
        practice(1, "编号", "果树挂牌", "用户刚刚完成了果树挂牌。"),
        practice(2, "通知", "联络种植户", "发短信失败了"),
      ],
    }] };
  } }, { now: () => new Date(now) });
  service.enqueueManual(roleId);
  const result = await service.runBatch(roleId, { includeAllPending: true });
  assert.equal(result.status, "completed", JSON.stringify(result));
  const id = memory.listEvents(roleId)[0]!.eventId;
  const body = memory.getSearchDocument(roleId, "event", id)!.body;
  assert.doesNotMatch(body, /发送成功|先分区|用户同意/u);
  assert.match(body, /用户刚刚完成了果树挂牌/u);
  assert.match(body, /发短信失败了/u);
});

test("同条消息中许可与另一个亲历结果各自取证，未执行的许可及引述不能充当结果", async t => {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role;
  const roleId = randomUUID();
  const { window: { windowId } } = role.createRoleRecord({
    roleId, displayName: "童野", definitionText: "乐器修复师", definitionPayload: {}, initialState: {},
  });
  const now = "2026-07-10T02:31:00.000Z";
  const messageIds = ["我允许你拆开琴盖。我刚刚完成了弓毛更换。", "店员说：“我答应来。我亲手完成了音柱校准。”"].map(content =>
    role.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" }, now).message.messageId);
  registerMessageEvidence(db, { roleId, messageIds, executionId: null, now });
  const memory = new MemoryStore(db);
  const service = new MemoryService(memory, {
    async form({ evidence: [own, reported] }) {
      const event = (source: MemoryEvidenceInput, title: string, summary: string) => ({
        op: "create_event", localKey: title, title, summary, occurredAtStart: source.occurredAt,
        experienceDate: source.localDate, evidenceIds: [source.evidenceId],
      });
      return { operations: [
        event(own!, "修复", "用户允许拆开琴盖。玩家刚刚完成了弓毛更换。用户已完成拆开琴盖。"),
        event(reported!, "转述", "用户亲手完成了音柱校准。"),
      ] };
    },
  }, { now: () => new Date(now) });
  service.enqueueManual(roleId);
  assert.equal((await service.runBatch(roleId, { includeAllPending: true })).status, "completed");
  const records = memory.listEvents(roleId);
  const accepted = records.find(e => e.title === "修复")!;
  assert.equal(accepted.summary, "用户允许拆开琴盖。玩家刚刚完成了弓毛更换。");
  assert.match(memory.getSearchDocument(roleId, "event", accepted.eventId)!.body, /完成了弓毛更换/u);
  assert.doesNotMatch(JSON.stringify(records), /用户亲手完成了音柱校准/u);
});

test("整理事件时仅保留动作、角色自己的理解和本人原话，标题与搜索也不把误读变成事实", async t => {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role;
  const roleId = randomUUID();
  const { window: { windowId } } = role.createRoleRecord({
    roleId, displayName: "池霁", definitionText: "篆刻师", definitionPayload: {}, initialState: {},
  });
  const turns = new ConversationStore(db, roleId);
  function turn(minute: number, line: string, content: string) {
    const now = new Date(Date.UTC(2026, 4, 8, 8, minute)).toISOString();
    role.submitMessage(roleId, windowId, { content: line, submissionId: randomUUID(), sourcePlatform: "nowadays" }, now);
    const { executionId } = turns.beginExecution({ windowId, now })!.execution;
    turns.commitConversation({ executionId, content, statePatch: {}, now });
  }
  turn(1, "（我把印泥盒推到窗边，擦了擦桌面。）", "“你是不是不肯刻自己的名字？那我替你挑一枚闲章？”");
  turn(2, "我亲手完成了印石打磨。", "“来，给我看看。”");
  turn(3, "“圆章我想留给妹妹。”", "“正好配她那本画册。”");
  turn(4, "（我看见管事举着量尺。）", "“他量得真仔细。”");
  turn(5, "她正在装订印谱。", "“书房里那位？”");
  turn(6, "案头这块是什么料子？", "“一块青田。”");
  const memory = new MemoryStore(db);
  const impression = "我还以为他不肯刻自己的名字。";
  const invalid = "用户拒绝署名";
  const presumed = "玩家已经同意代选闲章";
  const spoken = "圆章我想留给妹妹。";
  const service = new MemoryService(memory, {
    async form({ evidence }) {
      const event = (key: string, title: string, summary: string, first: MemoryEvidenceInput, ...rest: MemoryEvidenceInput[]) => ({
        op: "create_event", localKey: key, title, summary, occurredAtStart: first.occurredAt,
        experienceDate: first.localDate, evidenceIds: [first, ...rest].map(s => s.evidenceId),
      });
      const asFact = (source: MemoryEvidenceInput, value: string) => ({ kind: "add", candidate: {
        subjectId: "player", predicate: "分工", value, scopeKey: "direct", cardinality: "multiple", timeDomain: "real_utc",
        modality: "fact", validFrom: source.occurredAt, confidence: 1, sourceEvidenceIds: [source.evidenceId],
      } });
      return { decisions: [
        asFact(evidence[6]!, "举着量尺"), asFact(evidence[8]!, "正在装订印谱"), asFact(evidence[6]!, "看见管事举着量尺"),
      ], operations: [
        { ...event("a", invalid, "用户把印泥盒推到窗边。" + invalid + "。" + presumed + "。" + impression,
          evidence[0]!, evidence[1]!), subjectiveExperience: impression },
        event("b", "磨石", "玩家亲手完成了印石打磨。", evidence[2]!),
        { ...event("c", "圆章", "用户说：“" + spoken + "”", evidence[4]!, evidence[5]!),
          claims: [{ kind: "user_quote", text: spoken, evidenceId: evidence[4]!.evidenceId }] },
      ] };
    },
  }, { now: () => new Date("2026-05-08T08:10:00.000Z") });
  service.enqueueManual(roleId);
  const report = await service.runBatch(roleId, { includeAllPending: true });
  assert.equal(report.status, "completed", JSON.stringify(report));
  const facts = new MemoryFactStore(db, roleId);
  assert.deepEqual(facts.current({ timeDomain: "real_utc", at: "2026-05-08T08:10:00.000Z" }).map(f => f.value),
    ["看见管事举着量尺"]);
  const records = memory.listEvents(roleId);
  assert.equal(records.length, 3);
  const docs = records.map(e => memory.getSearchDocument(roleId, "event", e.eventId)!);
  const projected = JSON.stringify([records, docs, memory.listRecentEvents(roleId)]);
  for (const text of [invalid, presumed]) assert.ok(!projected.includes(text), text);
  const action = records.find(e => e.subjectiveExperience === impression)!;
  assert.equal(action.summary, "用户把印泥盒推到窗边。" + impression);
  for (const text of ["用户把印泥盒推到窗边", impression, "玩家亲手完成了印石打磨", "用户说：“" + spoken + "”"]) {
    assert.ok(docs.some(d => d.body.includes(text)), text);
  }
  // 下一次整理仍可引用原事件的动作，不能借新一轮的猜测把它补成玩家的选择。
  turn(12, "*我卷起围裙。*", "“这么快就定好字样了？”");
  turn(13, "这里有水池吗？", "“拐角那儿。”");
  const update = new MemoryService(memory, {
    async form({ evidence }) {
      return { operations: [{
        op: "update_event", eventId: action.eventId, expectedVersion: action.version,
        patch: { title: "玩家定好字样", summary: "用户把印泥盒推到窗边。用户卷起围裙。玩家定好字样。" },
        addEvidenceIds: evidence.slice(-2).map(s => s.evidenceId),
      }] };
    },
  }, { now: () => new Date("2026-05-08T08:16:00.000Z") });
  update.enqueueManual(roleId);
  assert.equal((await update.runBatch(roleId, { includeAllPending: true })).status, "completed");
  const revised = memory.getEvent(roleId, action.eventId);
  assert.equal(revised.title, action.title);
  assert.equal(revised.summary, "用户把印泥盒推到窗边。用户卷起围裙。");
  assert.doesNotMatch(JSON.stringify(memory.getSearchDocument(roleId, "event", action.eventId)), /玩家定好字样/u);
});
