import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { LifeProjectStore } from "../../src/storage/memory/life-project-store.js";
import { RoleStore } from "../../src/storage/role/role-store.js";

const at = (day: number) => new Date(Date.UTC(2035, 4, day, 7)).toISOString();

function setup(t: TestContext) {
  const role = new RoleStore(":memory:");
  t.after(() => role.close());
  const { db } = role, roleId = randomUUID();
  role.createRoleRecord({ roleId, displayName: "安岚", definitionText: "市集的学徒。", definitionPayload: {}, initialState: {} });
  const { windowId } = role.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
  const autonomy = new AutonomyStore(db, roleId, "UTC");
  const conversation = new ConversationStore(db, roleId, "UTC");
  const service = new LifeProjectService(db, roleId);
  const projects = new LifeProjectStore(db, roleId);
  const current = () => projects.list()[0]!;
  function wake(day: number, content: string, options: {
    edit?: string; draft?: string; beforeCapture?: (executionId: string, now: string) => void;
  } = {}) {
    const now = at(day);
    const wake = autonomy.createWake({ kind: "scheduled", intent: "独处", scheduledAt: now, now });
    const { taskId, execution: { executionId }, activity } = autonomy.beginDueWake({ windowId, selectedWakeId: wake.wakeId, now })!;
    const path = options.edit ?? options.draft;
    if (path) {
      const { toolCall: { toolCallId } } = role.beginToolCall({ roleId, executionId, taskId, stepKey: "save",
        toolName: options.edit ? "workspace_edit" : "material", args: { path } });
      role.saveToolResult({ roleId, toolCallId, status: "success", rawResponse: { path }, now });
      if (options.draft) db.prepare("INSERT INTO material_revisions (project_id,revision,plan_json,files_json,execution_id,created_at) VALUES (?,1,'{}',?,?,?)")
        .run(randomUUID(), JSON.stringify([path]), executionId, now);
    }
    conversation.commitConversation({ executionId, content, statePatch: {}, countsAsConversationRound: false, now });
    options.beforeCapture?.(executionId, now);
    const step = service.record(executionId, now);
    autonomy.updateActivity({ activityId: activity.activityId, status: "completed", summary: content, now });
    autonomy.completeWake({ wakeId: wake.wakeId, now });
    return step;
  }
  return { service, current, wake, db };
}

test("没做成也留下动手经过，隔日搁置、反复改口和最后放弃都沿用同一个项目", t => {
  const { service, current, wake } = setup(t);
  const first = wake(1, "我想学碑拓。")!;
  const report = "我动手试了碑拓，还是没做成。";
  const attempt = wake(2, report, { edit: "碑拓试印.txt", beforeCapture(executionId, now) {
    assert.equal(service.advance({ projectId: first.projectId, expectedRevision: first.revision, executionId, status: "working",
      result: "attempted", kind: "attempt", description: report, question: "" }, now), undefined);
  } });
  assert.equal(attempt?.kind, "blocked");
  assert.equal(attempt?.result, "attempted");
  assert.equal(attempt?.description, report);
  assert.equal(current().status, "blocked");
  assert.equal(service.project(at(5)), undefined);
  assert.equal(JSON.parse(service.project(at(5), "碑拓进展如何？")!).上次.未经核实的自述, report);
  for (const [day, content, status] of [
    [6, "我决定先搁置碑拓。", "paused"],
    [8, "我决定重新考虑碑拓。", "reconsidered"],
    [9, "我改主意了，我决定暂停碑拓。", "paused"],
    [10, "我打算重新开始碑拓。", "resumed"],
    [12, "我现在决定重新考虑碑拓。", "reconsidered"],
    [16, "我决定不再继续碑拓。", "abandoned"]
  ] as const) {
    const step = wake(day, content);
    assert.equal(step?.projectId, first.projectId);
    assert.equal(step?.result, "planned");
    assert.equal(current().status, status);
    if (status === "paused") {
      assert.equal(current().reviewAt, null);
      assert.equal(JSON.parse(service.project(at(day), "碑拓的纸还留着吗？")!).此前行动.未经核实的自述, report);
    }
  }
  const end = current();
  assert.equal(wake(24, "我决定重新捡起碑拓。"), undefined);
  assert.equal(service.project(at(90)), undefined);
  assert.equal(service.project(at(90), "碑拓还有机会吗？"), undefined);
  assert.deepEqual(current(), end);
});

