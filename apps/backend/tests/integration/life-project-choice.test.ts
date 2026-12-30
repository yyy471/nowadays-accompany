import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BehaviorContextFactory } from "../../src/application/memory/behavior-context-factory.js";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { activeProject } from "../../src/domain/life-project.js";
import { selectAutonomyContext } from "../../src/storage/conversation/autonomy-record-store.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { LifeProjectStore } from "../../src/storage/memory/life-project-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const at = (day: number) => new Date(Date.UTC(2031, 8, day, 12, 15)).toISOString();

function setup(t: TestContext, displayName: string, definitionText: string, path = ":memory:") {
  const role = new RoleStore(path);
  t.after(() => { if (role.db.open) role.close(); });
  const { db } = role;
  const roleId = randomUUID();
  const { window } = role.createRoleRecord({ roleId, displayName, definitionText, definitionPayload: {}, initialState: {} });
  const { windowId } = role.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
  const store = new AutonomyStore(db, roleId, "UTC");
  const conversation = new ConversationStore(db, roleId, "UTC");
  const service = new LifeProjectService(db, roleId);
  const projects = new LifeProjectStore(db, roleId);
  function wake(day: number, content: string, options: {
    finish?: "quiet" | "noted";
    file?: string;
    continued?: boolean;
    beforeCapture?: (id: string) => void;
  } = {}) {
    const now = at(day);
    const wake = store.createWake({ kind: "scheduled", intent: "独处", scheduledAt: now, now });
    const { execution, taskId, activity } = store.beginDueWake({ windowId, selectedWakeId: wake.wakeId, now })!;
    let { executionId } = execution;
    service.fromCard(now);
    if (options.continued) {
      conversation.interruptExecution({ executionId, reason: "ROLE_STOPPED", status: "paused", now });
      store.pauseActivity(executionId, taskId, now);
      const next = conversation.beginTaskContinuation({ taskId, windowId, sourceExecutionId: executionId, now })!;
      assert.equal(next.triggerType, "tool_result");
      assert.equal(store.resumeActivity(taskId, next, executionId)?.activityId, activity.activityId);
      executionId = next.executionId;
    }
    if (options.file) {
      const { toolCall } = role.beginToolCall({ roleId, taskId, executionId, stepKey: "draft", toolName: "workspace_write",
        args: { path: options.file } });
      role.saveToolResult({ roleId, toolCallId: toolCall.toolCallId, status: "success", rawResponse: { path: options.file }, now });
    }
    if (options.finish) {
      conversation.commitAutonomyOutcome({ executionId, outcome: options.finish, digest: content, statePatch: {}, taskDecision: null, now });
    } else {
      conversation.commitConversation({ executionId, content, statePatch: {}, countsAsConversationRound: false, now });
    }
    options.beforeCapture?.(executionId);
    const step = service.record(executionId, now);
    if (!options.finish) {
      store.updateActivity({ activityId: activity.activityId, status: "completed", summary: content, now });
      store.completeWake({ wakeId: wake.wakeId, now });
    }
    assert.ok(projects.list().filter(p => activeProject(p.status)).length <= 3);
    return step;
  }
  return { db, role, roleId, service, projects, wake, main: window.windowId };
}

test("三项卡片候选给本人新想法让位，安静两夜和重启后仍可追问，时间不等于进展", t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), "nowadays-interest-"));
  t.after(() => folder.remove());
  const file = join(folder.path, "role.sqlite");
  const card = "在渡口管账的女掌柜。\n爱好：数星、投壶、养蚕\n账簿不外借。";
  const { db, role, roleId, projects, wake, main } = setup(t, "季娘", card, file);
  const step = wake(1, "收船了。我对编绳很感兴趣，还没动手。");
  assert.equal(step?.result, "planned");
  assert.deepEqual(projects.list().map(p => p.title).sort(), ["数星", "投壶", "编绳"].sort());
  assert.equal(db.prepare("SELECT definition_text FROM roles").pluck().get(), card);
  assert.equal(wake(2, "", { finish: "quiet" }), undefined);
  assert.equal(wake(3, "", { finish: "quiet" }), undefined);
  assert.equal(selectAutonomyContext(db, roleId, at(4)), "");
  assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes").pluck().get(), 3);
  assert.equal(db.prepare("SELECT count(*) FROM messages WHERE window_id=?").pluck().get(main), 0);
  const query = "赛舟只收四文，得占一下午。编绳那件事你怎么安排？";
  const direct = new BehaviorContextFactory(db, roleId, directAudience(roleId, main, "scene"),
    { mode: "direct", userLine: query, query }).create({ briefs: [] }, at(4), 0);
  assert.ok("lifeProject" in direct && direct.lifeProject);
  assert.equal(JSON.parse(direct.lifeProject).上次.性质, "仅有念头");
  role.close();
  const reopened = new RoleStore(file, { create: false });
  try {
    const service = new LifeProjectService(reopened.db, roleId);
    assert.match(service.project(at(30), "编绳这阵子还想学吗？")!, /仅有念头/);
    assert.equal(service.project(at(30), "明早潮水几点退？"), undefined);
    assert.equal(reopened.db.prepare("SELECT count(*) FROM life_project_steps").pluck().get(), 1);
  } finally { reopened.close(); }
});

