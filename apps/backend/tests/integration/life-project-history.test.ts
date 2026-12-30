import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { BehaviorContextFactory } from "../../src/application/memory/behavior-context-factory.js";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import { MemoryInvalidationService } from "../../src/application/memory/memory-invalidation-service.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { selectAutonomyContext } from "../../src/storage/conversation/autonomy-record-store.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { registerWebReadingEvidence, sha256 } from "../../src/storage/memory/evidence.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const at = (day: number) => new Date(Date.UTC(2033, 2, day, 14)).toISOString();

function setup(t: TestContext) {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role;
  const roleId = randomUUID();
  const { window } = role.createRoleRecord({ roleId, displayName: "林予", definitionText: "替人代管过几家旧书铺。",
    definitionPayload: {}, initialState: {} });
  const { windowId } = role.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
  const autonomy = new AutonomyStore(db, roleId, "UTC");
  const conversation = new ConversationStore(db, roleId, "UTC");
  const projects = new LifeProjectService(db, roleId);
  function wake(day: number, content: string, proof?: { file: string } | { reading: string } | { draft: string }) {
    const now = at(day);
    const wake = autonomy.createWake({ kind: "scheduled", intent: "独处", scheduledAt: now, now });
    const { taskId, execution: { executionId }, activity } = autonomy.beginDueWake({ windowId, selectedWakeId: wake.wakeId, now })!;
    if (proof) {
      const toolName = "file" in proof ? "workspace_write" : "draft" in proof ? "material" : "web_read";
      const { toolCall: { toolCallId } } = role.beginToolCall({ roleId, taskId, executionId, stepKey: "solo", toolName, args: {} });
      role.saveToolResult({ roleId, toolCallId, status: "success", rawResponse: proof, now });
      if ("reading" in proof) {
        const model = randomUUID(), url = "https://example.test/edition", text = proof.reading;
        db.prepare(`INSERT INTO model_calls (model_call_id,role_id,execution_id,purpose,model_name,protocol,status,started_at)
          VALUES (?,?,?,'autonomous','offline','openai-chat','succeeded',?)`).run(model, roleId, executionId, now);
        db.prepare("INSERT INTO web_reading_deliveries VALUES (?,?, 'v1',0,?,?,?,?,?,?,?,?)")
          .run(roleId, url, text.length, text, toolCallId, model, windowId, taskId, executionId, now);
        const page = sha256(JSON.stringify([url, "v1"]));
        registerWebReadingEvidence(db, { roleId, executionId, windowId, taskId, now,
          sourceId: "web-reading:" + JSON.stringify([model, toolCallId, [[page, 0, text.length]]]) });
      }
      if ("draft" in proof) {
        db.prepare(`INSERT INTO material_revisions (project_id,revision,plan_json,files_json,execution_id,created_at)
          VALUES (?,1,'{}',?,?,?)`).run(randomUUID(), JSON.stringify([proof.draft]), executionId, now);
      }
    }
    conversation.commitConversation({ executionId, content, statePatch: {}, countsAsConversationRound: false, now });
    const step = projects.record(executionId, now);
    autonomy.updateActivity({ activityId: activity.activityId, status: "completed", summary: content, now });
    autonomy.completeWake({ wakeId: wake.wakeId, now });
    assert.ok(step);
    return step;
  }
  return { db, roleId, projects, wake, main: window.windowId };
}

