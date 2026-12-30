import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { BehaviorContextFactory } from "../../src/application/memory/behavior-context-factory.js";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import { captureRoleTransfer, resolveRoleTransferBindings, stageRoleTransfer } from "../../src/application/transfer/role-transfer-package.js";
import { rolePaths } from "../../src/bootstrap/config.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { selectAutonomyContext } from "../../src/storage/conversation/autonomy-record-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { LifeProjectStore } from "../../src/storage/memory/life-project-store.js";
import { createFixture, withStorage } from "../fixtures/conversation-fixture.js";

const at = (day: number, hour = 10) => new Date(Date.UTC(2037, 5, day, hour)).toISOString();

test("例行回顾只消耗模型真正收到的那一次，后来的选择、工具续轮和有意再访彼此独立", async t => {
  let clock = at(1, 6);
  const thoughts = ["我想把剪影留在幕布最下面。", "我打算让剪影里的楼房都歪着。"];
  const f = createFixture(thoughts.map(text => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }]),
    { now: () => new Date(clock) });
  let opened: RoleStorage | undefined;
  t.after(async () => { opened?.close(); await f.close(); });
  const { app, roleId, windowId } = f;
  app.services.roles.updateDefinition(roleId, { displayName: "廖元", definition: { text: "市集卖糖的年轻人。\n兴趣：长笛、剪影" } });
  const act = async (day: number) => {
    const wakeAt = at(day);
    app.services.autonomy.scheduleWake(roleId, { wakeAt, intent: "把几样杂物归到柜子里" });
    clock = wakeAt;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForQuiescent(roleId);
  };
  await act(1);
  const store = RoleStorage.openExisting(rolePaths(app.config.dataRoot, roleId));
  opened = store;
  const { db } = store.business;
  const list = new LifeProjectStore(db, roleId);
  const actual = () => list.list().find(p => p.title === "剪影")!;
  const review = (intent?: string) => new BehaviorContextFactory(db, roleId, directAudience(roleId, windowId, "scene"),
    { mode: "autonomy", query: intent ?? "", reflection: !intent });
  const view = (turn: BehaviorContextFactory, now: string, round = 0) => {
    const state = turn.create({ briefs: [] }, now, round);
    return "lifeProject" in state ? state.lifeProject : undefined;
  };
  const late = review();
  assert.equal(view(review("借一把剪子"), at(2)), undefined);
  const first = view(late, at(2));
  assert.ok(first && first.includes(thoughts[0]!));
  assert.ok(!first.includes("疑问"));
  late.accepted([], at(2));
  assert.ok(actual().reviewAt);
  assert.equal(view(review(), at(2, 12)), first);
  await act(3);
  late.accepted(["memory.project"], at(3, 11));
  assert.ok(actual().reviewAt);
  const next = review();
  const shown = view(next, at(4));
  assert.ok(shown?.includes(thoughts[1]!));
  next.accepted(["memory.project"], at(4));
  assert.equal(view(next, at(4), 1), shown);
  assert.equal(actual().reviewAt, null);
  assert.equal(JSON.parse(view(review(), at(5))!).兴趣, "长笛");
  assert.equal(view(review("看看剪影"), at(7)), shown);
  assert.equal(new LifeProjectService(db, roleId).project(at(9), "剪影还要留吗？"), shown);
  assert.equal(actual().revision, 3);
  assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes").pluck().get(), 2);
});

test("长私记首尾保留，迁移只带有终止凭据的想法，原件被改写不能退回旧意愿", async t => {
  let clock = at(10, 8);
  const ending = "我决定暂停排印。";
  const digest = "  " + "捡字慢一点，空格多一点。".repeat(25) + "📜".repeat(20) + "\n" + ending + "  ";
  assert.ok(digest.length > 320 && digest.length <= 360);
  const f = createFixture([
    [{ type: "text_delta", text: "我想学排印。" }, { type: "completed", stopReason: "stop" }],
    [{ type: "tool_call", name: "autonomy_finish", callId: randomUUID(), arguments: { outcome: "noted", digest } },
      { type: "completed", stopReason: "tool_calls" }],
  ], { now: () => new Date(clock) });
  t.after(() => f.close());
  const { app, roleId } = f;
  for (const [hour, intent] of [[9, "看看纸张"], [11, "临睡前歇一歇"]] as const) {
    const wakeAt = at(10, hour);
    app.services.autonomy.scheduleWake(roleId, { wakeAt, intent });
    clock = wakeAt;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForQuiescent(roleId);
  }
  withStorage(f, ({ business: { db } }) => {
    const notes = selectAutonomyContext(db, roleId, at(10, 12));
    assert.ok(notes.includes("捡字慢") && notes.includes(ending));
    assert.match(notes, /［中段省略］/u);
    assert.doesNotMatch(notes, /[\uD800-\uDFFF]/u);
  });
  const pkg = captureRoleTransfer(app.config, roleId);
  assert.equal(pkg.tables.life_project_steps.length, 2);
  assert.equal(pkg.tables.messages.filter(m => m.sender === "assistant").length, 1);
  const paths = rolePaths(join(f.root, "receiver"), roleId);
  stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(app.config, pkg));
  const restored = RoleStorage.openExisting(paths);
  try {
    const { db } = restored.business;
    const service = new LifeProjectService(db, roleId);
    assert.equal(service.project(at(13)), undefined);
    const related = service.project(at(14), "排印的桌子还空着吗？");
    assert.match(related!, /暂停/u);
    assert.doesNotMatch(related!, /捡字|空格/u);
    db.prepare("UPDATE autonomy_activities SET summary=? WHERE summary=?").run(ending, digest);
    assert.equal(service.project(at(15), "排印机哪儿去了？"), undefined);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { restored.close(); }
});

test("升级前已满的卡片兴趣各有一次回顾机会，全部略过也不会变成做过的事", async t => {
  const f = createFixture([], { now: () => new Date(at(20)) });
  t.after(() => f.close());
  const { roleId, windowId } = f;
  withStorage(f, ({ business: { db } }) => {
    const interests = ["气排球", "观云", "填字"];
    const insert = db.prepare(`INSERT INTO life_projects VALUES (?,?,?,?,'设定中的兴趣，尚无进展依据',
      'seed','想从哪个小问题入手？',NULL,1,?,?)`);
    for (const item of interests) insert.run(randomUUID(), roleId, item, item, at(19), at(19));
    const shown = new Set<string>();
    for (let day = 20; day <= 23; day++) {
      const turn = new BehaviorContextFactory(db, roleId, directAudience(roleId, windowId, "scene"),
        { mode: "autonomy", query: "", reflection: true });
      const input = turn.create({ briefs: [] }, at(day), 0);
      if (day === 23) { assert.ok(!("lifeProject" in input)); break; }
      assert.ok("lifeProject" in input && input.lifeProject);
      shown.add(JSON.parse(input.lifeProject).兴趣);
      assert.doesNotMatch(input.lifeProject, /想从哪个小问题/u);
      turn.accepted(["memory.project"], at(day));
    }
    assert.deepEqual(shown, new Set(interests));
    assert.equal(db.prepare("SELECT count(*) FROM life_project_steps").pluck().get(), 0);
    assert.match(new LifeProjectService(db, roleId).project(at(25), "填字的报纸给你留着吗？")!, /未证实行动/u);
  });
});
