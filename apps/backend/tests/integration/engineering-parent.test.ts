import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { EngineeringJobs, engineeringWait } from "../../src/storage/conversation/engineering-jobs.js";
import { createFixtureWithModel, deferred, ScriptedChatModel, withStorage } from "../fixtures/conversation-fixture.js";
import { seedEngineeringPool } from "../fixtures/engineering-pool.js";

const call = (name: string, args: object): ModelEvent[] => [
  { type: "tool_call", callId: randomUUID(), name, arguments: args }, { type: "completed", stopReason: "stop" },
];
const say = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }];

for (const channel of ["直聊", "自主", "群聊"]) {
  test(channel + "首个工程请求在途时父任务失败，停止派发且不产生待领唤醒", { timeout: 45_000 }, async () => {
    const received = deferred<void>(), release = deferred<void>();
    const model = new ScriptedChatModel([
      ...(channel === "自主" ? [] : [say("就绪")]),
      call("engineering_task_start", { extId: "sample", prompt: "核对样例" }),
      call("task_control", { action: "finish", status: "failed", endReason: "本次目标无法继续" }),
      say("本次任务失败"),
    ]);
    const f = createFixtureWithModel({ async *stream(request) {
      if (model.requests.length === (channel === "自主" ? 1 : 2)) {
        await Promise.race([received.promise, delay(15_000, undefined, { ref: false })]);
      }
      yield* model.stream(request);
    } }, { disablePresetAssistant: false, presetAssetsDir: "tests/fixtures",
    autonomyReflection: { startupDelayBaseMs: 0, startupJitterMaxMs: 0 } });
    let requests = 0;
    const upstream = http.createServer(async (req, res) => {
      req.resume();
      requests++;
      received.resolve();
      await release.promise;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const delta = { role: "assistant", tool_calls: [{ index: 0, id: "read", type: "function",
        function: { name: "read", arguments: '{"path":"entry.mjs"}' } }] };
      res.end("data: " + JSON.stringify({ id: "offline", model: "offline",
        choices: [{ index: 0, delta, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
    });
    const { app } = f;
    try {
      const port = await listen(upstream, 0, "127.0.0.1");
      await listen(app.server, 0, "127.0.0.1");
      const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng")!.roleId;
      const windowId = app.services.roles.initializeRole(roleId).defaultWindowId;
      const resource = app.services.resources.create({ kind: "model", name: "离线", config: {
        protocol: "openai-chat", baseUrl: "http://127.0.0.1:" + port,
      } });
      const [pi] = app.services.resources.listBindings(roleId);
      seedEngineeringPool(app, resource.resourceId);
      app.services.resources.replaceBindings(roleId, [{ resourceId: pi!.resourceId, capability: "mcp" },
        { resourceId: resource.resourceId, capability: "chat_model", modelName: "offline" }]);
      app.services.activity.resume(roleId);
      if (channel !== "自主") await app.conversation.waitForIdle(roleId);
      if (channel === "群聊") {
        const rooms = app.services.rooms;
        rooms.submit(rooms.create("候车室", [roleId]).roomId, randomUUID(), "请核对样例");
      } else if (channel === "直聊") {
        app.conversation.submitMessage(roleId, windowId, {
          content: "请核对样例", sourcePlatform: "nowadays", submissionId: randomUUID(),
        });
      }
      const read = () => app.roleAccess.withStore(roleId, ({ business }) => {
        const job = new EngineeringJobs(business.db).listRecent()[0];
        if (!job) return;
        return { job, task: business.getTask(roleId, job.taskId),
          wakes: business.db.prepare("SELECT * FROM engineering_wakes WHERE job_id=?").all(job.jobId) };
      });
      for (let i = 0; i < 600 && read()?.task.status !== "failed"; i++) await delay(30);
      assert.equal(read()?.task.endReason, "本次目标无法继续");
      assert.equal(requests, 1);
      release.resolve();
      for (let i = 0; i < 350 && read()?.job.status === "running"; i++) await delay(30);
      const result = read()!;
      assert.equal(result.job.status, "cancelled");
      assert.equal(result.job.origin, channel === "自主" ? "autonomous" : "user");
      assert.equal(result.job.windowId === null, channel === "群聊");
      assert.deepEqual(result.wakes, []);
      assert.equal(requests, 1);
      assert.deepEqual(app.appStore.db.prepare("SELECT status FROM token_usage_records WHERE job_id=?").all(result.job.jobId),
        [{ status: "unknown" }]);
    } finally {
      release.resolve();
      await f.close();
      upstream.closeAllConnections();
      upstream.close();
    }
  });
}

test("终态已提交但通知遗漏时，同一审查租约仍在派发前被拒绝", async () => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  const { app, roleId } = f;
  try {
    const port = await listen(app.server, 0, "127.0.0.1");
    const taskId = withStorage(f, ({ business }) => business.createTask({ roleId, goal: "审查" }).taskId);
    const config = { protocol: "openai-chat" as const, baseUrl: "http://127.0.0.1:1" };
    const { resourceId } = app.services.resources.create({ kind: "model", name: "离线工程", config });
    const issue = () => app.services.modelProxy.issueJob(roleId, { resourceId, modelName: "offline", config, driver: "sdk" },
      false, Date.now() + 30_000, undefined, undefined, { jobId: "review", taskId, executorId: "pi", purpose: "review" });
    const { lease } = issue();
    // 故意跳过应用层提交后回调，验证代理仅凭角色库就能收回权限。
    withStorage(f, ({ business }) => business.finishTask({ roleId, taskId, status: "failed", endReason: "结束" }));
    assert.throws(issue, { code: "PI_LEASE_REVOKED" });
    const response = await fetch("http://127.0.0.1:" + port + "/v1/internal/model-proxy/chat/completions", {
      method: "POST", headers: { authorization: "Bearer " + lease, "content-type": "application/json" },
      body: JSON.stringify({ model: "offline", messages: [] }),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(app.appStore.db.prepare("SELECT status FROM token_usage_records WHERE task_id=?").all(taskId), []);
  } finally { await f.close(); }
});

test("取消原子清理早到回执，重启只归档迟到结果并清除旧版本的孤立唤醒", async () => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  const { app, roleId, windowId } = f;
  let restarted: ReturnType<typeof createBackendApp> | undefined;
  try {
    const taskId = withStorage(f, ({ business }) => {
      const { taskId } = business.createTask({ roleId, goal: "核对" });
      const jobs = new EngineeringJobs(business.db);
      for (const jobId of ["early", "late"]) jobs.register({
        jobId, roleId, taskId, windowId, origin: "user", extId: "sample", title: "核对",
        workDir: f.root, modelResourceId: null, modelName: null, startedAt: new Date().toISOString(),
      });
      business.pauseTask({ roleId, taskId, endReason: "等待", waitReason: engineeringWait });
      jobs.settle("early", "completed", "完成", new Date().toISOString());
      assert.ok(business.db.prepare("SELECT 1 FROM engineering_wakes").get());
      return taskId;
    });
    app.conversation.cancelTask({ roleId, taskId });
    withStorage(f, ({ business }) => {
      assert.equal(business.db.prepare("SELECT 1 FROM engineering_wakes").get(), undefined);
      business.db.prepare("INSERT INTO engineering_wakes(wake_id,job_id) VALUES ('pi:early','early')").run();
    });
    await app.close();
    restarted = createBackendApp(app.config, { modelPortFactory: () => f.model, disableMemoryRuntime: true, disablePresetAssistant: true });
    restarted.roleAccess.withStore(roleId, ({ business }) => {
      const jobs = new EngineeringJobs(business.db);
      assert.equal(jobs.find("early")?.status, "completed");
      assert.equal(jobs.find("late")?.status, "interrupted_unknown");
      assert.equal(jobs.settle("late", "completed", "重复", new Date().toISOString()), false);
      assert.equal(jobs.awaiting(taskId), false);
    });
  } finally { await restarted?.close(); await f.close(); }
});