test("玩家再提机会时能同时看到上回尝试和自己暂停，普通闲聊、独处、剧情和房间不带入", t => {
  const { db, roleId, projects, wake, main } = setup(t);
  wake(1, "我想试试陶艺。");
  const step = wake(2, "我试着写了陶艺的缩釉记录。", { file: "陶艺笔记.txt" });
  wake(3, "我决定先搁置陶艺。");
  const query = "窑房这周腾出了一天，要留给陶艺吗？";
  const audience = directAudience(roleId, main, "scene");
  const focus = { mode: "direct", query, userLine: query } as const;
  const direct = new BehaviorContextFactory(db, roleId, audience, focus).create({ briefs: [] }, at(12), 0);
  assert.ok("lifeProject" in direct && direct.lifeProject);
  const history = JSON.parse(direct.lifeProject);
  assert.equal(history.此前行动.性质, "尝试过");
  assert.equal(history.此前行动.未经核实的自述, step.description);
  assert.match(history.此前行动.回执, /工作区/u);
  assert.match(history.上次.摘记, /搁置/u);
  assert.doesNotMatch(direct.lifeProject, /想继续|仅有念头|下次想|留有草稿/u);
  assert.equal(projects.project(at(13)), undefined);
  assert.equal(projects.project(at(14), "今天冷不冷？"), undefined);
  const story = new BehaviorContextFactory(db, roleId, { ...audience, storyTime: "次日" }, focus);
  const room = new BehaviorContextFactory(db, roleId, { ...audience, scope: { kind: "room", roomId: "hall", revision: 1 },
    presentIds: [roleId, "player", "guest"] }, { mode: "room", channel: "scene", query });
  for (const context of [story, room]) assert.ok(!("lifeProject" in context.create({ briefs: [] }, at(15), 0)));
  assert.deepEqual(db.prepare("SELECT status,revision FROM life_projects").get(), { status: "paused", revision: 4 });
  assert.equal(db.prepare("SELECT count(*) FROM messages WHERE window_id=?").pluck().get(main), 0);
});

test("重新考虑和决定恢复均不等于动手，最近的阅读与再早的尝试分开", t => {
  const { projects, wake } = setup(t);
  wake(1, "我想学星图。");
  wake(2, "我试着写了星图坐标。", { file: "星图坐标.txt" });
  const read = wake(3, "我读了星图的投影误差说明。", { reading: "星图的投影误差在图边缘最明显。" });
  wake(4, "我决定重新考虑星图。");
  const first = JSON.parse(projects.project(at(5), "星图展今晚开幕，去吗？")!);
  assert.equal(first.此前行动.性质, "实际读过");
  assert.equal(first.此前行动.未经核实的自述, read.description);
  assert.match(first.此前行动.回执, /片段/u);
  assert.match(first.上次.摘记, /重新考虑/u);
  assert.equal(wake(6, "我决定重新捡起星图。").kind, "decision");
  const next = JSON.parse(projects.project(at(7), "星图要借一份吗？")!);
  assert.deepEqual(next.此前行动, first.此前行动);
  assert.match(next.上次.摘记, /重新捡起/u);
  wake(8, "我决定放弃星图。");
  assert.equal(projects.project(at(9), "新版星图到了。"), undefined);
  assert.equal(projects.project(at(10)), undefined);
});

test("草稿后的新念头不抹掉原稿，也不能替它定稿", t => {
  const { db, wake, projects } = setup(t);
  wake(1, "我对壁画感兴趣。");
  const draft = wake(2, "我写了壁画图录的初稿。", { draft: "壁画图录.md" });
  wake(3, "我打算重排壁画图录。");
  const history = JSON.parse(projects.project(at(6), "壁画图录收不收新照片？")!);
  assert.equal(history.此前行动.性质, "留有草稿");
  assert.equal(history.此前行动.未经核实的自述, draft.description);
  assert.match(history.此前行动.回执, /材料版本/u);
  assert.equal(history.上次.性质, "仅有念头");
  assert.equal(db.prepare("SELECT status FROM life_projects").pluck().get(), "working");
});

test("只想过就停下不添行动，暂停原话变动后不倒退到原本的兴趣", t => {
  const { db, wake, projects } = setup(t);
  wake(1, "我想学钟表修理。");
  const decision = wake(2, "我决定暂停钟表修理。");
  const history = JSON.parse(projects.project(at(4), "钟表修理班还剩两个名额。")!);
  assert.equal(history.此前行动, undefined);
  assert.match(history.上次.摘记, /暂停/u);
  db.prepare("UPDATE messages SET content=? WHERE execution_id=?").run("我决定暂停钟表修理。这句收回。", decision.executionId);
  assert.equal(projects.project(at(5), "钟表修理的书送谁好？"), undefined);
});

