import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { AutonomyRecordStore } from "../../src/storage/conversation/autonomy-record-store.js";
import { LifeProjectStore } from "../../src/storage/memory/life-project-store.js";
import { createFixtureWithModel, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";

const later = "2035-04-25T04:00:00.000Z";
const finish = (digest: string, outcome = "noted"): ModelEvent[] => [
  { type: "tool_call", name: "autonomy_finish", callId: randomUUID(), arguments: { outcome, digest } },
  { type: "completed", stopReason: "tool_calls" }
];

function solo(t: TestContext, scripts: ModelEvent[][]) {
  let clock = Date.parse("2035-04-14T02:00:00.000Z");
  const model = new ScriptedChatModel(scripts);
  const fixture = createFixtureWithModel(model, { now: () => new Date(clock) });
  t.after(() => fixture.close());
  const { app, roleId } = fixture;
  async function wake(intent: string) {
    const next = clock + 35 * 60_000;
    const { wakeId } = app.services.autonomy.scheduleWake(roleId, { wakeAt: new Date(next).toISOString(), intent });
    clock = next;
    assert.ok(app.conversation.runDueAutonomy(roleId));
    await app.conversation.waitForIdle(roleId);
    const activity = app.services.autonomy.getStatus(roleId).activities.find(row => row.wakeId === wakeId);
    assert.equal(activity?.status, "completed");
    return activity!.executionId;
  }
  return { fixture, app, roleId, model, wake };
}

test("独处正文开启的兴趣可以私下暂停、放下，重开角色库也不再变回最初的意愿", async t => {
  const { app, fixture, roleId, model, wake } = solo(t, [
    [{ type: "text_delta", text: "我想学烙画。" }, { type: "completed", stopReason: "stop" }],
    finish("灯下的木片有点焦。\n我决定先搁置烙画。"),
    finish("我最终决定不再继续烙画。")
  ]);
  const initial = await wake("清点画具");
  withStorage(fixture, ({ business: { db } }) => {
    assert.ok(new LifeProjectService(db, roleId).project(later, "烙画要用松木吗？"));
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE execution_id=?").pluck().get(initial), 1);
  });
  const paused = await wake("收拾烙画桌");
  withStorage(fixture, ({ business: { db } }) => {
    const history = new LifeProjectService(db, roleId).project(later, "周日要带烙画工具吗？");
    assert.match(history!, /搁置/u);
    assert.equal(JSON.parse(history!).此前行动, undefined);
    assert.doesNotMatch(history!, /有点焦/u);
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE execution_id=?").pluck().get(paused), 0);
  });
  const last = await wake("考虑烙画课的安排");
  assert.equal(model.requests.length, 3);
  await app.close();
  withStorage(fixture, ({ business: { db } }) => {
    const service = new LifeProjectService(db, roleId);
    assert.deepEqual(db.prepare("SELECT title,status,revision FROM life_projects").all(),
      [{ title: "烙画", status: "abandoned", revision: 4 }]);
    assert.equal(service.record(last, later), undefined);
    assert.equal(service.project(later), undefined);
    assert.deepEqual(db.prepare(`SELECT step_kind,result_state,count(evidence_id) sources FROM life_project_steps
      LEFT JOIN experience_derivations ON target_kind='project_step' AND target_id=step_id
      GROUP BY step_id ORDER BY revision`).all(), [
      { step_kind: "thought", result_state: "planned", sources: 1 },
      { step_kind: "decision", result_state: "planned", sources: 0 },
      { step_kind: "decision", result_state: "planned", sources: 0 }
    ]);
    assert.equal(db.prepare("SELECT count(*) FROM evidence_records WHERE execution_id IN (?,?)").pluck().get(paused, last), 0);
    assert.equal(db.prepare("SELECT count(*) FROM messages WHERE window_id=?").pluck().get(fixture.windowId), 0);
  });
});

test("私记可以提出新方向，安静、无实物的自报成果、后文反悔或原文超长均不替它作决定", async t => {
  const withdrawn = "我决定放弃制蜡。" + "风停了。".repeat(90) + "这句话我收回。";
  const { fixture, roleId, app, wake, model } = solo(t, [
    finish("  我对制蜡很感兴趣。  "), finish("我决定暂停制蜡。", "quiet"),
    finish("我决定放弃制蜡。", "produced"), finish("我决定搁置制蜡。刚才那句收回。"), finish(withdrawn)
  ]);
  const first = await wake("想想旧模具的用法");
  await wake("打个盹");
  await wake("整理制蜡架");
  await wake("盘点余料");
  const clipped = await wake("收拾完再决定");
  assert.equal(model.requests.length, 5);
  await app.close();
  withStorage(fixture, ({ business: { db } }) => {
    const projects = new LifeProjectService(db, roleId);
    const notes = new AutonomyRecordStore(db, roleId);
    assert.ok(notes.verifiedNote(first, "我对制蜡很感兴趣。"));
    assert.equal(notes.verifiedNote(clipped, withdrawn.slice(0, 360)), false);
    assert.deepEqual(db.prepare("SELECT title,status,revision FROM life_projects").all(),
      [{ title: "制蜡", status: "exploring", revision: 2 }]);
    assert.match(projects.project(later, "这盒花瓣能给你制蜡用吗？")!, /仅有念头/u);
    assert.equal(db.prepare("SELECT last_meaningful_at FROM roles").pluck().get(), null);
    for (const table of ["messages", "evidence_records", "evidence_processing", "experience_derivations"])
      assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0, table);
  });
});