test("实际尝试、暂停、重新捡起与放弃均保留原项目，空位回填后也可本人恢复", t => {
  const { db, projects, wake, service } = setup(t, "阿浔", "在电台排节目。\n兴趣：跑步、养鱼、看球");
  const first = wake(1, "我想试试拟音。")!;
  assert.equal(wake(2, "我试着写了拟音的分层表。", { file: "拟音分层.txt" })?.result, "attempted");
  assert.match(service.project(at(4), "有张免费电影票，今晚还要弄拟音吗？")!, /尝试过/);
  assert.equal(wake(5, "我决定先暂停拟音。")?.kind, "decision");
  assert.equal(wake(6, "我想试试拼图。")?.result, "planned");
  assert.equal(projects.list().find(p => p.id === first.projectId)?.status, "paused");
  assert.equal(wake(7, "他原话是“我重新捡起拟音。”"), undefined);
  assert.equal(wake(8, "我决定重新捡起拟音。")?.projectId, first.projectId);
  assert.equal(projects.list().find(p => p.id === first.projectId)?.status, "resumed");
  assert.equal(wake(9, "我决定不再继续拟音。")?.projectId, first.projectId);
  assert.equal(wake(10, "我对拟音感兴趣。"), undefined);
  assert.equal(projects.list().find(p => p.id === first.projectId)?.status, "abandoned");
  assert.deepEqual(db.prepare("SELECT step_kind FROM life_project_steps WHERE project_id=? ORDER BY revision")
    .pluck().all(first.projectId), ["thought", "attempt", "decision", "decision", "decision"]);
  assert.equal(service.project(at(30), "假日还留给拟音吗？"), undefined);
});

test("本人已有三项步骤时保留所有进展，重复结算不产生新步骤", t => {
  const { db, projects, service, wake } = setup(t, "凝雨", "沙洲茶棚主人\n个人爱好：煮茶、观鸟、制扇");
  const prior = wake(1, "我决定先琢磨煮茶的水温。")!;
  wake(2, "我打算练习观鸟。");
  wake(3, "我想试试制扇。");
  const before = projects.list();
  assert.ok(before.every(p => p.status === "exploring"));
  assert.equal(service.record(prior.executionId, at(4)), undefined);
  assert.equal(wake(5, "我想学篆刻。"), undefined);
  assert.deepEqual(projects.list(), before);
  assert.equal(db.prepare("SELECT count(*) FROM life_project_steps").pluck().get(), 3);
});

test("引语、否定、反悔、本人原件缺失或失效时不可占位，也不能把卡片转为真实进展", t => {
  const { db, projects, service, wake } = setup(t, "遥", "气象船厨师。\n爱好：套圈、抛球、叠杯");
  service.fromCard(at(1));
  const before = projects.list();
  assert.equal(wake(1, "同舱人说：“真羡慕。我想学潜水。”"), undefined);
  assert.equal(wake(2, "我对测绘不感兴趣。"), undefined);
  assert.equal(wake(3, "我想试试打鼓，还是算了。"), undefined);
  assert.equal(wake(4, "我想学水彩。", { finish: "noted" }), undefined);
  assert.equal(wake(5, "我想试试攀树。", { beforeCapture: id => {
    db.prepare("UPDATE messages SET content='我在发呆。' WHERE execution_id=?").run(id);
  }}), undefined);
  assert.equal(wake(6, "我对帆板很感兴趣。", { beforeCapture: id => {
    db.prepare("UPDATE experience_references SET actor_id='player' WHERE evidence_id IN (SELECT evidence_id FROM evidence_records WHERE execution_id=?)").run(id);
  }}), undefined);
  assert.equal(wake(7, "我不想学抛球。"), undefined);
  assert.deepEqual(projects.list(), before);
});

