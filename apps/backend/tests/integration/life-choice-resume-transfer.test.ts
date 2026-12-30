import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import {
  captureRoleTransfer, resolveRoleTransferBindings, roleTransferTimelineFingerprint,
  roleTransferWithAncestors, stageRoleTransfer
} from "../../src/application/transfer/role-transfer-package.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { extractMcpWebFragments, pageWebFragments } from "../../src/domain/web-reading.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { recordAcceptedWebReadings } from "../../src/storage/conversation/web-reading.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { createFixture, withStorage } from "../fixtures/conversation-fixture.js";

const at = (minute: number) => new Date(Date.UTC(2038, 3, 7, 9, minute)).toISOString();
const wish = "我对潮汐历感兴趣。";
const attempt = "我试着写了潮汐历的第一组读数。";
const question = "潮汐历上的数字要怎么读？";

function resumed(t: TestContext, withAttempt: boolean) {
  const f = createFixture([], { now: () => new Date(at(0)) });
  t.after(() => f.close());
  const { roleId, app: { config } } = f;
  const history = withStorage(f, ({ business }) => {
    const { db } = business;
    const { windowId } = business.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
    const autonomy = new AutonomyStore(db, roleId, "UTC");
    const conversation = new ConversationStore(db, roleId, "UTC");
    const projects = new LifeProjectService(db, roleId);
    const { wakeId } = autonomy.createWake({ kind: "scheduled", scheduledAt: at(1), intent: "看看港口的水位", now: at(0) });
    const { taskId, execution, activity } = autonomy.beginDueWake({ windowId, selectedWakeId: wakeId, now: at(1) })!;
    function commit(executionId: string, content: string, now: string) {
      conversation.commitConversation({ executionId, content, statePatch: {}, countsAsConversationRound: false, now });
      return projects.record(executionId, now);
    }
    function resume(sourceExecutionId: string, now: string) {
      const next = conversation.beginTaskContinuation({ taskId, windowId, sourceExecutionId, now })!;
      assert.equal(autonomy.resumeActivity(taskId, next, sourceExecutionId)?.activityId, activity.activityId);
      return next.executionId;
    }
    const first = execution.executionId;
    assert.equal(commit(first, wish, at(1))?.kind, "thought");
    let previous = first;
    if (withAttempt) {
      previous = resume(first, at(2));
      const { toolCall: { toolCallId } } = business.beginToolCall({
        roleId, taskId, executionId: previous, stepKey: "entries", toolName: "workspace_write", args: {}
      });
      business.saveToolResult({ roleId, toolCallId, status: "success", rawResponse: { path: "潮汐历.tsv" }, now: at(2) });
      assert.equal(commit(previous, attempt, at(2))?.kind, "attempt");
    }
    const last = resume(previous, at(3));
    const summary = "该把码头的门锁上了。";
    assert.equal(commit(last, summary, at(3)), undefined);
    autonomy.updateActivity({ activityId: activity.activityId, status: "completed", summary, now: at(3) });
    autonomy.completeWake({ wakeId, now: at(3) });
    business.finishTask({ roleId, taskId, status: "completed", endReason: "AUTONOMY_FINISHED" });
    const view = projects.project(at(30), question);
    assert.equal(JSON.parse(view!).上次.未经核实的自述, withAttempt ? attempt : wish);
    return { first, previous, last, wakeId, summary, view };
  });
  const pkg = captureRoleTransfer(config, roleId);
  const target = parseBackendConfig(["--app-root", join(f.root, "receiver"), "--port", "0"]);
  const paths = rolePaths(target.dataRoot, roleId);
  return { ...history, pkg, roleId, target, paths };
}