test("同一份私记跨日重读时逐项复核原文、归属与真实终止回执，证明受损就不显示旧意愿", async t => {
  const { fixture, roleId, app, wake } = solo(t, [finish("我想试试拾音。"), finish("我决定暂时搁置拾音。")]);
  await wake("听听雨声");
  const id = await wake("器材租期到了");
  await app.close();
  withStorage(fixture, ({ business: { db } }) => {
    const store = new LifeProjectStore(db, roleId);
    const projects = new LifeProjectService(db, roleId);
    const step = store.last(store.list()[0]!.id)!;
    const read = () => projects.project(later, "拾音用的麦克风还要续租吗？");
    assert.match(read()!, /搁置/u);
    assert.equal(projects.verifiedPrivateStep("拾音", { ...step, result: "attempted" }), false);
    const saved = "execution_id=? AND event_type='tool_result_saved'";
    const corruptions = [
      "UPDATE autonomy_activities SET summary=summary||'夜里风大。' WHERE execution_id=?",
      "UPDATE autonomy_records SET digest=digest||'有人敲门。' WHERE execution_id=?",
      "UPDATE autonomy_records SET record_kind='peer_receipt' WHERE execution_id=?",
      "UPDATE tasks SET origin='user' WHERE task_id IN (SELECT task_id FROM execution_tasks WHERE execution_id=?)",
      "UPDATE autonomy_wakes SET status='cancelled' WHERE activity_id IN (SELECT activity_id FROM autonomy_activities WHERE execution_id=?)",
      "UPDATE executions SET task_decision_json='{}' WHERE execution_id=?",
      "INSERT INTO mobile_cognition_deliveries VALUES (?,'local',1,'phone','[]',NULL)",
      "DELETE FROM execution_stream_events WHERE execution_id=? AND event_type='tool_started'",
      `DELETE FROM execution_stream_events WHERE ${saved}`,
      `UPDATE execution_stream_events SET payload_json=json_remove(payload_json,'$.outcome.feedMeta') WHERE ${saved}`,
      `UPDATE execution_stream_events SET payload_json=json_set(payload_json,'$.outcome.status','failed') WHERE ${saved}`,
      `UPDATE execution_stream_events SET payload_json=json_set(payload_json,'$.outcome.adaptedResult.outcome','quiet') WHERE ${saved}`,
      `INSERT INTO execution_stream_events SELECT NULL,role_id,window_id,execution_id,event_type,payload_json,created_at
        FROM execution_stream_events WHERE ${saved}`
    ];
    for (const sql of corruptions) {
      db.exec("SAVEPOINT before_damage");
      try {
        assert.equal(db.prepare(sql).run(id).changes, 1, sql);
        assert.equal(read(), undefined, sql);
      } finally { db.exec("ROLLBACK TO before_damage; RELEASE before_damage"); }
    }
  });
});