test("没有原件时空位也不留假种子，首步来源落库失败时让位与建项一起回滚", t => {
  const { db, projects, service, wake } = setup(t, "栖羽", "巡林员\n兴趣：认菌、编篮");
  assert.equal(wake(1, "我想学辨星。", { finish: "noted" }), undefined);
  assert.equal(projects.list().length, 2);
  service.seed("翻译", "私人约定", "先找哪种词典？", at(2));
  const before = projects.list();
  db.exec(`CREATE TEMP TRIGGER fail_link BEFORE INSERT ON experience_derivations
    WHEN NEW.target_kind='project_step' BEGIN SELECT RAISE(ABORT, 'LINK_WRITE_FAILED'); END;`);
  assert.throws(() => wake(3, "我想学扎染。"), /LINK_WRITE_FAILED/);
  assert.deepEqual(projects.list(), before);
  assert.equal(db.prepare("SELECT count(*) FROM life_project_steps").pluck().get(), 0);
});

test("兴趣决定核对完整原话，否认、转述或事后收回不能中断探索", t => {
  const { projects, wake, service } = setup(t, "唐萍", "小剧院的灯光师。\n兴趣：钓虾、拼豆、跳高");
  const first = wake(1, "我想试试手影戏。")!;
  const prior = projects.list();
  assert.equal(wake(2, "我绝不会决定放弃手影戏。"), undefined);
  assert.equal(wake(3, "搭档说：“散了吧。我决定先暂停手影戏。”"), undefined);
  assert.equal(wake(4, "他决定重新考虑手影戏。"), undefined);
  assert.equal(wake(5, "我决定放弃手影戏。" + "我盯着灯架看了一会儿。".repeat(34) + "这话我收回。"), undefined);
  assert.equal(wake(6, "如果明年不续租，我决定先搁置手影戏。"), undefined);
  assert.deepEqual(projects.list(), prior);
  assert.equal(wake(7, "我决定重新考虑手影戏。")?.projectId, first.projectId);
  assert.match(service.project(at(8), "还练手影戏吗？")!, /重新考虑是否继续/);
  assert.equal(wake(9, "我最终决定放弃手影戏。")?.kind, "decision");
  assert.equal(projects.list().find(p => p.id === first.projectId)?.status, "abandoned");
});

test("兴趣决定只允许本人恢复暂停项目，不能把普通计划作为放弃依据", t => {
  const { wake, projects, service } = setup(t, "周祁", "工坊执事。\n爱好：螺钿、堆漆、刻锡");
  const first = wake(1, "我想学螺钿。")!;
  const status = () => projects.list().find(p => p.id === first.projectId)!.status;
  const description = "我计划整理螺钿图样。";
  assert.equal(wake(2, description, { beforeCapture: executionId => {
    assert.equal(service.advance({ projectId: first.projectId, expectedRevision: first.revision, executionId,
      kind: "decision", status: "abandoned", result: "planned", description, question: "" }, at(2)), undefined);
  } })?.kind, "thought");
  assert.equal(wake(3, "我决定暂时搁置螺钿。")?.kind, "decision");
  assert.equal(status(), "paused");
  assert.equal(wake(4, "我打算恢复练习螺钿，不过后来改了主意。"), undefined);
  assert.equal(wake(5, "我可没说我重新开始螺钿。"), undefined);
  assert.equal(status(), "paused");
  assert.equal(wake(6, "我今天决定重新开始螺钿。")?.projectId, first.projectId);
  assert.equal(status(), "resumed");
  assert.equal(wake(7, "我决定不再继续螺钿。")?.kind, "decision");
  assert.equal(status(), "abandoned");
});

test("兴趣决定接纳有自主活动归属的续行，不借用用户任务或手机派发", t => {
  const { db, wake, service, projects } = setup(t, "金穗", "旧戏服保管员。\n爱好：摄影、算筹、抖空竹");
  const thought = wake(1, "我对植物染感兴趣。", { continued: true });
  assert.equal(thought?.result, "planned");
  assert.match(service.project(at(3), "植物染想怎么开始？")!, /仅有念头/);
  const before = projects.list();
  assert.equal(wake(4, "我想试试射箭。", { continued: true, beforeCapture: id => {
    db.prepare("UPDATE tasks SET origin='user' WHERE task_id IN (SELECT task_id FROM execution_tasks WHERE execution_id=?)").run(id);
  } }), undefined);
  assert.equal(wake(6, "我决定暂停植物染。", { continued: true, beforeCapture: id => {
    db.prepare("INSERT INTO mobile_cognition_deliveries VALUES (?,'grant',1,'phone','[]',NULL)").run(id);
  } }), undefined);
  assert.deepEqual(projects.list(), before);
});