test("一次独处里先起意、续行时动手、末段另谈他事，迁移仍按各段原话和工具回执读回", t => {
  const { first, previous, last, wakeId, summary, view, pkg, roleId, paths, target } = resumed(t, true);
  assert.equal(pkg.tables.life_project_steps.length, 2);
  stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(target, pkg));
  const installed = RoleStorage.openExisting(paths);
  try {
    const { db } = installed.business;
    const projects = new LifeProjectService(db, roleId);
    assert.equal(projects.project(at(30), question), view);
    assert.deepEqual(db.prepare("SELECT execution_id,digest FROM autonomy_records ORDER BY occurred_at").all(), [
      { execution_id: first, digest: wish }, { execution_id: previous, digest: attempt }, { execution_id: last, digest: summary }
    ]);
    assert.deepEqual(db.prepare(`SELECT DISTINCT scope_kind,scope_id FROM experience_references r
      JOIN experience_derivations USING(evidence_id) WHERE target_kind='project_step'`).all(),
      [{ scope_kind: "autonomy", scope_id: wakeId }]);
    assert.equal(db.prepare("SELECT count(*) FROM autonomy_wakes").pluck().get(), 1);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { installed.close(); }
  assert.equal(captureRoleTransfer(target, roleId).timelineFingerprint, pkg.timelineFingerprint);
});

test("续行前的念头只作私人历史，缺失首段原件或任务归属时，末段摘要和步骤文案都不能补证", t => {
  const { first, view, pkg, roleId, target, paths } = resumed(t, false);
  assert.equal(pkg.tables.life_project_steps.length, 1);
  for (const damage of ["withdrawn", "wrongTask", "otherWindow", "missingEvidence"] as const) {
    const incoming = structuredClone(pkg);
    const tables = incoming.tables;
    tables.autonomy_activities[0]!.summary = wish;
    const message = tables.messages.find(row => row.execution_id === first)!;
    if (damage === "withdrawn") message.deleted_at = at(5);
    if (damage === "wrongTask") tables.execution_tasks.find(row => row.execution_id === first)!.relation = "references";
    if (damage === "otherWindow") message.window_id = tables.windows.find(row => row.kind === "main")!.window_id!;
    if (damage === "missingEvidence") tables.evidence_records = tables.evidence_records.filter(row => row.execution_id !== first);
    incoming.timelineFingerprint = roleTransferTimelineFingerprint(incoming);
    const signed = roleTransferWithAncestors(incoming, []);
    assert.throws(() => stageRoleTransfer(paths, signed, resolveRoleTransferBindings(target, signed)),
      /ROLE_TRANSFER_INTERACTION_SOURCE_INVALID/u, damage);
  }
  stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(target, pkg));
  const installed = RoleStorage.openExisting(paths);
  try {
    const { db } = installed.business;
    assert.equal(new LifeProjectService(db, roleId).project(at(30), question), view);
    assert.equal(db.prepare("SELECT last_meaningful_at FROM roles").pluck().get(), null);
    assert.deepEqual(db.prepare(`SELECT record_kind,disposition,priority FROM autonomy_records
      JOIN autonomy_evidence_policy USING(execution_id) WHERE execution_id=?`).get(first),
      { record_kind: "legacy_unclassified", disposition: "review_required", priority: 0 });
    assert.equal(db.prepare(`SELECT count(*) FROM messages JOIN windows USING(window_id)
      WHERE windows.source<>'nowadays-autonomy'`).pluck().get(), 0);
  } finally { installed.close(); }
});

