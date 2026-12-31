import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ExperienceResolver } from "../../src/application/memory/experience-resolver.js";
import { MemoryService } from "../../src/application/memory/memory-service.js";
import type { FactCandidate } from "../../src/domain/memory-fact.js";
import type { MemoryEvidenceInput, MemoryModelPort } from "../../src/domain/memory.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { MemoryFactStore } from "../../src/storage/memory/memory-fact-store.js";
import { MemoryStore } from "../../src/storage/memory/memory-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const now = "2026-12-18T07:30:00.000Z";
const until = "2026-12-19T00:00:00.000Z";

function fixture(t: TestContext) {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role;
  const roleId = randomUUID();
  const { window: { windowId } } = role.createRoleRecord({
    roleId, displayName: "卫弦", definitionText: "天文馆的放映师。", definitionPayload: {}, initialState: {},
  });
  const turns = new ConversationStore(db, roleId);
  const memory = new MemoryStore(db);
  const facts = new MemoryFactStore(db, roleId);
  const turn = (minute: number, line: string, content: string, channel: "phone" | "scene" = "scene") => {
    const at = new Date(Date.parse(now) - minute * 60_000).toISOString();
    role.submitMessage(roleId, windowId, { channel, content: line, submissionId: randomUUID(), sourcePlatform: "nowadays" }, at);
    const { executionId } = turns.beginExecution({ windowId, now: at })!.execution;
    turns.commitConversation({ executionId, content, statePatch: {}, now: at });
  };
  async function organize(form: MemoryModelPort["form"], stale = false) {
    // 让窗口向前走一轮，留出实际仍可重新生成的末轮。
    turn(1, "大厅有几台放映机？", "“两台，轮班。”");
    const service = new MemoryService(memory, { form }, { now: () => new Date(now) });
    service.enqueueManual(roleId);
    const result = await service.runBatch(roleId, { includeAllPending: true });
    assert.equal(result.status, stale ? "partial" : "completed", JSON.stringify(result));
    if (stale) assert.deepEqual(result.issues, [{ path: "decisions.1", code: "MEMORY_FACT_STALE" }]);
    const current = facts.current({ timeDomain: "real_utc", at: now });
    return new ExperienceResolver(db, roleId).prompt({ briefs: [], facts: current }, now).memoryFacts;
  }
  return { turn, organize, facts };
}

function proposal(source: MemoryEvidenceInput, predicate: string, value: string, modality: FactCandidate["modality"] = "fact") {
  return { kind: "add", candidate: {
    subjectId: "player", predicate, value, scopeKey: "direct", cardinality: "single", timeDomain: "real_utc",
    modality, validFrom: source.occurredAt, ...(modality === "transient" && { validTo: until }),
    confidence: 0.95, sourceEvidenceIds: [source.evidenceId],
  } };
}

test("现场动作可记下，放映师的误读只留作推测，不能变成当事人的决定、计划或暂态", async t => {
  const { turn, organize, facts } = fixture(t);
  turn(10, "*我把试映券塞回了信封。*", "“看来你打算退出首映。是嫌穹幕太晃？”");
  const lines = await organize(async ({ evidence: [action, reply] }) => ({
    operations: [],
    decisions: [
      proposal(action!, "票券", "试映券塞回了信封"),
      proposal(action!, "出席决定", "退出首映"),
      proposal(reply!, "出席安排", "退出首映", "plan"),
      proposal(reply!, "当下感受", "嫌穹幕太晃", "transient"),
      proposal(reply!, "出席决定", "退出首映", "speculation"),
    ],
  }));
  assert.deepEqual(lines, ["[fact] player · 票券 · 试映券塞回了信封"]);
  assert.deepEqual(facts.history("player", "出席决定").map(f => [f.modality, f.status]), [["speculation", "candidate"]]);
});

