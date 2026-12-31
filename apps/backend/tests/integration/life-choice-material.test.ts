import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { officialId } from "../../src/skills/official-skill.js";
import { LifeProjectStore } from "../../src/storage/memory/life-project-store.js";
import { addBinding, createFixtureWithModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

const invoke = (name: string, args: Record<string, unknown>): ModelEvent[] => [
  { type: "tool_call", name, callId: randomUUID(), arguments: args }, { type: "completed", stopReason: "tool_calls" }
];
const finish = (digest: string) => invoke("autonomy_finish", { outcome: "produced", digest });

function author(t: TestContext, model: ScriptedChatModel) {
  let clock = Date.parse("2036-09-03T02:00:00Z");
  const fixture = createFixtureWithModel(model, { disablePresetAssistant: false, now: () => new Date(clock) });
  t.after(() => fixture.close());
  const { roleId, app } = fixture;
  addBinding(fixture, "skill", officialId(app.appStore)!);
  app.services.autonomy.setBudget(roleId, { dailyLimit: 100, unlimited: false });
  async function wake(intent: string) {
    const next = clock + 35 * 60_000;
    const { wakeId } = app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(next).toISOString(), intent });
    clock = next;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForIdle(roleId);
    const activity = app.services.autonomy.getStatus(roleId).activities.find(a => a.wakeId === wakeId);
    assert.equal(activity?.status, "completed");
    return activity!.executionId;
  }
  return { fixture, roleId, app, wake };
}

test("同文重存不刷新最后活动，角色可以静默离开", async t => {
  const id = "riverside";
  const page = (revision: number) => invoke("material", {
    action: "write", id, revision, file: "nowadays-files/worldbooks/fair.json",
    content: JSON.stringify({ format: "nowadays-worldbook-v1", book: { name: "庙会小吃", enabled: true,
      entries: [{ title: "麦芽糖", content: "赶集日才有人挑担子来卖。", keywords: ["麦芽糖"], visibility: "known", enabled: true }] } })
  });
  const model = new ScriptedChatModel([
    invoke("material", { action: "plan", revision: 0, content: JSON.stringify({ id, revision: 1, worldbooks: ["fair"] }) }),
    page(1), finish("我写了麦芽糖的介绍。"),
    page(2), invoke("autonomy_finish", { outcome: "quiet" })
  ]);
  const { fixture, app, wake } = author(t, model);
  const first = await wake("写一页小吃摊的来历");
  const second = await wake("看一眼排版");
  const choices = (index: number) => JSON.stringify(model.requests[index]!.tools.find(tool => tool.name === "autonomy_finish")!.inputSchema);
  assert.doesNotMatch(choices(2), /"quiet"|"lived"/u);
  assert.match(choices(2), /"produced"/u);
  assert.match(choices(4), /"quiet"/u);
  assert.match(choices(4), /"lived"/u);
  await app.close();
  withStorage(fixture, ({ business: { db } }) => {
    const record = db.prepare("SELECT record_kind kind,occurred_at occurred FROM autonomy_records WHERE execution_id=?");
    const saved = record.get(first) as { kind: string; occurred: string };
    assert.equal(saved.kind, "authored_artifact");
    assert.equal((record.get(second) as { kind: string }).kind, "blank");
    assert.equal(db.prepare("SELECT last_meaningful_at FROM roles").pluck().get(), saved.occurred);
    assert.equal(db.prepare("SELECT count(*) FROM messages").pluck().get(), 0);
  });
});