test("同刻续行不靠行序猜测阅读归属，原始工具、送达和本人自述缺一不可", t => {
  const now = at(45);
  const f = createFixture([], { now: () => new Date(now) });
  t.after(() => f.close());
  const { roleId, app: { config } } = f;
  const read = "我读了树轮年表的拼接办法。";
  const first = withStorage(f, ({ business }) => {
    const { db } = business;
    const { windowId } = business.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
    const autonomy = new AutonomyStore(db, roleId, "UTC");
    const conversation = new ConversationStore(db, roleId, "UTC");
    const projects = new LifeProjectService(db, roleId);
    projects.seed("树轮年表", "想给木屋断代", "哪里有例图？", now);
    const { wakeId } = autonomy.createWake({ kind: "scheduled", scheduledAt: now, intent: "翻阅林场资料", now });
    const { taskId, execution: { executionId }, activity } = autonomy.beginDueWake({ windowId, selectedWakeId: wakeId, now })!;
    const { toolCall: { toolCallId } } = business.beginToolCall({
      roleId, taskId, executionId, stepKey: "notes", toolName: "mcp_forest", args: {}
    });
    const rawResponse = { structuredContent: { url: "https://archive.invalid/rings", text: "树轮年表可以按交叠年段拼接。" } };
    business.saveToolResult({ roleId, toolCallId, status: "success", rawResponse, now });
    const modelCallId = conversation.startModelCall({
      executionId, taskId, purpose: "autonomous", resourceId: business.listRoleBindings(roleId)[0]!.resourceId,
      modelName: "offline-chat", protocol: "openai-chat", now
    });
    const content = JSON.stringify({ status: "success", result: pageWebFragments(extractMcpWebFragments(rawResponse)) });
    recordAcceptedWebReadings(db, { roleId, executionId, taskId, windowId, modelCallId, now,
      messages: [{ role: "tool", toolCallId, source: { toolCallId }, content }] });
    conversation.finishModelCall({ modelCallId, status: "succeeded", errorCode: null, now });
    conversation.commitConversation({ executionId, content: read, statePatch: {}, countsAsConversationRound: false, now });
    assert.equal(projects.record(executionId, now)?.kind, "read");
    const end = conversation.beginTaskContinuation({ taskId, windowId, sourceExecutionId: executionId, now })!;
    assert.ok(autonomy.resumeActivity(taskId, end, executionId));
    const summary = "只借到了两张旧地图。";
    conversation.commitConversation({ executionId: end.executionId, content: summary, statePatch: {}, countsAsConversationRound: false, now });
    autonomy.updateActivity({ activityId: activity.activityId, status: "completed", summary, now });
    autonomy.completeWake({ wakeId, now });
    business.finishTask({ roleId, taskId, status: "completed", endReason: "AUTONOMY_FINISHED" });
    return executionId;
  });
  const pkg = captureRoleTransfer(config, roleId);
  assert.equal(pkg.tables.life_project_steps[0]?.result_state, "observed");
  const paths = rolePaths(join(f.root, "installed"), roleId);
  for (const fault of ["mismatchedTask", "wrongMessage", "noDelivery"] as const) {
    const other = structuredClone(pkg);
    if (fault === "mismatchedTask") other.tables.web_reading_deliveries[0]!.task_id = null;
    if (fault === "wrongMessage") other.tables.messages.find(m => m.execution_id === first)!.content = "我只看了目录。";
    if (fault === "noDelivery") other.tables.web_reading_deliveries = [];
    other.timelineFingerprint = roleTransferTimelineFingerprint(other);
    const signed = roleTransferWithAncestors(other, []);
    assert.throws(() => stageRoleTransfer(paths, signed, resolveRoleTransferBindings(config, signed)),
      /ROLE_TRANSFER_INTERACTION_SOURCE_INVALID/u, fault);
  }
  stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(config, pkg));
  const installed = RoleStorage.openExisting(paths);
  try {
    const view = new LifeProjectService(installed.business.db, roleId).project(at(55), "树轮年表看懂了吗？");
    assert.equal(JSON.parse(view!).上次.未经核实的自述, read);
    assert.match(view!, /网页片段/u);
  } finally { installed.close(); }
});