test("最近的行动原件撤销立即生效，不捡回更早的一次冒充最近尝试", t => {
  const { db, roleId, wake, projects } = setup(t);
  wake(1, "我想学榫卯。");
  wake(2, "我试着写了榫卯接头的尺寸。", { file: "榫卯接头.txt" });
  const latest = wake(3, "我试着写了榫卯接头的备料顺序。", { file: "榫卯备料.txt" });
  wake(4, "我决定重新考虑榫卯。");
  const id = db.prepare("SELECT evidence_id FROM experience_derivations WHERE target_kind='project_step' AND target_id=?")
    .pluck().get(latest.id) as string;
  const invalidation = new MemoryInvalidationService(db, roleId);
  assert.equal(invalidation.revoke(id, "test_withdrawn", at(5)), true);
  assert.equal(projects.project(at(6), "榫卯还想试么？"), undefined);
  invalidation.drain(at(7));
  assert.equal(db.prepare("SELECT status FROM life_projects").pluck().get(), "blocked");
  assert.equal(projects.project(at(8), "这副榫卯是松了吗？"), undefined);
});

test("想重新开始仍是打算，不能据此声称已复工或借用别人名下的行动", t => {
  const { db, projects, wake } = setup(t);
  wake(1, "我想试试航模。");
  const attempt = wake(2, "我试着写了航模的配重方案。", { file: "航模配重.md" });
  wake(3, "我决定暂停航模。");
  wake(4, "我想重新捡起航模。");
  const record = JSON.parse(projects.project(at(5), "周日带航模去河堤吗？")!);
  assert.equal(record.此前行动.未经核实的自述, attempt.description);
  assert.match(record.此前行动.回执, /工作区/u);
  assert.match(record.上次.性质, /打算/u);
  assert.match(record.上次.摘记, /想重新捡起/u);
  db.prepare(`UPDATE experience_references SET actor_id='player' WHERE evidence_id IN (
    SELECT evidence_id FROM experience_derivations WHERE target_kind='project_step' AND target_id=?)`).run(attempt.id);
  assert.equal(projects.project(at(6), "航模的平衡感怎么调？"), undefined);
});

test("同项目另一轮的工具原件混进最近尝试时，不能只凭一份有效回执展示这一步", t => {
  const { db, projects, wake } = setup(t);
  wake(1, "我对昆虫标本感兴趣。");
  const first = wake(2, "我试着写了昆虫标本的分类索引。", { file: "昆虫标本索引.txt" });
  const latest = wake(3, "我试着修改昆虫标本的编号。", { file: "昆虫标本编号.txt" });
  wake(4, "我决定暂停昆虫标本。");
  db.prepare(`INSERT INTO experience_derivations SELECT evidence_id,target_kind,? FROM experience_derivations
    WHERE target_kind='project_step' AND target_id=?`).run(latest.id, first.id);
  assert.equal(projects.project(at(5), "昆虫标本的展柜还留着吗？"), undefined);
});

test("材料、工作区和网页回执都不能替自述中的整本读完、完工和送达作证", t => {
  const { db, roleId, projects, wake } = setup(t);
  wake(1, "我对灯彩感兴趣。");
  const draft = wake(2, "我写了灯彩教程并已寄到礼堂。", { draft: "灯彩教程.md" });
  const material = JSON.parse(projects.project(at(2), "灯彩，还有新图样吗？")!).上次;
  const attempt = wake(3, "我试着写了灯彩骨架的尺寸并已全部完工送出。", { file: "灯彩尺寸.txt" });
  const workspace = JSON.parse(projects.project(at(3), "灯彩的骨架用竹片好吗？")!).上次;
  const read = wake(4, "我读完了灯彩全书且把校对稿交给同行了。", { reading: "灯彩扎制先要选篾。" });
  wake(5, "我决定暂停灯彩。");
  const paused = JSON.parse(projects.project(at(6), "明晚有灯彩，要不要去看看？")!);
  assert.match(paused.上次.摘记, /暂停/u);
  const solo = selectAutonomyContext(db, roleId, at(7)).split("\n");
  assert.equal(solo.length, 3);
  for (const [view, step, receipt] of [
    [material, draft, /材料版本/u], [workspace, attempt, /工作区/u], [paused.此前行动, read, /网页片段/u]
  ] as const) {
    const { 未经核实的自述, ...facts } = view;
    assert.equal(未经核实的自述, step.description);
    assert.match(facts.回执, receipt);
    assert.doesNotMatch(JSON.stringify(facts), /寄到|完工|送出|读完|全书|交给/u);
    const line = solo.find(s => s.includes(step.description))!;
    assert.match(line, receipt);
    assert.ok(line.endsWith("当时自述（未经核实） " + step.description));
    assert.doesNotMatch(line, /已核验活动摘记/u);
  }
});
