import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import Database from "better-sqlite3";
import { AgentGraphRunner } from "../../src/application/conversation/agent-graph.js";
import { createBackendApp, type BackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import type { ConversationTool } from "../../src/domain/conversation.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { AutonomyRecordStore } from "../../src/storage/conversation/autonomy-record-store.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { turnCheckpoints, turnHost } from "../../src/application/conversation/turn-host.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import {
  ScriptedChatModel,
  createFixtureWithModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

const startAt = "2026-11-04T02:00:00.000Z";
const wakeAt = "2026-11-04T03:00:00.000Z";
const rewindAt = "2026-11-04T03:30:00.000Z";
const restartAt = "2026-11-04T04:00:00.000Z";
const crossDayStart = "2026-11-04T15:59:50.000Z";
const crossDayWake = "2026-11-04T15:59:58.000Z";
const afterMidnight = "2026-11-04T16:00:01.000Z";

const stateUpdateTool: ConversationTool = {
  name: "state_update",
  source: "state",
  description: "更新角色状态",
  inputSchema: { type: "object" },
  async execute(args) {
    return { status: "success", adaptedResult: args };
  },
};

function done(text: string): ModelEvent[] {
  return [
    { type: "text_delta", text },
    { type: "completed", stopReason: "stop" },
  ];
}

interface SeededAutonomy {
  taskId: string;
  executionId: string;
  windowId: string;
  wakeId: string;
  activityId: string;
  resourceId: string;
  modelName: string;
}

function seedAutonomy(
  fixture: Fixture,
  scheduledAt: string,
  dueAt: string,
  intent: string,
): SeededAutonomy {
  return withStorage(fixture, (storage) => {
    const autonomy = new AutonomyStore(
      storage.business.db,
      fixture.roleId,
      "Asia/Shanghai",
    );
    const wake = autonomy.createWake({
      kind: "scheduled",
      scheduledAt,
      intent,
      now: scheduledAt,
    });
    const window = storage.business.getOrCreateWindow({
      roleId: fixture.roleId,
      kind: "custom",
      source: "nowadays-autonomy",
    });
    const begun = autonomy.beginDueWake({
      windowId: window.windowId,
      now: dueAt,
    });
    assert.ok(begun);
    const binding = storage.business
      .listRoleBindings(fixture.roleId)
      .find((item) => item.capability === "chat_model");
    assert.ok(binding);
    return {
      taskId: begun.taskId,
      executionId: begun.execution.executionId,
      windowId: window.windowId,
      wakeId: wake.wakeId,
      activityId: begun.activity.activityId,
      resourceId: binding.resourceId,
      modelName: binding.modelName ?? "offline-chat",
    };
  });
}

async function runGraphToFinalCheckpoint(
  fixture: Fixture,
  seeded: SeededAutonomy,
  now: string,
): Promise<void> {
  const storage = RoleStorage.openExisting(
    rolePaths(fixture.app.config.dataRoot, fixture.roleId),
  );
  const store = new ConversationStore(
    storage.business.db,
    fixture.roleId,
    "Asia/Shanghai",
  );
  const model = new ScriptedChatModel([
    [
      { type: "text_delta", text: "先想一下。" },
      {
        type: "tool_call",
        callId: "checkpoint-state",
        name: "state_update",
        arguments: { patch: { mood: "检查点内的状态" } },
      },
      { type: "completed", stopReason: "tool_calls" },
    ],
    [
      { type: "text_delta", text: "原检查点中的最终回复" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  try {
    const runner = new AgentGraphRunner(
      {
        ...turnHost(store, storage.business),
        resolveModel: () => ({
          model,
          resourceId: seeded.resourceId,
          modelName: seeded.modelName,
          protocol: "openai-chat",
        }),
        tools: [stateUpdateTool],
        systemPrompt: () => "检查点测试",
        signal: new AbortController().signal,
        checkRunning: () => {
          if (store.getExecution(seeded.executionId).status !== "running") {
            throw new Error("CHECKPOINT_EXECUTION_NOT_RUNNING");
          }
        },
        emitDelta: (text) => {
          store.appendMessageDelta({
            windowId: seeded.windowId,
            executionId: seeded.executionId,
            text,
            now,
          });
        },
        ensureTask: () => seeded.taskId,
        now: () => new Date(now),
        purpose: "autonomous",
        meter: null,
      },
      turnCheckpoints(storage.checkpoint),
    );
    await runner.run({
      executionId: seeded.executionId,
      roleId: fixture.roleId,
      windowId: seeded.windowId,
      messages: [],
      taskId: seeded.taskId,
    });
  } finally {
    storage.close();
  }
}

function reopen(
  fixture: Fixture,
  model: ScriptedChatModel,
  now: string,
): BackendApp {
  return createBackendApp(
    parseBackendConfig(["--app-root", fixture.root, "--port", "0"]),
    {
      now: () => new Date(now),
      timeZone: "Asia/Shanghai",
      modelPortFactory: () => model,
      disableMemoryRuntime: true,
    },
  );
}

function rows<T>(
  fixture: Fixture,
  sql: string,
  ...params: unknown[]
): T[] {
  return withStorage(fixture, (storage) =>
    storage.business.db.prepare(sql).all(...params),
  ) as T[];
}

test("独处演绎停在工具节点时重启，沿用本人的决定，只结算一次", async t => {
  const model = new ScriptedChatModel([]);
  const f = createFixtureWithModel(model, { now: () => new Date(startAt) });
  t.after(() => f.close());
  const { roleId } = f;
  const { executionId, windowId, taskId } = seedAutonomy(f, startAt, wakeAt, "给自己留一点时间");
  const digest = "我把毡垫翻了个面，坐着歇了一会儿。";
  const args = { outcome: "lived", digest };
  const name = "autonomy_finish";
  withStorage(f, ({ checkpoint }) => checkpoint.saveCheckpoint(1, "tools", {
    executionId, roleId, windowId, taskId, round: 1, text: "", rounds: [], lastRoundEchoOnly: false,
    pendingCalls: [{ wireCallId: "solo", name, arguments: args }],
    messages: [{ role: "assistant", content: "", toolCalls: [{ name, callId: "solo", arguments: args }] }],
    taskAction: null, statePatch: {}, modelCallId: null, wireMapping: {}, stopKind: null, successfulToolCalls: 0, progressNotes: 0,
  }, wakeAt));
  await f.app.close();
  const restored = reopen(f, model, restartAt);
  try {
    await restored.conversation.waitForIdle(roleId);
    assert.equal(model.requests.length, 0);
    assert.deepEqual(rows(f, "SELECT record_kind, digest FROM autonomy_records WHERE execution_id=?", executionId),
      [{ record_kind: "personal_scene", digest }]);
    assert.equal(rows(f, "SELECT 1 FROM execution_stream_events WHERE execution_id=? AND event_type='tool_result_saved'", executionId).length, 1);
    assert.equal(rows(f, "SELECT 1 FROM messages WHERE window_id=?", f.windowId).length, 0);
  } finally {
    await restored.close();
  }
});

test("独处演绎无正文且已保存 done 检查点时重启，原决定只结算一次并可接回", async t => {
  const digest = "我把摊开的旧地图折好，夹进了手边的书里。";
  const model = new ScriptedChatModel([[
    { type: "tool_call", callId: "solo", name: "autonomy_finish", arguments: { outcome: "lived", digest } },
    { type: "completed", stopReason: "tool_calls" },
  ]]);
  let now = startAt;
  let snapshot: { executionId: string; business: Buffer; checkpoint: Buffer } | undefined;
  const f = createFixtureWithModel(model, {
    now: () => new Date(now),
    createTurnEngine(deps, checkpoints) {
      const runner = new AgentGraphRunner(deps, checkpoints);
      return {
        async run(input) {
          const result = await runner.run(input);
          // 图已落盘，宿主还未收到返回值，两个库都停在结算前。
          snapshot = withStorage(f, ({ business, checkpoint }) => ({
            executionId: input.executionId, business: business.db.serialize(), checkpoint: checkpoint.db.serialize(),
          }));
          return result;
        },
      };
    },
  });
  t.after(() => f.close());
  const { app, roleId } = f;
  app.services.autonomy.scheduleWake(roleId, { wakeAt, intent: "整理一下书桌" });
  now = wakeAt;
  assert.ok(app.conversation.runDueAutonomy(roleId));
  await app.conversation.waitForIdle(roleId);
  await app.close();
  assert.equal(model.requests.length, 1);
  assert.ok(snapshot);
  const { executionId, business, checkpoint } = snapshot;
  const paths = rolePaths(app.config.dataRoot, roleId);
  writeFileSync(paths.businessDatabasePath, business);
  writeFileSync(paths.executionDatabasePath, checkpoint);
  const saved = withStorage(f, storage => storage.checkpoint.loadLatestCheckpoint(executionId));
  assert.equal(saved?.nextNode, "done");
  assert.equal(saved.state.text, "");
  assert.deepEqual(rows(f, `SELECT status, state, published_ordinal FROM executions JOIN execution_outputs USING(execution_id)
    WHERE execution_id=?`, executionId), [{ status: "running", state: "open", published_ordinal: 0 }]);
  assert.deepEqual(rows(f, "SELECT execution_id FROM autonomy_records"), []);
  const receipts = () => rows(f, `SELECT stream_event_id FROM execution_stream_events
    WHERE execution_id=? AND event_type='tool_result_saved' AND json_extract(payload_json,'$.internalStepKey') IS NOT NULL
    AND json_extract(payload_json,'$.toolName')='autonomy_finish' AND json_extract(payload_json,'$.status')='success'`, executionId);
  const original = receipts();
  assert.equal(original.length, 1);

  const restored = reopen(f, model, restartAt);
  try {
    await restored.conversation.waitForIdle(roleId);
    assert.equal(model.requests.length, 1);
    assert.deepEqual(receipts(), original);
    assert.deepEqual(rows(f, "SELECT execution_id, record_kind, digest FROM autonomy_records"),
      [{ execution_id: executionId, record_kind: "personal_scene", digest }]);
    assert.deepEqual(withStorage(f, ({ business }) =>
      new AutonomyRecordStore(business.db, roleId).recentScenes(restartAt).map(scene => scene.digest)), [digest]);
    assert.deepEqual(rows(f, "SELECT 1 FROM messages WHERE window_id=?", f.windowId), []);
  } finally {
    await restored.close();
  }
});

test(
  "restart commits the completed graph checkpoint without another model call",
  { timeout: 20_000 },
  async () => {
    const fixture = createFixtureWithModel(new ScriptedChatModel([]), {
      now: () => new Date(startAt),
    });
    let restored: BackendApp | null = null;
    let repeated: BackendApp | null = null;
    try {
      const seeded = seedAutonomy(
        fixture,
        startAt,
        wakeAt,
        "验证原执行检查点恢复",
      );
      await runGraphToFinalCheckpoint(fixture, seeded, wakeAt);
      assert.equal(
        rows<{ status: string }>(
          fixture,
          "SELECT status FROM executions WHERE execution_id = ?",
          seeded.executionId,
        )[0]?.status,
        "running",
      );
      await fixture.app.close();

      const quiet = new ScriptedChatModel([]);
      restored = reopen(fixture, quiet, restartAt);
      await restored.conversation.waitForIdle(fixture.roleId);

      assert.equal(quiet.requests.length, 0);
      const execution = restored.conversation.getExecution(
        fixture.roleId,
        seeded.executionId,
      );
      assert.equal(execution.execution.status, "completed");
      assert.equal(
        rows<{ count: number }>(
          fixture,
          "SELECT COUNT(*) AS count FROM executions",
        )[0]?.count,
        1,
      );
      const replies = rows<{ content: string; status: string }>(
        fixture,
        `SELECT content, status FROM messages
          WHERE execution_id = ? AND sender = 'assistant'
          ORDER BY sequence ASC`,
        seeded.executionId,
      );
      assert.deepEqual(
        replies.map((reply) => [reply.content, reply.status]),
        [["先想一下。原检查点中的最终回复", "completed"]],
      );
      assert.equal(
        restored.services.roles.getState(fixture.roleId).state.mood,
        "检查点内的状态",
      );
      assert.equal(
        restored.services.autonomy.listActivities(fixture.roleId)[0]?.status,
        "completed",
      );
      assert.equal(
        restored.services.autonomy
          .listWakes(fixture.roleId)
          .find((wake) => wake.wakeId === seeded.wakeId)?.status,
        "completed",
      );
      assert.equal(
        restored.conversation.getTask(fixture.roleId, seeded.taskId).status,
        "completed",
      );
      await restored.close();
      restored = null;

      const quietAgain = new ScriptedChatModel([]);
      repeated = reopen(fixture, quietAgain, restartAt);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(quietAgain.requests.length, 0);
      assert.equal(
        rows<{ count: number }>(
          fixture,
          "SELECT COUNT(*) AS count FROM executions",
        )[0]?.count,
        1,
      );
      assert.equal(
        rows<{ count: number }>(
          fixture,
          `SELECT COUNT(*) AS count FROM messages
            WHERE execution_id = ? AND sender = 'assistant' AND status = 'completed'`,
          seeded.executionId,
        )[0]?.count,
        1,
      );
    } finally {
      await repeated?.close();
      await restored?.close();
      await fixture.close();
    }
  },
);

test("restart re-evaluates a running V1 execution on its original autonomous task", async () => {
  const fixture = createFixtureWithModel(new ScriptedChatModel([]), { now: () => new Date(startAt) });
  let restored: BackendApp | null = null;
  try {
    const seeded = seedAutonomy(fixture, startAt, wakeAt, "旧版任务继续");
    await fixture.app.close();
    const legacy = new Database(rolePaths(fixture.app.config.dataRoot, fixture.roleId).executionDatabasePath);
    try {
      legacy.exec(`DROP TABLE execution_checkpoints;
        CREATE TABLE checkpoints (thread_id TEXT, metadata BLOB);
        PRAGMA user_version = 1;`);
      legacy.prepare("INSERT INTO checkpoints VALUES (?, ?)").run(seeded.executionId, '{"step":3}');
    } finally {
      legacy.close();
    }

    const model = new ScriptedChatModel([done("已重新评估旧版任务。")]);
    restored = reopen(fixture, model, restartAt);
    await restored.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 1);
    assert.equal(restored.conversation.getExecution(fixture.roleId, seeded.executionId).execution.status, "failed");
    assert.equal(restored.conversation.getTask(fixture.roleId, seeded.taskId).status, "completed");
    assert.deepEqual(rows(fixture, "SELECT content FROM messages WHERE sender='assistant' AND status='completed'"),
      [{ content: "已重新评估旧版任务。" }]);
  } finally {
    await restored?.close();
    await fixture.close();
  }
});

test(
  "a completed checkpoint with a stale state version is re-evaluated instead of committed",
  { timeout: 20_000 },
  async () => {
    const fixture = createFixtureWithModel(new ScriptedChatModel([]), {
      now: () => new Date(startAt),
    });
    let restored: BackendApp | null = null;
    try {
      const seeded = seedAutonomy(
        fixture,
        startAt,
        wakeAt,
        "状态版本变化后重新评估检查点",
      );
      await runGraphToFinalCheckpoint(fixture, seeded, wakeAt);
      fixture.app.services.roles.setState(fixture.roleId, {
        state: { mood: "重启前的新状态" },
      });
      await fixture.app.close();

      const model = new ScriptedChatModel([done("按最新状态重新判断。")]);
      restored = reopen(fixture, model, restartAt);
      await restored.conversation.waitForIdle(fixture.roleId);

      assert.equal(model.requests.length, 1);
      assert.match(model.requests[0]!.turnContext ?? "", /重启前的新状态/);
      const original = restored.conversation.getExecution(
        fixture.roleId,
        seeded.executionId,
      );
      assert.equal(original.execution.status, "failed");
      const completed = rows<{ content: string }>(
        fixture,
        `SELECT content FROM messages
          WHERE sender = 'assistant' AND status = 'completed'
          ORDER BY sequence ASC`,
      );
      assert.deepEqual(
        completed.map((message) => message.content),
        ["按最新状态重新判断。"],
      );
      assert.equal(
        restored.services.roles.getState(fixture.roleId).state.mood,
        "重启前的新状态",
      );
    } finally {
      await restored?.close();
      await fixture.close();
    }
  },
);

test(
  "restart converges a committed reply whose task finish and activity settlement were lost",
  { timeout: 20_000 },
  async () => {
    const clock = { value: new Date(startAt) };
    const fixture = createFixtureWithModel(
      new ScriptedChatModel([done("自主活动已经完成。")]),
      { now: () => clock.value },
    );
    let restored: BackendApp | null = null;
    let repeated: BackendApp | null = null;
    try {
      const wake = fixture.app.services.autonomy.scheduleWake(
        fixture.roleId,
        { wakeAt, intent: "完成一次自主活动" },
      );
      clock.value = new Date(wakeAt);
      fixture.app.conversation.runDueAutonomy(fixture.roleId);
      await fixture.app.conversation.waitForIdle(fixture.roleId);
      const task = fixture.app.conversation.listTasks(fixture.roleId)[0];
      assert.ok(task);
      assert.equal(task.status, "completed");

      withStorage(fixture, (storage) => {
        storage.business.db
          .prepare(
            "UPDATE tasks SET status = 'active', end_reason = NULL WHERE task_id = ?",
          )
          .run(task.taskId);
        storage.business.db
          .prepare(
            "UPDATE autonomy_activities SET status = 'running', summary = NULL, finished_at = NULL WHERE task_id = ?",
          )
          .run(task.taskId);
        storage.business.db
          .prepare(
            "UPDATE autonomy_wakes SET status = 'claimed', completed_at = NULL WHERE wake_id = ?",
          )
          .run(wake.wakeId);
        const binding = storage.business
          .listRoleBindings(fixture.roleId)
          .find((item) => item.capability === "chat_model");
        assert.ok(binding);
        storage.business.grantResourceContinuation({
          roleId: fixture.roleId,
          taskId: task.taskId,
          resourceId: binding.resourceId,
        });
      });
      await fixture.app.close();

      const quiet = new ScriptedChatModel([]);
      restored = reopen(fixture, quiet, restartAt);
      await restored.conversation.waitForIdle(fixture.roleId);

      assert.equal(quiet.requests.length, 0);
      assert.equal(
        restored.conversation.getTask(fixture.roleId, task.taskId).status,
        "completed",
      );
      assert.equal(
        restored.services.autonomy.listActivities(fixture.roleId)[0]?.status,
        "completed",
      );
      const settledWake = restored.services.autonomy
        .listWakes(fixture.roleId)
        .find((item) => item.wakeId === wake.wakeId);
      assert.equal(settledWake?.status, "completed");
      const continuations = withStorage(fixture, (storage) =>
        storage.business.listResourceContinuations(
          fixture.roleId,
          task.taskId,
        ),
      );
      assert.ok(continuations.length > 0);
      assert.ok(continuations.every((item) => item.endedAt !== null));
      assert.equal(
        rows<{ count: number }>(
          fixture,
          "SELECT COUNT(*) AS count FROM executions",
        )[0]?.count,
        1,
      );
      await restored.close();
      restored = null;

      const quietAgain = new ScriptedChatModel([]);
      repeated = reopen(fixture, quietAgain, restartAt);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(quietAgain.requests.length, 0);
      assert.equal(
        repeated.conversation.getTask(fixture.roleId, task.taskId).status,
        "completed",
      );
      assert.equal(
        rows<{ count: number }>(
          fixture,
          "SELECT COUNT(*) AS count FROM messages WHERE sender = 'assistant' AND status = 'completed'",
        )[0]?.count,
        1,
      );
    } finally {
      await repeated?.close();
      await restored?.close();
      await fixture.close();
    }
  },
);

test(
  "restart refunds an undispatched tool reservation and keeps the ledger consistent",
  { timeout: 20_000 },
  async () => {
    const fixture = createFixtureWithModel(new ScriptedChatModel([]), {
      now: () => new Date(startAt),
    });
    let restored: BackendApp | null = null;
    let repeated: BackendApp | null = null;
    try {
      const seeded = seedAutonomy(
        fixture,
        startAt,
        wakeAt,
        "验证未派发预留跨退出结算",
      );
      const callId = withStorage(fixture, (storage) => {
        const call = storage.business.beginToolCall({
          roleId: fixture.roleId,
          taskId: seeded.taskId,
          executionId: seeded.executionId,
          stepKey: "reservation:1",
          toolName: "workspace_write",
          args: { path: "effect.md" },
        });
        new ConversationStore(
          storage.business.db,
          fixture.roleId,
          "Asia/Shanghai",
        ).startModelCall({
          executionId: seeded.executionId,
          resourceId: seeded.resourceId,
          modelName: seeded.modelName,
          protocol: "openai-chat",
          purpose: "autonomous",
          counted: true,
          now: startAt,
        });
        return call.toolCall.toolCallId;
      });
      fixture.app.services.autonomy.consumePoint(fixture.roleId);
      const reserved = fixture.app.services.autonomy.reserveToolPoint(
        fixture.roleId,
        callId,
      );
      assert.equal(reserved.counted, true);
      assert.equal(
        fixture.app.services.autonomy.getBudget(fixture.roleId).usedPoints,
        2,
      );
      await fixture.app.close();

      const model = new ScriptedChatModel([done("未派发结果之后继续。")]);
      restored = reopen(fixture, model, restartAt);
      await restored.conversation.waitForIdle(fixture.roleId);

      assert.equal(model.requests.length, 1);
      const reservation = withStorage(fixture, (storage) =>
        new AutonomyStore(
          storage.business.db,
          fixture.roleId,
          "Asia/Shanghai",
        ).getToolReservation(callId),
      );
      assert.equal(reservation?.status, "released");
      const result = withStorage(fixture, (storage) =>
        storage.business.getToolResult(fixture.roleId, callId),
      );
      assert.equal(result.status, "failed");
      assert.equal(result.diagnosticCode, "PROCESS_INTERRUPTED");
      const metering = rows<{ counted: number }>(
        fixture,
        "SELECT counted FROM call_metering WHERE call_kind = 'model' OR call_kind = 'tool'",
      );
      const counted = metering.reduce((sum, row) => sum + row.counted, 0);
      assert.equal(
        restored.services.autonomy.getStatus(fixture.roleId).budget
          .usedPoints,
        counted,
      );
      assert.equal(counted, 2);
      await restored.close();
      restored = null;

      const quiet = new ScriptedChatModel([]);
      repeated = reopen(fixture, quiet, restartAt);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(quiet.requests.length, 0);
      assert.equal(
        repeated.services.autonomy.getStatus(fixture.roleId).budget
          .usedPoints,
        2,
      );
    } finally {
      await repeated?.close();
      await restored?.close();
      await fixture.close();
    }
  },
);

test(
  "a reservation released after midnight does not refund the previous day into the new budget",
  { timeout: 20_000 },
  async () => {
    const clock = { value: new Date(crossDayStart) };
    const fixture = createFixtureWithModel(new ScriptedChatModel([]), {
      now: () => clock.value,
    });
    let restored: BackendApp | null = null;
    try {
      const seeded = seedAutonomy(
        fixture,
        crossDayStart,
        crossDayWake,
        "跨日结算未派发预留",
      );
      const callId = withStorage(fixture, (storage) => {
        const call = storage.business.beginToolCall({
          roleId: fixture.roleId,
          taskId: seeded.taskId,
          executionId: seeded.executionId,
          stepKey: "cross-day:1",
          toolName: "workspace_write",
          args: {},
        });
        new ConversationStore(
          storage.business.db,
          fixture.roleId,
          "Asia/Shanghai",
        ).startModelCall({
          executionId: seeded.executionId,
          resourceId: seeded.resourceId,
          modelName: seeded.modelName,
          protocol: "openai-chat",
          purpose: "autonomous",
          counted: true,
          now: crossDayStart,
        });
        return call.toolCall.toolCallId;
      });
      fixture.app.services.autonomy.consumePoint(fixture.roleId);
      fixture.app.services.autonomy.reserveToolPoint(fixture.roleId, callId);
      await fixture.app.close();

      const model = new ScriptedChatModel([done("跨日后的恢复回复。")]);
      restored = reopen(fixture, model, afterMidnight);
      await restored.conversation.waitForIdle(fixture.roleId);

      assert.equal(model.requests.length, 1);
      const budget = restored.services.autonomy.getStatus(fixture.roleId)
        .budget;
      assert.equal(budget.usedPoints, 1);
      const reservation = withStorage(fixture, (storage) =>
        new AutonomyStore(
          storage.business.db,
          fixture.roleId,
          "Asia/Shanghai",
        ).getToolReservation(callId),
      );
      assert.equal(reservation?.status, "released");
      const todayMetering = rows<{ counted: number }>(
        fixture,
        "SELECT counted FROM call_metering WHERE created_at >= ?",
        "2026-11-04T16:00:00.000Z",
      );
      assert.equal(
        todayMetering.reduce((sum, row) => sum + row.counted, 0),
        1,
      );
    } finally {
      await restored?.close();
      await fixture.close();
    }
  },
);

async function verifyRecoveredToolRound(suffix: string) {
  const fixture = createFixtureWithModel(new ScriptedChatModel([]), { now: () => new Date(startAt) });
  let restored: BackendApp | null = null;
  try {
    await fixture.app.close();
    const earlier = "河边展馆今天提前闭馆。我把门口告示和你发来的时间表放在一起核对过了，两个落款日期不同。我们先去看街对面的展，再回来问工作人员。";
    // 直接停在第二轮只写了草稿的进程上，保留真实 SQLite 节点检查点。
    const script = `
      import { createBackendApp } from "./src/bootstrap/app.ts";
      import { parseBackendConfig } from "./src/bootstrap/config.ts";
      const [root, roleId, windowId, now] = process.argv.slice(1);
      let round = 0;
      const model = { async *stream() {
        if (++round === 1) {
          yield { type: "text_delta", text: ${JSON.stringify(earlier + (suffix ? "" : "工具轮的草稿尾部"))} };
          yield { type: "tool_call", callId: "state-before-crash", name: "state_update", arguments: { patch: { mood: "已核对" } } };
          yield { type: "completed", stopReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "断在半句" };
        process.exit(77);
      }};
      const app = createBackendApp(parseBackendConfig(["--app-root", root, "--port", "0"]), {
        modelPortFactory: () => model, disablePresetAssistant: true, disableMemoryRuntime: true,
        now: () => new Date(now), timeZone: "Asia/Shanghai",
      });
      app.conversation.submitMessage(roleId, windowId, {
        content: "帮我核对", submissionId: crypto.randomUUID(), sourcePlatform: "nowadays",
      });
      await app.conversation.waitForIdle(roleId);
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
      script, fixture.root, fixture.roleId, fixture.windowId, wakeAt], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 15_000,
    });
    assert.equal(child.status, 77, child.stderr);
    const { executionId, publishedOrdinal } = withStorage(fixture, ({ business, checkpoint }) => {
      const original = business.db.prepare("SELECT execution_id AS executionId, published_ordinal AS publishedOrdinal FROM execution_outputs WHERE state='open'")
        .get() as { executionId: string; publishedOrdinal: number };
      assert.ok(original.publishedOrdinal > 0);
      const saved = checkpoint.loadLatestCheckpoint(original.executionId)!;
      assert.equal(checkpoint.schemaVersion, 2);
      assert.equal(saved.state.outputCheckpoint?.outputEpoch, 1);
      assert.equal(saved.state.outputCheckpoint?.publishedOrdinal, original.publishedOrdinal);
      // 保留真实节点、工具回执与压缩上下文，模拟两个库落盘进度不一致。
      const ordinal = suffix ? 0 : original.publishedOrdinal + 10;
      checkpoint.db.prepare("UPDATE execution_checkpoints SET state_json=json_set(state_json, '$.outputCheckpoint.publishedOrdinal', ?) WHERE execution_id=? AND step=?")
        .run(ordinal, original.executionId, saved.step);
      assert.equal(checkpoint.loadLatestCheckpoint(original.executionId)?.state.outputCheckpoint?.publishedOrdinal, ordinal);
      return original;
    });
    const cursor = rows<{ id: number }>(fixture,
      "SELECT MAX(stream_event_id) AS id FROM execution_stream_events WHERE window_id=?", fixture.windowId)[0]!.id;
    const model = new ScriptedChatModel([
      [
        { type: "text_delta", text: earlier.slice(0, 7) },
        { type: "text_delta", text: earlier.slice(7) },
        ...(suffix ? [{ type: "text_delta" as const, text: suffix }] : []),
        { type: "completed", stopReason: "stop" },
      ],
      done(earlier),
    ]);
    restored = reopen(fixture, model, restartAt);
    await restored.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 1);
    assert.doesNotMatch(JSON.stringify(model.requests[0]!.messages), /工具轮的草稿尾部|断在半句/);
    assert.deepEqual(rows<{ content: string; status: string }>(fixture,
      "SELECT content, status FROM messages WHERE sender='assistant' AND window_id=? ORDER BY sequence", fixture.windowId),
    [
      { content: earlier, status: "interrupted" },
      { content: suffix, status: "completed" },
    ]);
    const deltas = rows<{ delta: string }>(fixture,
      "SELECT json_extract(payload_json,'$.delta') AS delta FROM execution_stream_events WHERE window_id=? AND stream_event_id>? AND event_type='message_delta' ORDER BY stream_event_id",
      fixture.windowId, cursor);
    assert.equal(deltas.map(row => row.delta).join(""), suffix);
    withStorage(fixture, ({ business, checkpoint }) => {
      const { outputs } = new ConversationStore(business.db, fixture.roleId);
      const prior = outputs.readPublished(executionId, 1)!;
      assert.equal(prior.state, "interrupted");
      assert.equal(prior.publishedOrdinal, publishedOrdinal);
      assert.equal(prior.publishedText, earlier);
      const next = outputs.readLatestOutput(executionId)!;
      assert.equal(next.outputEpoch, 2);
      assert.equal(next.state, "completed");
      assert.equal(next.publishedText, suffix);
      assert.equal(checkpoint.loadLatestCheckpoint(executionId)?.state.outputCheckpoint?.outputEpoch, 2);
    });
    if (!suffix) {
      const completion = rows<{ messageId: string; status: string }>(fixture,
        "SELECT m.message_id AS messageId, e.status FROM messages m JOIN executions e ON e.execution_id=m.execution_id WHERE m.window_id=? AND m.sender='assistant' AND m.status='completed'",
        fixture.windowId)[0]!;
      assert.equal(completion.status, "completed");
      assert.deepEqual(rows(fixture, "SELECT segment_id FROM message_segments WHERE message_id=?", completion.messageId), []);
      assert.deepEqual(rows(fixture, "SELECT evidence_id FROM evidence_records WHERE source_kind='message' AND source_id=?", completion.messageId), []);
    }
    assert.equal(restored.services.roles.getState(fixture.roleId).state.mood, "已核对");
    // 新消息明确要求复述时，应能正常发布与旧执行完全相同的长段。
    restored.conversation.submitMessage(fixture.roleId, fixture.windowId, {
      content: "请把刚才关于河边展馆那一整段原样再说一遍。", submissionId: crypto.randomUUID(), sourcePlatform: "nowadays",
    });
    await restored.conversation.waitForIdle(fixture.roleId);
    assert.equal(model.requests.length, 2);
    assert.deepEqual(rows<{ content: string; status: string }>(fixture,
      "SELECT content, status FROM messages WHERE sender='assistant' AND window_id=? ORDER BY sequence DESC LIMIT 1", fixture.windowId),
    [{ content: earlier, status: "completed" }]);
  } finally {
    await restored?.close();
    await fixture.close();
  }
}

test("检查点落后于角色库，强退续行按已发布单元分代且不重复交付",
  { timeout: 25_000 }, () => verifyRecoveredToolRound("恢复后的结论。"));

test("检查点超前于角色库，回声续行不虚构新句段或记忆证据",
  { timeout: 25_000 }, () => verifyRecoveredToolRound(""));