for (const sample of [
  { path: "中途续行", title: "风洞模型", tool: "workspace_edit", line: "我试着修改了风洞模型的支架尺寸。",
    decision: "我决定先搁置风洞模型。", topic: "风洞模型的木条还能用吗？", pause: "搁置" },
  { path: "直接移机", title: "驿路志", tool: "workspace_write", line: "我试着写了驿路志的渡口一节。",
    decision: "我决定暂时暂停驿路志。", topic: "驿路志还缺哪座桥的名字？", pause: "暂停" }
]) {
  test(`行动后当场改口（${sample.path}），移机保留尝试和决定，撤回原话后不再引用`, t => {
    const f = createFixture([], { now: () => new Date(at(60)) });
    t.after(() => f.close());
    const { roleId, app: { config } } = f;
    const { actionId, before } = withStorage(f, ({ business }) => {
      const { db } = business;
      const { windowId } = business.createWindow({ roleId, kind: "custom", source: "nowadays-autonomy" });
      const autonomy = new AutonomyStore(db, roleId, "UTC");
      const conversation = new ConversationStore(db, roleId, "UTC");
      const projects = new LifeProjectService(db, roleId);
      projects.seed(sample.title, "闲时自选", "从哪里开始？", at(60));
      const { wakeId } = autonomy.createWake({ kind: "scheduled", intent: "整理手稿", scheduledAt: at(61), now: at(60) });
      const { taskId, execution, activity } = autonomy.beginDueWake({ windowId, selectedWakeId: wakeId, now: at(61) })!;
      function commit(executionId: string, content: string, now: string) {
        conversation.commitConversation({ executionId, content, statePatch: {}, countsAsConversationRound: false, now });
        return projects.record(executionId, now);
      }
      function resume(sourceExecutionId: string, now: string) {
        const next = conversation.beginTaskContinuation({ taskId, windowId, sourceExecutionId, now })!;
        assert.ok(autonomy.resumeActivity(taskId, next, sourceExecutionId));
        return next.executionId;
      }
      const multiple = sample.path === "中途续行";
      if (multiple) assert.equal(commit(execution.executionId, "先把工坊的卷帘门拉开。", at(61)), undefined);
      const actionId = multiple ? resume(execution.executionId, at(62)) : execution.executionId;
      const { toolCall: { toolCallId } } = business.beginToolCall({
        roleId, taskId, executionId: actionId, stepKey: "edit", toolName: sample.tool, args: {}
      });
      business.saveToolResult({ roleId, toolCallId, status: "success", rawResponse: { path: sample.title + ".md" }, now: at(62) });
      const content = sample.line + sample.decision;
      assert.equal(commit(actionId, content, at(62))?.kind, "attempt");
      const summary = multiple ? "窗台上多了盆仙人掌。" : content;
      if (multiple) assert.equal(commit(resume(actionId, at(63)), summary, at(63)), undefined);
      autonomy.updateActivity({ activityId: activity.activityId, status: "completed", summary, now: at(64) });
      autonomy.completeWake({ wakeId, now: at(64) });
      business.finishTask({ roleId, taskId, status: "completed", endReason: "AUTONOMY_FINISHED" });
      const before = projects.project(at(90), sample.topic);
      assert.ok(before);
      assert.equal(JSON.parse(before).此前行动.未经核实的自述, sample.line);
      assert.ok(JSON.parse(before).上次.摘记.includes(sample.pause));
      return { actionId, before };
    });
    const pkg = captureRoleTransfer(config, roleId);
    assert.equal(pkg.tables.life_projects[0]?.status, "paused");
    assert.equal(pkg.tables.life_project_steps.length, 1);
    const paths = rolePaths(join(f.root, "new-home"), roleId);
    stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(config, pkg));
    const installed = RoleStorage.openExisting(paths);
    try {
      const { db } = installed.business;
      const projects = new LifeProjectService(db, roleId);
      assert.equal(projects.project(at(95)), undefined);
      assert.equal(projects.project(at(95), sample.topic), before);
      assert.equal(db.prepare("UPDATE messages SET deleted_at=? WHERE execution_id=?").run(at(96), actionId).changes, 1);
      assert.equal(projects.project(at(97), sample.topic), undefined);
    } finally { installed.close(); }
  });
}
