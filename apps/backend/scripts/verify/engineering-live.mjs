// 从 apps/backend 运行 node scripts/verify/engineering-live.mjs --live。一次派工可能产生多次计费请求。
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const prefix = "NOWADAYS_LIVE_ENGINEERING_";
const read = name => process.env[prefix + name]?.trim();

async function run() {
  if (process.argv.length !== 3 || process.argv[2] !== "--live") {
    console.log("SKIPPED 请显式传入 --live 并配置 NOWADAYS_LIVE_ENGINEERING_{EXECUTOR,PROTOCOL,BASE_URL,MODEL,KEY}。真实上游可能收费。");
    return;
  }
  const executorId = read("EXECUTOR"), protocol = read("PROTOCOL"), modelName = read("MODEL");
  const baseUrl = read("BASE_URL"), secret = read("KEY");
  // 避免令牌随进程环境被子进程继承。
  for (const name of Object.keys(process.env)) if (name.startsWith(prefix)) delete process.env[name];
  if (!executorId || !protocol || !modelName || !baseUrl || !secret) {
    console.error("ENGINEERING_LIVE_CONFIG_INVALID");
    process.exitCode = 2;
    return;
  }
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    console.error("ENGINEERING_LIVE_ENDPOINT_INVALID");
    process.exitCode = 2;
    return;
  }
  console.log("即将通过指定工程模型发起可能收费的请求。账本仅报告上游返回的用量，实际收费以 API 账户账单为准。");
  const { register } = await import("tsx/esm/api");
  register();
  const { engineeringRoute } = await import("../../src/mcp/engineering-route.ts");
  const { engineeringCatalog } = await import("../../src/mcp/engineering-catalog.ts");
  const executor = engineeringCatalog().find(item => item.id === executorId);
  if (!executor?.installed) throw Error("ENGINEERING_UNAVAILABLE");
  const actual = engineeringRoute({ protocol, baseUrl }, executor.modelProtocols);
  if (!executor.modelProtocols.includes(actual.protocol)) {
    console.error("ENGINEERING_LIVE_PROTOCOL_INVALID");
    process.exitCode = 2;
    return;
  }
  const { listen } = await import("../../src/bootstrap/app.ts");
  const { createFixture } = await import("../../tests/fixtures/conversation-fixture.ts");
  const fixture = createFixture([[{ type: "text_delta", text: "就绪" }, { type: "completed", stopReason: "stop" }]],
    { disablePresetAssistant: false, presetAssetsDir: path.resolve(import.meta.dirname, "../../tests/fixtures") });
  const { app } = fixture;
  const { managedEngineering, roles, resources, engineeringPool, activity } = app.services;
  const signal = AbortSignal.timeout(120_000);
  let taskId;
  try {
    const roleId = app.appStore.getRoleIndexByBuiltinKey("xiacheng").roleId;
    const windowId = roles.initializeRole(roleId).defaultWindowId;
    const offline = resources.create({ kind: "model", name: "离线", config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" } });
    const mcp = resources.listBindings(roleId).find(item => item.capability === "mcp");
    resources.replaceBindings(roleId, [{ capability: "mcp", resourceId: mcp.resourceId },
      { capability: "chat_model", modelName: "dialogue", resourceId: offline.resourceId }]);
    await listen(app.server, 0, "127.0.0.1");
    activity.resume(roleId);
    await app.conversation.waitForIdle(roleId, 30000);
    const { resourceId } = resources.create({ name: "工程联调", kind: "model", config: { protocol, baseUrl }, secret });
    engineeringPool.update({ enabled: true, allowShell: false, defaultExecutorId: executorId,
      members: [{ resourceId, modelName, enabled: true }],
      executors: [{ id: executorId, enabled: true, allowedMembers: [{ resourceId, modelName }] }] });
    const context = app.roleAccess.withStore(roleId, ({ business }) => {
      const { executionId } = business.createExecution({ roleId, windowId, triggerType: "user_message" });
      const { taskId } = business.createTask({ roleId, goal: "工程连通性检查", initiatorExecutionId: executionId });
      business.linkExecutionTask({ roleId, taskId, executionId, relation: "initiates" });
      return { roleId, taskId, windowId, executionId, signal };
    });
    taskId = context.taskId;
    const tools = await managedEngineering.tools(roleId, taskId);
    const start = tools.find(tool => tool.name === "engineering_task_start");
    if (!start) throw Error("ENGINEERING_UNAVAILABLE");
    const { adaptedResult } = await start.execute({ executorId, extId: "sample",
      prompt: "仅做连通性检查。不要使用任何工具，不要读写文件。只回答 ENGINEERING_OK。" }, context);
    if (!adaptedResult?.jobId) throw Error("ENGINEERING_DISPATCH_FAILED");
    while (managedEngineering.running().some(row => row.jobId === adaptedResult.jobId))
      await delay(200, undefined, { signal });
    const result = managedEngineering.recent().find(row => row.jobId === adaptedResult.jobId);
    if (result?.status !== "completed" || !result.summary?.includes("ENGINEERING_OK")) throw Error("ENGINEERING_RESULT_INVALID");
    console.log("ENGINEERING_LIVE_OK");
  } finally {
    try {
      for (const job of managedEngineering.running()) await managedEngineering.cancel(job.jobId);
      const rows = app.appStore.db.prepare(`SELECT protocol, status, usage_reported, input_tokens, output_tokens, cached_tokens, cache_creation_tokens
        FROM token_usage_records WHERE executor_id=? AND task_id=? AND source_call_id LIKE 'engineering:%'`).all(executorId, taskId ?? "");
      console.log(JSON.stringify({ executorId, protocol, calls: rows.length, usage: rows }));
    } finally { await fixture.close(); }
  }
}

run().catch(error => {
  const known = ["ENGINEERING_UNAVAILABLE", "ENGINEERING_DISPATCH_FAILED", "ENGINEERING_RESULT_INVALID"];
  console.error(known.includes(error.message) ? error.message : error.name === "AbortError" ? "ENGINEERING_LIVE_TIMEOUT" : "ENGINEERING_LIVE_FAILED");
  process.exitCode = 1;
});