test("动作旁的另一个问题不能替角色猜测作证，同时引用双方时仍能保留本人说出的安排", async t => {
  const { turn, organize } = fixture(t);
  turn(12, "*我把遮光帘拉上。*“温度计在哪儿？”", "“你要在这里过夜？”");
  turn(6, "我晚上去北塔校钟。", "“北塔的楼梯挺陡的。”");
  const lines = await organize(async ({ evidence: [action, guess, own, reminder] }) => {
    const inferred = proposal(action!, "夜宿", "在这里过夜", "plan");
    inferred.candidate.sourceEvidenceIds.push(guess!.evidenceId);
    const plan = proposal(own!, "行程", "晚上去北塔校钟", "plan");
    plan.candidate.sourceEvidenceIds.push(reminder!.evidenceId);
    return { operations: [], decisions: [inferred, plan, proposal(action!, "动机", "防备有人偷看")] };
  });
  assert.deepEqual(lines, ["[plan] player · 行程 · 晚上去北塔校钟"]);
});

test("同批倒序整理不得用旧原件覆盖最新改口，保留本人转述成第三人称的计划和状态", async t => {
  const { turn, organize } = fixture(t);
  turn(8, "我的座位是丙排。", "“我去拿座位图。”");
  turn(2, "*我把座号翻给他看。*“印反了，我的座位是戊排。我明早来调镜头，眼下有点晕。”", "“坐一会儿吧。”");
  const lines = await organize(async ({ evidence: [earlier, , later] }) => {
    const stale = proposal(earlier!, "座位", "丙排");
    stale.candidate.validFrom = later!.occurredAt;
    return { operations: [], decisions: [
      proposal(later!, "座位", "戊排"), stale,
      proposal(later!, "安排", "玩家次日早晨调镜头", "plan"),
      proposal(later!, "身体", "有点晕", "transient"),
    ] };
  }, true);
  assert.deepEqual(lines.sort(), [
    "[fact] player · 座位 · 戊排", "[plan] player · 安排 · 玩家次日早晨调镜头", "[transient] player · 身体 · 有点晕",
  ]);
});

test("不把现场的括号动作、反问、转述或否认写反，手机星号仍按短信正文归纳", async t => {
  const { turn, organize } = fixture(t);
  turn(15, "（我用手背挡住了号牌。）", "“这边有点亮。”");
  turn(14, "我会把名额让出去？", "“我随口问的。”");
  turn(13, "店主说：“我去支摊。”", "“在后街吗？”");
  turn(12, "我并没有参加夜市。", "“怪不得没碰上。”");
  turn(8, "*我下星期去陈列室换灯泡*", "带个手电。", "phone");
  const lines = await organize(async ({ evidence: [action, , question, , hearsay, , denied, , text] }) => ({
    operations: [], decisions: [
      proposal(action!, "选择", "隐去身份"), proposal(question!, "名额", "把名额让出去", "plan"),
      proposal(hearsay!, "开张", "去支摊", "plan"), proposal(denied!, "去处", "参加夜市"),
      proposal(denied!, "夜市", "没有参加夜市"), proposal(text!, "维修", "下周更换陈列室灯泡", "plan"),
    ],
  }));
  assert.deepEqual(lines.sort(), ["[fact] player · 夜市 · 没有参加夜市", "[plan] player · 维修 · 下周更换陈列室灯泡"]);
});

test("整理单句也须有当事人的依据，另一人的偏好、不同事项和删掉前提的应允不能填进本人档案", async t => {
  const { turn, organize } = fixture(t);
  turn(22, "于桐喜欢夜航。", "她还常出海？", "phone");
  turn(18, "我住在水闸旁边。", "那儿风大。", "phone");
  turn(13, "【场景：趸船】“我答应守下半夜，前提是你能来接班。”", "“我还得问问。”");
  turn(11, "“我喜欢雨天的江面。”", "“看不见对岸的那种？”");
  const lines = await organize(async ({ evidence: [other, , home, , terms, , own] }) => ({
    operations: [], decisions: [
      proposal(other!, "爱好", "喜欢夜航"), proposal(home!, "行程", "离开河港", "plan"),
      proposal(home!, "住处", "水闸旁边"), proposal(terms!, "夜班", "答应守下半夜", "plan"),
      proposal(terms!, "守夜条件", "答应守下半夜，前提是你能来接班", "plan"),
      proposal(own!, "风景", "喜欢雨天的江面"),
    ],
  }));
  assert.deepEqual(lines.sort(), [
    "[fact] player · 住处 · 水闸旁边", "[fact] player · 风景 · 喜欢雨天的江面",
    "[plan] player · 守夜条件 · 答应守下半夜，前提是你能来接班",
  ]);
});