test("卡片上的第一步可以受阻，计划、转述、收回和无关回执都不能改写结果", t => {
  const { service, current, wake } = setup(t);
  service.seed("绞染", "从小喜欢", "先用哪种线？", at(1));
  const edit = "绞染试色表.md";
  assert.equal(wake(2, "我还没动手试绞染。", { edit }), undefined);
  assert.equal(wake(3, "我试了绞染但失败了。", { edit: "裁衣表.md" }), undefined);
  assert.equal(wake(4, "假如我动手做了绞染，结果卡住了。", { edit }), undefined);
  assert.equal(wake(5, "我试着做了绞染但未能完成。", { edit })?.kind, "blocked");
  const before = current();
  for (const [i, line] of [
    "师姐写道：“我决定放弃绞染。”", "若下周下雨，我决定暂停绞染。",
    "我从没决定重新开始绞染。", "我决定暂停绞染。这句撤回。", "我决定重新考虑绞染但后来改了主意。",
    "我想起那天试了绞染。", "我计划整理绞染布样。"
  ].entries()) assert.equal(wake(i + 6, line), undefined);
  assert.deepEqual(current(), before);
  assert.equal(wake(14, "我决定重新捡起绞染。")?.kind, "decision");
  assert.equal(wake(15, "我试着编辑绞染图样，隔壁的木匠却没做成桌子。", { edit })?.kind, "attempt");
  assert.equal(current().status, "working");
});

test("有保存材料的回执也不能让计划或普通草稿直接变成定稿", t => {
  const { current, service, wake } = setup(t);
  wake(1, "我对鸟谱很感兴趣。");
  const draft = "鸟谱.md";
  assert.equal(wake(2, "我写了鸟谱第一稿。", { draft })?.result, "produced");
  const description = "我修订了鸟谱索引。";
  assert.equal(wake(3, description, { draft, beforeCapture(executionId, now) {
    assert.equal(service.advance({ projectId: current().id, expectedRevision: current().revision, executionId,
      status: "completed", result: "produced", kind: "revision", description, question: "" }, now), undefined);
  } })?.kind, "revision");
  assert.equal(wake(4, "我决定收尾鸟谱初稿。", { draft })?.result, "planned");
  assert.equal(current().status, "working");
  assert.equal(wake(5, "我的鸟谱最终稿已完成。", { draft })?.result, "produced");
  assert.equal(current().status, "completed");
});

test("同次尝试后决定停放，不拆出第二次进展，撤去改口的原话后不能倒退到尝试", t => {
  const { service, current, wake, db } = setup(t);
  wake(1, "我想试试瓶插。");
  const change = wake(3, "我试着修改了瓶插的样图，还是没画好。决定先搁置瓶插。", { edit: "瓶插尺寸.md" });
  assert.equal(change?.result, "attempted");
  assert.equal(current().status, "paused");
  assert.equal(current().revision, 3);
  assert.equal(service.project(at(5)), undefined);
  const view = JSON.parse(service.project(at(6), "瓶插的花枝该剪么？")!);
  assert.match(view.此前行动.未经核实的自述, /没画好/u);
  assert.match(view.上次.摘记, /搁置/u);
  db.prepare("UPDATE messages SET deleted_at=? WHERE execution_id=?").run(at(7), change!.executionId);
  assert.equal(service.project(at(8), "瓶插的红梅开了吗？"), undefined);
});

test("撤回意向、只放弃一次机会、事后否认动手，都不能改写整项兴趣", t => {
  const { service, current, wake } = setup(t);
  assert.equal(wake(1, "我想学花剑，不过后来改了主意。"), undefined);
  wake(2, "我想学双陆。");
  const original = current();
  assert.equal(wake(3, "我决定放弃双陆擂台，继续下双陆。"), undefined);
  assert.equal(wake(4, "我试了双陆的开局，失败了。更正，刚才只改了一下标题，没动手。",
    { edit: "双陆备忘.md" }), undefined);
  assert.deepEqual(current(), original);
  assert.equal(wake(5, "我决定重新考虑双陆。")?.kind, "decision");
  const cautious = JSON.parse(service.project(at(6), "双陆还缺棋子么？")!);
  assert.equal(cautious.此前行动, undefined);
  assert.ok(cautious.行动依据);
  assert.equal(wake(7, "我决定放弃双陆。")?.kind, "decision");
  assert.equal(service.project(at(8), "双陆的棋盘找回来了。"), undefined);
});

test("改口后仍想继续的不写成放弃，确实放下的兴趣不被别的安排牵连", t => {
  const { current, wake } = setup(t);
  wake(1, "我想学捏面人。");
  const initial = current();
  assert.equal(wake(2, "我决定放弃捏面人。过完年再继续学捏面人。"), undefined);
  assert.equal(wake(3, "我决定放弃捏面人，到春天再接着做。"), undefined);
  assert.equal(wake(4, "我决定放弃捏面人。明早再试一回吧。"), undefined);
  assert.equal(wake(5, "我决定放弃捏面人。晾干了再试试。"), undefined);
  assert.deepEqual(current(), initial);
  assert.equal(wake(6, "我决定放弃捏面人。年后我打算继续学口算。")?.kind, "decision");
  assert.equal(current().status, "abandoned");
});