test("独处时用内部材料工具写世界书，仅本次变动且原稿可核实的主题留下草稿", async t => {
  const id = "radio-play";
  const plan = (revision: number) => invoke("material", { action: "plan", revision,
    content: JSON.stringify({ id, revision: 1, worldbooks: ["sound", "cast"] }) });
  const write = (revision: number, unit: string, title: string, content: string) => invoke("material", {
    action: "write", id, revision, file: "nowadays-files/worldbooks/" + unit + ".json",
    content: JSON.stringify({ format: "nowadays-worldbook-v1", book: { name: "山城电台", enabled: true,
      entries: [{ title, keywords: [title], content, visibility: "known", enabled: true }] } })
  });
  const first = "扇动旧报纸，模拟屋檐上扑棱的鸽群。";
  const last = "我的拟音最终稿已完成。";
  const model = new ScriptedChatModel([
    invoke("autonomy_finish", { outcome: "noted", digest: "我想学拟音。" }),
    plan(0), write(1, "sound", "拟音手册", first), finish("我写了拟音初稿。"),
    plan(2), finish("我修订了拟音手册。"),
    write(3, "sound", "拟音手册", first), finish("我修订了拟音手册。"),
    write(4, "cast", "报幕员", "台词：“我写了拟音初稿。”"), finish("我修订了拟音手册。"),
    write(5, "sound", "拟音手册", "老邮差说：“我把印谱送给你了。”此处用砂纸模拟脚步声。"), finish(last)
  ]);
  const { fixture, roleId, app, wake } = author(t, model);
  const thought = await wake("听一会儿广播剧");
  const written = await wake("试着给鸽子配音");
  const planned = await wake("核对分卷");
  const unchanged = await wake("核对旧稿");
  const other = await wake("补报幕员的台词");
  const revision = await wake("试试脚步声");
  await app.close();
  withStorage(fixture, ({ business: { db } }) => {
    const drafts = new LifeProjectStore(db, roleId);
    const projects = new LifeProjectService(db, roleId);
    const read = () => projects.project("2036-09-04T02:00:00Z", "拟音练得怎么样？");
    assert.equal(db.prepare("SELECT count(*) FROM material_revisions").pluck().get(), 6);
    assert.equal(db.prepare("SELECT count(*) FROM tool_calls WHERE tool_name='material'").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM messages").pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM material_deliveries").pluck().get(), 0);
    assert.equal(drafts.hasLocalDraft(written, "拟音"), true);
    assert.equal(new LifeProjectStore(db, randomUUID()).hasLocalDraft(written, "拟音"), false);
    for (const execution of [thought, planned, unchanged, other]) assert.equal(drafts.hasLocalDraft(execution, "拟音"), false);
    assert.equal(drafts.hasLocalDraft(other, "报幕员"), true);
    assert.equal(drafts.hasLocalDraft(revision, "印谱"), false);
    assert.deepEqual(db.prepare("SELECT execution_id FROM life_project_steps ORDER BY revision").pluck().all(),
      [thought, written, revision]);
    assert.equal(drafts.list()[0]?.status, "working");
    assert.deepEqual(JSON.parse(read()!).上次, { 性质: "留有草稿", 回执: "保存过材料版本", 未经核实的自述: last });
    assert.doesNotMatch(read()!, /邮差|印谱|砂纸|送达/u);
    assert.equal(db.prepare("UPDATE material_sources SET content=content||' ' WHERE content LIKE '%砂纸%'").run().changes, 1);
    assert.equal(drafts.hasLocalDraft(revision, "拟音"), false);
    assert.equal(read(), undefined);
  });
});

test("同册条目换序并改写另一条，旧标题不能冒领进展，前稿受损也不能推断改动", async t => {
  const id = "tidal-flat";
  const entry = (title: string, content: string) => ({ title, content, keywords: [title], visibility: "known", enabled: true });
  const write = (revision: number, ...entries: ReturnType<typeof entry>[]) => invoke("material", {
    action: "write", id, revision, file: "nowadays-files/worldbooks/shore.json",
    content: JSON.stringify({ format: "nowadays-worldbook-v1", book: { name: "滩涂观察札记", enabled: true, entries } })
  });
  const crab = entry("招潮蟹", "洞口留着一圈泥丸。");
  const bird = entry("黑脸琵鹭", "退潮后在浅水中左右扫动长喙。");
  const { fixture, roleId, app, wake } = author(t, new ScriptedChatModel([
    invoke("autonomy_finish", { outcome: "noted", digest: "我对招潮蟹很感兴趣。" }),
    invoke("material", { action: "plan", revision: 0, content: JSON.stringify({ id, revision: 1, worldbooks: ["shore"] }) }),
    write(1, crab, entry("黑脸琵鹭", "在浅滩觅食。")), finish("我写了招潮蟹初稿。"),
    write(2, bird, crab), finish("我修订了招潮蟹札记。"),
    write(3, bird, entry("招潮蟹", "潮水快漫过洞口时，它用泥塞封住入口。")), finish("我修订了招潮蟹札记。")
  ]));
  await wake("看看潮汐表");
  const first = await wake("整理岸边的笔记");
  const other = await wake("补上候鸟觅食的动作");
  const revised = await wake("记录涨潮前的小洞");
  await app.close();
  withStorage(fixture, ({ business: { db } }) => {
    const store = new LifeProjectStore(db, roleId);
    assert.equal(store.hasLocalDraft(other, "滩涂观察"), true);
    assert.equal(store.hasLocalDraft(other, "黑脸琵鹭"), true);
    assert.equal(store.hasLocalDraft(other, "招潮蟹"), false);
    assert.equal(store.hasLocalDraft(revised, "招潮蟹"), true);
    assert.deepEqual(db.prepare("SELECT execution_id FROM life_project_steps WHERE result_state='produced' ORDER BY revision")
      .pluck().all(), [first, revised]);
    const read = () => new LifeProjectService(db, roleId).project("2036-09-04T02:00:00Z", "招潮蟹躲在哪里？");
    assert.ok(read());
    assert.equal(db.prepare("UPDATE material_sources SET content=content||' ' WHERE content LIKE '%长喙%' AND content LIKE '%泥丸%'")
      .run().changes, 1);
    assert.equal(store.hasLocalDraft(revised, "招潮蟹"), false);
    assert.equal(read(), undefined);
  });
});
