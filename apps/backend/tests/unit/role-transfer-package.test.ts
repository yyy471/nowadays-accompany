import { LifeProjectService } from "../../src/application/memory/life-project-service.js";
import { RelationshipEvolutionService } from "../../src/application/memory/relationship-evolution-service.js";
import { relationshipGuidance } from "../../src/application/memory/relationship-projection.js";
import { AutonomyStore } from "../../src/storage/conversation/autonomy-store.js";
import { AutonomyRecordStore } from "../../src/storage/conversation/autonomy-record-store.js";
import { interactionMessage } from "../fixtures/interaction-evidence.js";
import { CharacterThreadService } from "../../src/application/memory/character-thread-service.js";
import { LearnedPreferenceService } from "../../src/application/memory/learned-preference-service.js";
import { INTERACTION_TABLES } from "../../src/application/transfer/role-transfer-data.js";
import { applyRoleTransfer, preflightRoleTransfer } from "../../src/application/transfer/role-transfer.js";
import { directAudience } from "../../src/domain/experience-visibility.js";
import { teaEvidence } from "../fixtures/interaction-evidence.js";
import { registerMessageEvidence, upsertEvidence } from "../../src/storage/memory/evidence.js";
import { MainStageCandidateStore } from "../../src/storage/conversation/main-stage-candidate-store.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { SceneFieldStore } from "../../src/storage/conversation/scene-field-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { SceneExtractionStore } from "../../src/storage/conversation/scene-extraction-store.js";
import { ConversationOutputDelivery } from "../../src/application/conversation/conversation-output-delivery.js";
import { PresentationAckStore } from "../../src/storage/conversation/presentation-ack-store.js";
import { ConversationStreamCursorStore } from "../../src/storage/conversation/conversation-stream-cursor-store.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import {
  captureRoleTransfer, readRoleTransferPackage, readRoleTransferPackageAsync, resolveRoleTransferBindings,
  roleTransferTimelineFingerprint, roleTransferWithAncestors, stageRoleTransfer, writeRoleTransferPackage,
} from "../../src/application/transfer/role-transfer-package.js";
import { canonicalJson, sha256 } from "../../src/application/transfer/role-transfer-data.js";
import { sceneImageSettingsSchema } from "../../src/domain/scene-image-settings.js";
import { AppStore } from "../../src/storage/core/app-store.js";
import { RoleActivityStore } from "../../src/storage/role/role-activity-store.js";
import { RoleStorage } from "../../src/storage/core/role-storage.js";
import { DiaryWriteJournalStore } from "../../src/storage/memory/diary-write-journal-store.js";
import { createTaskPlan, finishReview, getTaskPlan, startReview } from "../../src/storage/conversation/task-plans.js";
import { SceneImageSettingsStore } from "../../src/storage/media/scene-image-settings-store.js";
import { readSceneReference, saveSceneReference } from "../../src/storage/media/scene-reference.js";
import { inspectImage } from "../../src/application/media/image-inspect.js";
import sharp from "sharp";

const NOW = "2026-11-20T00:00:00.000Z";
const roleInput = { displayName: "阿临", definition: { text: "喜欢下雨时读书" } };
const SOURCE_KEY = "source-model-key-717355";
const TARGET_KEY = "target-model-key-804486";
const HISTORICAL_KEY = "old-model-key-126791";
const ENV_KEY = "mcp-env-value-297411";

function installation() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-transfer-package-"));
  return parseBackendConfig(["--app-root", root, "--port", "0"]);
}

function removeInstallation(config: ReturnType<typeof installation>): void {
  fs.rmSync(config.appRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/** 迁移包读取用例使用独立临时目录，避免与安装目录或并发用例互相干扰。 */
function readFixtureDir(t: import("node:test").TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nowadays-transfer-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const options = { disablePresetAssistant: true, disableMemoryRuntime: true };

test("DL-256 计划与尝试索引随包迁移，原稿与本机签审不能直接替迁入的候选稿验收", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const { roleId, defaultWindowId } = app.services.roles.createRole(roleInput);
  await app.close();
  const legacy = captureRoleTransfer(source, roleId);
  Reflect.deleteProperty(legacy.tables, "task_plans");
  Reflect.deleteProperty(legacy.tables, "task_step_attempts");
  assert.equal(roleTransferTimelineFingerprint(legacy), legacy.timelineFingerprint);
  const oldFile = path.join(source.appRoot, "v54.json");
  writeRoleTransferPackage(oldFile, roleTransferWithAncestors(legacy, []));
  assert.equal(readRoleTransferPackage(oldFile).timelineFingerprint, legacy.timelineFingerprint);

  const storage = RoleStorage.openExisting(rolePaths(source.dataRoot, roleId));
  const tasks: string[] = [];
  try {
    const { business } = storage;
    for (const windowId of [defaultWindowId, null]) {
      const { executionId } = business.createExecution({ roleId, windowId, triggerType: "user_message" });
      const { taskId } = business.createTask({ roleId, goal: "审阅", initiatorExecutionId: executionId });
      tasks.push(taskId);
      business.linkExecutionTask({ roleId, taskId, executionId, relation: "initiates" });
      createTaskPlan(business.db, taskId, { action: "plan", mode: "reviewed", steps: [
        { key: "read", goal: "复核稿件", check: "review" },
        { key: "check", goal: "核对回执", check: "result", tool: "sample", target: { authorization: ENV_KEY } },
      ] });
      startReview(business.db, taskId, executionId, "read", "review", "不得随包迁移的原稿", undefined);
      finishReview(business.db, taskId, "read", "review", { decision: "pass", feedback: "本机通过" });
      assert.equal(getTaskPlan(business.db, taskId)?.current?.key, "check");
      business.pauseTask({ roleId, taskId, waitReason: "AWAITING_USER_INPUT", endReason: "等待补充" });
      business.commitExecution({ roleId, executionId, stateVersionCommitted: 1 });
    }
  } finally { storage.close(); }
  const pkg = captureRoleTransfer(source, roleId);
  assert.equal(pkg.tables.task_plans.length, 2);
  assert.equal(pkg.tables.task_step_attempts.length, 2);
  assert.doesNotMatch(JSON.stringify(pkg), new RegExp("不得随包迁移的原稿|" + ENV_KEY));
  const invalid = structuredClone(pkg);
  invalid.tables.task_step_attempts[0]!.review_json = JSON.stringify({ decision: "pass", feedback: "伪造" });
  invalid.timelineFingerprint = roleTransferTimelineFingerprint(invalid);
  assert.throws(() => writeRoleTransferPackage(path.join(source.appRoot, "pass.json"), roleTransferWithAncestors(invalid, [])),
    /ROLE_TRANSFER_COLUMNS_INVALID/);
  const swapped = structuredClone(pkg);
  swapped.tables.task_step_attempts[0]!.execution_id = swapped.tables.task_step_attempts[1]!.execution_id!;
  swapped.tables.task_step_attempts[0]!.receipt_key = "stolen";
  swapped.timelineFingerprint = roleTransferTimelineFingerprint(swapped);
  assert.throws(() => writeRoleTransferPackage(path.join(source.appRoot, "swap.json"), roleTransferWithAncestors(swapped, [])),
    /ROLE_TRANSFER_RELATION_INVALID/);
  const paths = rolePaths(target.dataRoot, roleId);
  stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(paths);
  try {
    assert.equal(getTaskPlan(restored.business.db, tasks[0]!)?.current?.key, "read");
    assert.equal(restored.business.getTask(roleId, tasks[0]!).waitReason, "AWAITING_USER_INPUT");
    assert.equal(restored.business.getTask(roleId, tasks[1]!).waitReason, "ROLE_TRANSFER_INTERRUPTED");
  } finally { restored.close(); }
  assert.equal(captureRoleTransfer(target, roleId).timelineFingerprint, pkg.timelineFingerprint);
});

test("按服饰往返两张参考图，旧包无参考表仍保留原指纹", async (t) => {
  const source = installation();
  const target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const roleId = app.services.roles.createRole(roleInput).roleId;
  const legacy = captureRoleTransfer(source, roleId);
  Reflect.deleteProperty(legacy.tables, "role_scene_references");
  assert.equal(legacy.timelineFingerprint, roleTransferTimelineFingerprint(legacy));
  const { digest: _digest, ...body } = legacy;
  const legacyPath = path.join(source.appRoot, "legacy.json");
  fs.writeFileSync(legacyPath, canonicalJson({ ...body, digest: sha256(canonicalJson(body)) }));
  assert.equal(readRoleTransferPackage(legacyPath).timelineFingerprint, legacy.timelineFingerprint);
  const storage = RoleStorage.openExisting(rolePaths(source.dataRoot, roleId));
  const outfits = [randomUUID(), randomUUID()];
  const images = [];
  try {
    for (const [index, outfitId] of outfits.entries()) {
      storage.business.db.prepare("INSERT INTO outfits(outfit_id,role_id,name,created_at,updated_at) VALUES(?,?,?,?,?)")
        .run(outfitId, roleId, "穿搭" + index, NOW, NOW);
      const image = await sharp({ create: { width: 3, height: 3, channels: 3, background: index ? "blue" : "red" } }).png().toBuffer();
      images.push(image);
      saveSceneReference(storage, roleId, outfitId, { fileName: "衣服.png", data: image }, await inspectImage(image, "衣服.png"));
    }
  } finally { storage.close(); }
  const current = captureRoleTransfer(source, roleId);
  assert.notEqual(current.timelineFingerprint, legacy.timelineFingerprint);
  const targetPaths = rolePaths(target.dataRoot, roleId);
  stageRoleTransfer(targetPaths, current, resolveRoleTransferBindings(target, current, {}));
  const restored = RoleStorage.openExisting(targetPaths);
  try {
    for (const [index, outfitId] of outfits.entries()) {
      assert.deepEqual(readSceneReference(restored, roleId, outfitId).data, images[index]);
      assert.throws(() => readSceneReference(restored, randomUUID(), outfitId), /参考图/);
    }
  } finally { restored.close(); }
  assert.equal(captureRoleTransfer(target, roleId).timelineFingerprint, current.timelineFingerprint);
});

test("V34 窗口模式与消息删除标记往返，缺列旧包与默认快照共用时间线", async (t) => {
  const source = installation();
  const target = installation();
  const legacyTarget = installation();
  const app = createBackendApp(source, options);
  t.after(async () => {
    await app.close();
    removeInstallation(source); removeInstallation(target); removeInstallation(legacyTarget);
  });
  const role = app.services.roles.createRole(roleInput);
  // 默认列不进入导出投影：新版本采集的默认包与旧 v1 包同形。
  const defaults = captureRoleTransfer(source, role.roleId);
  for (const row of defaults.tables.windows) {
    assert.equal(Object.hasOwn(row, "dialogue_mode"), false);
    assert.equal(Object.hasOwn(row, "story_auto_continue"), false);
  }
  for (const row of defaults.tables.executions) assert.equal(Object.hasOwn(row, "dialogue_mode"), false);
  for (const row of defaults.tables.messages) assert.equal(Object.hasOwn(row, "deleted_at"), false);
  // 显式写回默认值不改变时间线指纹，旧包与升级后快照仍可比较。
  const explicitDefaults = structuredClone(defaults);
  for (const row of explicitDefaults.tables.windows) Object.assign(row, { dialogue_mode: "chat", story_auto_continue: 0 });
  for (const row of explicitDefaults.tables.executions) Object.assign(row, { dialogue_mode: "chat" });
  for (const row of explicitDefaults.tables.messages) Object.assign(row, { deleted_at: null });
  assert.equal(roleTransferTimelineFingerprint(explicitDefaults), defaults.timelineFingerprint);

  // 旧包形态（缺 V34 列）可读取并应用到本地旧包。
  const { digest: _digest, ...legacyBody } = defaults;
  const legacyPath = path.join(source.appRoot, "legacy-v34.json");
  fs.writeFileSync(legacyPath, canonicalJson({ ...legacyBody, digest: sha256(canonicalJson(legacyBody)) }));
  const legacy = readRoleTransferPackage(legacyPath);
  const legacyTargetPaths = rolePaths(legacyTarget.dataRoot, role.roleId);
  stageRoleTransfer(legacyTargetPaths, legacy, resolveRoleTransferBindings(legacyTarget, legacy, {}));
  assert.equal(captureRoleTransfer(legacyTarget, role.roleId).timelineFingerprint, defaults.timelineFingerprint);

  // 非默认模式与逻辑删除标记进入导出、指纹与导入往返。
  const submitted = app.conversation.submitMessage(role.roleId, role.defaultWindowId, {
    content: "故事模式下的第一句。", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  const sourceStorage = RoleStorage.openExisting(rolePaths(source.dataRoot, role.roleId));
  const executionId = randomUUID();
  try {
    const { db } = sourceStorage.business;
    db.prepare("UPDATE windows SET dialogue_mode = 'story', story_auto_continue = 1 WHERE window_id = ?").run(role.defaultWindowId);
    db.prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?").run(NOW, submitted.message.messageId);
    db.prepare(`INSERT INTO executions (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at,dialogue_mode)
      VALUES (?,?,?,'user_message','completed',?,?,'story')`)
      .run(executionId, role.roleId, role.defaultWindowId, NOW, NOW);
  } finally { sourceStorage.close(); }
  await app.close();

  const pkg = captureRoleTransfer(source, role.roleId);
  assert.equal(pkg.tables.windows.find((row) => row.window_id === role.defaultWindowId)?.dialogue_mode, "story");
  assert.equal(pkg.tables.windows.find((row) => row.window_id === role.defaultWindowId)?.story_auto_continue, 1);
  assert.equal(pkg.tables.messages.find((row) => row.message_id === submitted.message.messageId)?.deleted_at, NOW);
  assert.equal(pkg.tables.executions.find((row) => row.execution_id === executionId)?.dialogue_mode, "story");
  assert.equal(pkg.timelineFingerprint, roleTransferTimelineFingerprint(pkg));

  // 旧 v1 包里的既有消息同样缺 deleted_at 等列，仍应通过缺列严格校验。
  const legacyWithMessage = structuredClone(pkg);
  for (const row of legacyWithMessage.tables.windows) { delete row.dialogue_mode; delete row.story_auto_continue; }
  for (const row of legacyWithMessage.tables.executions) delete row.dialogue_mode;
  for (const row of legacyWithMessage.tables.messages) delete row.deleted_at;
  legacyWithMessage.timelineFingerprint = roleTransferTimelineFingerprint(legacyWithMessage);
  const { digest: _messageDigest, ...messageBody } = legacyWithMessage;
  const messageLegacyPath = path.join(source.appRoot, "legacy-v34-message.json");
  fs.writeFileSync(messageLegacyPath, canonicalJson({ ...messageBody, digest: sha256(canonicalJson(messageBody)) }));
  assert.equal(readRoleTransferPackage(messageLegacyPath).tables.messages
    .find((row) => row.message_id === submitted.message.messageId)?.deleted_at, undefined);

  const targetPaths = rolePaths(target.dataRoot, role.roleId);
  stageRoleTransfer(targetPaths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  assert.equal(captureRoleTransfer(target, role.roleId).timelineFingerprint, pkg.timelineFingerprint);
  const restored = RoleStorage.openExisting(targetPaths);
  try {
    const window = restored.business.db.prepare(
      "SELECT dialogue_mode, story_auto_continue FROM windows WHERE window_id = ?",
    ).get(role.defaultWindowId) as { dialogue_mode: string; story_auto_continue: number };
    assert.deepEqual(window, { dialogue_mode: "story", story_auto_continue: 1 });
    assert.equal(restored.business.db.prepare("SELECT deleted_at FROM messages WHERE message_id = ?")
      .pluck().get(submitted.message.messageId), NOW);
    assert.equal(restored.business.db.prepare("SELECT dialogue_mode FROM executions WHERE execution_id = ?")
      .pluck().get(executionId), "story");
  } finally { restored.close(); }
});

test("DL203/DL208 故事续写轮次与待回复锚点随包往返，旧包缺表仍可导入", async (t) => {
  const source = installation();
  const target = installation();
  const legacyTarget = installation();
  const app = createBackendApp(source, options);
  t.after(async () => {
    await app.close();
    removeInstallation(source); removeInstallation(target); removeInstallation(legacyTarget);
  });
  const role = app.services.roles.createRole(roleInput);
  await app.close();

  const storyIntentId = randomUUID();
  const storyExecutionId = randomUUID();
  const storyMessageId = randomUUID();
  const taskId = randomUUID();
  const promptMessageId = randomUUID();
  const replyRequestId = randomUUID();
  const storage = RoleStorage.openExisting(rolePaths(source.dataRoot, role.roleId));
  try {
    const { db } = storage.business;
    db.prepare("UPDATE windows SET dialogue_mode = 'story' WHERE window_id = ?").run(role.defaultWindowId);
    // 先写外键父行：executions 不引用意图（story_intent_id 为普通文本列），
    // 意图与消息均引用 executions，任务与待回复登记再引用消息/任务。
    db.prepare(`INSERT INTO executions
      (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at,dialogue_mode,story_intent_id)
      VALUES (?,?,?,'user_message','completed',?,?,'story',?)`)
      .run(storyExecutionId, role.roleId, role.defaultWindowId, NOW, NOW, storyIntentId);
    db.prepare(`INSERT INTO story_continue_intents
      (intent_id,role_id,window_id,submission_id,status,execution_id,dialogue_mode,created_at,updated_at)
      VALUES (?,?,?,?,'completed',?,'story',?,?)`)
      .run(storyIntentId, role.roleId, role.defaultWindowId, randomUUID(), storyExecutionId, NOW, NOW);
    db.prepare(`INSERT INTO messages
      (message_id,window_id,sender,content,source_platform,status,sequence,created_at,updated_at,execution_id)
      VALUES (?,?,'assistant','故事自动推进。','nowadays','completed',1,?,?,?)`)
      .run(storyMessageId, role.defaultWindowId, NOW, NOW, storyExecutionId);
    db.prepare(`INSERT INTO messages
      (message_id,window_id,sender,content,source_platform,status,sequence,created_at,updated_at)
      VALUES (?,?,'assistant','任务完成后等你回复。','nowadays','completed',2,?,?)`)
      .run(promptMessageId, role.defaultWindowId, NOW, NOW);
    db.prepare(`INSERT INTO tasks
      (task_id,role_id,goal,status,origin,continuable,wait_reason,created_at,updated_at)
      VALUES (?,?,'等待用户回复','paused','user',1,'AWAITING_USER_INPUT',?,?)`)
      .run(taskId, role.roleId, NOW, NOW);
    db.prepare(`INSERT INTO task_reply_requests
      (request_id,role_id,task_id,window_id,message_id,status,created_at,updated_at)
      VALUES (?,?,?,?,?,'pending',?,?)`)
      .run(replyRequestId, role.roleId, taskId, role.defaultWindowId, promptMessageId, NOW, NOW);
  } finally {
    storage.close();
  }

  // 导出投影保留故事轮次身份、执行与意图双向引用，以及待回复任务/消息锚点。
  const pkg = captureRoleTransfer(source, role.roleId);
  assert.deepEqual(pkg.tables.story_continue_intents.map((row) => row.intent_id), [storyIntentId]);
  assert.equal(pkg.tables.executions.find((row) => row.execution_id === storyExecutionId)?.story_intent_id, storyIntentId);
  assert.deepEqual(pkg.tables.task_reply_requests.map((row) => row.request_id), [replyRequestId]);
  assert.equal(pkg.tables.task_reply_requests[0]?.message_id, promptMessageId);
  assert.equal(pkg.timelineFingerprint, roleTransferTimelineFingerprint(pkg));

  // 通过文件写入/读取后仍保留摘要与同一身份。
  const file = path.join(source.appRoot, "story-roundtrip.json");
  writeRoleTransferPackage(file, pkg);
  const read = readRoleTransferPackage(file);
  assert.equal(read.digest, pkg.digest);
  assert.equal(read.tables.story_continue_intents[0]?.intent_id, storyIntentId);
  assert.equal(read.tables.task_reply_requests[0]?.request_id, replyRequestId);

  // 过渡版/旧 v1 包整体缺少新表且 executions 缺 story_intent_id，校验摘要按原投影保持。
  const legacy = structuredClone(pkg);
  Reflect.deleteProperty(legacy.tables, "story_continue_intents");
  Reflect.deleteProperty(legacy.tables, "task_reply_requests");
  for (const row of legacy.tables.executions) delete row.story_intent_id;
  legacy.timelineFingerprint = roleTransferTimelineFingerprint(legacy);
  const { digest: _legacyDigest, ...legacyBody } = legacy;
  const legacyPath = path.join(source.appRoot, "legacy-no-story.json");
  fs.writeFileSync(legacyPath, canonicalJson({ ...legacyBody, digest: sha256(canonicalJson(legacyBody)) }));
  const legacyRead = readRoleTransferPackage(legacyPath);
  assert.equal(legacyRead.timelineFingerprint, legacy.timelineFingerprint);
  assert.equal(Object.hasOwn(legacyRead.tables, "story_continue_intents"), false);

  // 完整包导入目标：同一意图、执行、消息与待回复任务/锚点身份全部保留。
  const targetPaths = rolePaths(target.dataRoot, role.roleId);
  stageRoleTransfer(targetPaths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(targetPaths);
  try {
    const { db } = restored.business;
    assert.deepEqual(
      db.prepare("SELECT intent_id, execution_id, status FROM story_continue_intents WHERE role_id = ?")
        .get(role.roleId),
      { intent_id: storyIntentId, execution_id: storyExecutionId, status: "completed" },
    );
    assert.equal(db.prepare("SELECT story_intent_id FROM executions WHERE execution_id = ?")
      .pluck().get(storyExecutionId), storyIntentId);
    assert.deepEqual(
      db.prepare("SELECT window_id, execution_id FROM messages WHERE message_id = ?").get(storyMessageId),
      { window_id: role.defaultWindowId, execution_id: storyExecutionId },
    );
    assert.deepEqual(
      db.prepare(`SELECT request_id, task_id, window_id, message_id, status
        FROM task_reply_requests WHERE role_id = ?`).get(role.roleId),
      { request_id: replyRequestId, task_id: taskId, window_id: role.defaultWindowId, message_id: promptMessageId, status: "pending" },
    );
  } finally {
    restored.close();
  }
  assert.equal(captureRoleTransfer(target, role.roleId).timelineFingerprint, pkg.timelineFingerprint);

  // 旧包仍可导入，且导入后按原投影生成相同指纹。
  const legacyTargetPaths = rolePaths(legacyTarget.dataRoot, role.roleId);
  stageRoleTransfer(legacyTargetPaths, legacyRead, resolveRoleTransferBindings(legacyTarget, legacyRead, {}));
  assert.equal(captureRoleTransfer(legacyTarget, role.roleId).timelineFingerprint, legacyRead.timelineFingerprint);
});

test("两套安装走本地凭据，迁移历史和素材且不重放待处理消息", { timeout: 20_000 }, async (t) => {
  const source = installation();
  const target = installation();
  const requests: { authorization: string | undefined; body: string }[] = [];
  const endpoint = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      requests.push({ authorization: request.headers.authorization, body });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"choices":[{"delta":{"content":"目标安装已收到。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  const endpointPort = await listen(endpoint, 0, "127.0.0.1");
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });

  const origin = createBackendApp(source, options);
  const destination = createBackendApp(target, options);
  let targetRuntime: ReturnType<typeof createBackendApp> | undefined;
  t.after(async () => { await origin.close(); await destination.close(); await targetRuntime?.close(); });
  t.after(() => { removeInstallation(source); removeInstallation(target); });
  const role = origin.services.roles.createRole(roleInput);
  const sourceModel = origin.services.resources.create({ kind: "model", name: "来源模型", secret: SOURCE_KEY,
    config: { protocol: "openai-chat", baseUrl: "https://source-model.invalid/v1", modelName: "source-model" } });
  const mcp = origin.services.resources.create({ kind: "mcp", name: "来源 MCP",
    config: { command: "node", args: [], env: { LOCAL_SERVICE_TOKEN: ENV_KEY } } });
  const model = destination.services.resources.create({ kind: "model", name: "目标模型", secret: TARGET_KEY,
    config: { protocol: "openai-chat", baseUrl: `http://127.0.0.1:${endpointPort}/v1`, modelName: "target-model" } });
  // 故意在另一套安装中使用同一个源 ID，确认缺少映射时它不会被采用。
  destination.appStore.db.prepare(`INSERT INTO resources (resource_id,kind,name,enabled,config_json,created_at,updated_at)
    VALUES (?, 'mcp','同 ID 的目标 MCP',1,?,?,?)`).run(mcp.resourceId, '{"command":"node","args":[],"env":{}}', NOW, NOW);
  origin.services.resources.replaceBindings(role.roleId, [
    { capability: "chat_model", resourceId: sourceModel.resourceId, modelName: "source-model", enabled: true },
    { capability: "mcp", resourceId: mcp.resourceId, enabled: true },
  ]);
  origin.conversation.submitMessage(role.roleId, role.defaultWindowId, {
    content: "这是待处理但不应重放的历史输入。", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  const originPaths = rolePaths(source.dataRoot, role.roleId);
  const roleStorage = RoleStorage.openExisting(originPaths);
  const taskId = randomUUID();
  const executionId = randomUUID();
  const toolCallId = randomUUID();
  const assetId = randomUUID();
  try {
    const { db } = roleStorage.business;
    db.prepare("UPDATE roles SET first_activation_pending = 0 WHERE role_id = ?").run(role.roleId);
    db.prepare("INSERT INTO tasks (task_id,role_id,goal,status,created_at,updated_at) VALUES (?,?,'旧办事任务','active',?,?)")
      .run(taskId, role.roleId, NOW, NOW);
    db.prepare(`INSERT INTO executions (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at)
      VALUES (?,?,?,'user_message','running',?,?)`).run(executionId, role.roleId, role.defaultWindowId, NOW, NOW);
    roleStorage.checkpoint.saveCheckpoint(1, "done", {
      executionId, roleId: role.roleId, windowId: role.defaultWindowId, taskId,
      round: 1, messages: [], text: "源安装的未提交结果", lastRoundEchoOnly: false,
      pendingCalls: [], statePatch: {}, rounds: [], taskAction: null, modelCallId: null,
      wireMapping: {}, stopKind: null, successfulToolCalls: 0, progressNotes: 0,
    }, NOW);
    db.prepare("INSERT INTO execution_tasks VALUES (?,?,'initiates',?)").run(executionId, taskId, NOW);
    db.prepare(`INSERT INTO tool_calls (tool_call_id,task_id,execution_id,step_key,tool_name,args_json,status,created_at)
      VALUES (?,?,?,'prepare','app_resource_update',?,'running',?)`).run(toolCallId, taskId, executionId,
      JSON.stringify({ data: JSON.stringify({ apiKey: HISTORICAL_KEY, env: { LOCAL_SERVICE_TOKEN: ENV_KEY },
        config: { baseUrl: "https://source-model.invalid/v1" } }) }), NOW);
    db.prepare("INSERT INTO task_resource_continuations VALUES (?,?,?,NULL)").run(taskId, sourceModel.resourceId, NOW);
    db.prepare(`INSERT INTO model_calls
      (model_call_id,role_id,execution_id,task_id,resource_id,model_name,protocol,purpose,status,started_at,usage_json,raw_response_json,call_kind)
      VALUES (?,?,?,?,?,'source-model','openai-chat','user_task','succeeded',?,?,?,'primary_decision')`)
      .run(randomUUID(), role.roleId, executionId, taskId, sourceModel.resourceId, NOW,
        JSON.stringify({ inputTokens: 13, outputTokens: 8, totalTokens: 21 }),
        JSON.stringify({ text: `旧回执 ${HISTORICAL_KEY} ${SOURCE_KEY}` }));
    db.prepare(`INSERT INTO task_notes VALUES (?,?,?,?,?)`).run(randomUUID(), taskId, role.roleId, `旧笔记 ${HISTORICAL_KEY}`, NOW);
    const outfit = randomUUID();
    db.prepare("INSERT INTO outfits (outfit_id,role_id,name,created_at,updated_at,deleted_at) VALUES (?,?,'旧衣柜',?,?,?)")
      .run(outfit, role.roleId, NOW, NOW, NOW);
    db.prepare(`INSERT INTO outfit_assets (asset_id,outfit_id,role_id,usage,file_name,display_name,media_type,relative_path,created_at,deleted_at)
      VALUES (?,?,?,'home','旧图.png','旧图','image/png',?,?,?)`).run(assetId, outfit, role.roleId, `appearance/${assetId}.png`, NOW, NOW);
    fs.writeFileSync(path.join(originPaths.appearanceDir, `${assetId}.png`), "历史素材");
    fs.writeFileSync(path.join(originPaths.workspaceDir, "读书记.md"), "用户的原始 Markdown\n");
    fs.mkdirSync(path.join(originPaths.workspaceDir, "空目录"));
  } finally {
    roleStorage.close();
  }
  await origin.close();
  await destination.close();

  const snapshot = captureRoleTransfer(source, role.roleId);
  const exported = path.join(source.appRoot, "role.json");
  writeRoleTransferPackage(exported, snapshot);
  const pkg = readRoleTransferPackage(exported);
  assert.equal(pkg.digest, snapshot.digest);
  const serialized = JSON.stringify(pkg);
  for (const value of [SOURCE_KEY, TARGET_KEY, HISTORICAL_KEY, ENV_KEY, "https://source-model.invalid/v1"]) {
    assert.equal(serialized.includes(value), false);
  }
  assert.match(serialized, /credential removed/);
  const chatBinding = pkg.bindings.find((binding) => binding.capability === "chat_model")!;
  assert.throws(() => resolveRoleTransferBindings(target, pkg, { [chatBinding.key]: mcp.resourceId }), /TARGET_KIND_MISMATCH/);
  const resolution = resolveRoleTransferBindings(target, pkg, { [chatBinding.key]: model.resourceId });
  assert.deepEqual(resolution.unresolved.map((binding) => binding.capability), ["mcp"]);
  const targetPaths = rolePaths(target.dataRoot, role.roleId);
  stageRoleTransfer(targetPaths, pkg, resolution);
  assert.equal(captureRoleTransfer(target, role.roleId).timelineFingerprint, snapshot.timelineFingerprint);
  assert.equal(fs.readFileSync(path.join(targetPaths.workspaceDir, "读书记.md"), "utf8"), "用户的原始 Markdown\n");
  assert.ok(fs.statSync(path.join(targetPaths.workspaceDir, "空目录")).isDirectory());
  assert.equal(fs.readFileSync(path.join(targetPaths.appearanceDir, `${assetId}.png`), "utf8"), "历史素材");
  const imported = RoleStorage.openExisting(targetPaths);
  try {
    const task = imported.business.getTask(role.roleId, taskId);
    assert.equal(task.status, "paused");
    assert.equal(task.usage.totalTokens, 21);
    assert.equal(imported.business.getToolCall(role.roleId, toolCallId).status, "unknown");
    assert.equal(imported.business.listResourceContinuations(role.roleId, taskId).length, 0);
    assert.deepEqual(imported.business.listRoleBindings(role.roleId).map((binding) => binding.enabled), [true, false]);
    assert.deepEqual(imported.checkpoint.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all(),
      ["execution_checkpoints"]);
    assert.equal(imported.checkpoint.db.prepare("SELECT COUNT(*) FROM execution_checkpoints").pluck().get(), 0);
  } finally {
    imported.close();
  }
  const registry = new AppStore(target.appDatabasePath);
  try {
    registry.createRoleIndex({ roleId: role.roleId, relativeDir: `roles/${role.roleId}`,
      initPayload: { displayName: roleInput.displayName, definition: { ...roleInput.definition, payload: {} }, state: {} } });
    registry.db.prepare("UPDATE roles SET init_status = 'ready', init_payload_json = NULL WHERE role_id = ?").run(role.roleId);
    new RoleActivityStore(registry.db).markCreatedStopped(role.roleId, NOW);
  } finally {
    registry.close();
  }
  targetRuntime = createBackendApp(target, options);
  targetRuntime.services.activity.resume(role.roleId);
  assert.equal(requests.length, 0);
  const submitted = targetRuntime.conversation.submitMessage(role.roleId, role.defaultWindowId, {
    content: "目标端新消息", submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  const cutoff = Date.now() + 7000;
  while (requests.length === 0) {
    if (Date.now() >= cutoff) {
      const storage = RoleStorage.openExisting(targetPaths);
      try {
        const events = storage.business.db.prepare("SELECT event_type, payload_json FROM execution_stream_events").all();
        assert.fail(`等待真实目标请求超时 ${JSON.stringify({ waitReason: submitted.waitReason, events })}`);
      } finally { storage.close(); }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(requests[0]!.authorization, `Bearer ${TARGET_KEY}`);
  assert.match(requests[0]!.body, /target-model/);
  assert.match(requests[0]!.body, /目标端新消息/);
  assert.doesNotMatch(requests[0]!.body, /source-model|source-model-key/);
});

test("拥有有效摘要的外来指令、Windows 别名与其他角色数据同样被拒绝", async (t) => {
  const config = installation();
  const app = createBackendApp(config, options);
  t.after(async () => { await app.close(); removeInstallation(config); });
  const role = app.services.roles.createRole(roleInput);
  await app.close();
  const pkg = captureRoleTransfer(config, role.roleId);
  const file = path.join(config.appRoot, "tampered.json");
  const writeCandidate = (candidate: typeof pkg) => {
    candidate.timelineFingerprint = roleTransferTimelineFingerprint(candidate);
    const { digest: _, ...body } = candidate;
    fs.writeFileSync(file, canonicalJson({ ...body, digest: sha256(canonicalJson(body)) }));
  };
  const foreign = structuredClone(pkg);
  foreign.tables.windows[0]!.role_id = randomUUID();
  writeCandidate(foreign);
  assert.throws(() => readRoleTransferPackage(file), /ROLE_OWNERSHIP_MISMATCH/);
  const alias = structuredClone(pkg);
  alias.files.push({ kind: "directory", path: "workspace/Memo" }, { kind: "directory", path: "workspace/memo" });
  writeCandidate(alias);
  assert.throws(() => readRoleTransferPackage(file), /DUPLICATE_FILE/);
  const escape = structuredClone(pkg);
  escape.files.push({ kind: "directory", path: "workspace/../escape" });
  writeCandidate(escape);
  assert.throws(() => readRoleTransferPackage(file), /UNSAFE_PATH/);
  const externalSchema = structuredClone(pkg);
  Object.assign(externalSchema.tables, { task_resource_continuations: [] });
  writeCandidate(externalSchema);
  assert.throws(() => readRoleTransferPackage(file), /TABLE_INVALID/);
  const paths = rolePaths(config.dataRoot, role.roleId);
  try {
    fs.symlinkSync(config.appRoot, path.join(paths.workspaceDir, "outside"), "junction");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.diagnostic("当前 Windows 沙箱拒绝建立目录链接，已执行包中路径越界和别名拒绝检查。");
    return;
  }
  assert.throws(() => captureRoleTransfer(config, role.roleId), /UNSAFE_PATH/);
});

test("迁移筛除 MCP 环境与密钥副本，保留普通文字及其引用的网址", async (t) => {
  const config = installation();
  const app = createBackendApp(config, options);
  t.after(async () => { await app.close(); removeInstallation(config); });
  const evidenceUrl = "https://example.test/documentation";
  const ordinaryFact = `development 与 false 的文档是 ${evidenceUrl}`;
  const historicalEnvKey = "historic-mcp-156251";
  const enabledEnv = { DEBUG: "false", NODE_ENV: "development", CUSTOM_ACCESS_TOKEN: ENV_KEY };
  const role = app.services.roles.createRole(roleInput);
  app.services.resources.create({ kind: "model", name: "记录使用的网页地址",
    config: { protocol: "openai-chat", baseUrl: evidenceUrl } });
  app.services.resources.create({ kind: "mcp", name: "来源 MCP", config: { command: "node", args: [], env: enabledEnv } });
  app.conversation.submitMessage(role.roleId, role.defaultWindowId, {
    content: ordinaryFact, submissionId: randomUUID(), sourcePlatform: "nowadays",
  });
  const paths = rolePaths(config.dataRoot, role.roleId);
  fs.writeFileSync(path.join(paths.workspaceDir, "development.md"), ordinaryFact);
  const storage = RoleStorage.openExisting(paths);
  try {
    const { db } = storage.business;
    const taskId = randomUUID();
    const executionId = randomUUID();
    db.prepare("INSERT INTO tasks (task_id,role_id,goal,status,created_at,updated_at) VALUES (?,?,?,'completed',?,?)")
      .run(taskId, role.roleId, ordinaryFact, NOW, NOW);
    db.prepare(`INSERT INTO executions (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at)
      VALUES (?,?,?,'user_message','completed',?,?)`).run(executionId, role.roleId, role.defaultWindowId, NOW, NOW);
    db.prepare(`INSERT INTO tool_calls (tool_call_id,task_id,execution_id,step_key,tool_name,args_json,status,created_at)
      VALUES (?,?,?,'save','app_resource_update',?,'success',?)`).run(randomUUID(), taskId, executionId,
      JSON.stringify({ config: { baseUrl: evidenceUrl, env: { NODE_ENV: "development", HISTORIC_API_KEY: historicalEnvKey } } }), NOW);
    db.prepare(`INSERT INTO task_notes VALUES (?,?,?,?,?)`).run(randomUUID(), taskId, role.roleId, ordinaryFact, NOW);
    db.prepare(`INSERT INTO task_notes VALUES (?,?,?,?,?)`).run(randomUUID(), taskId, role.roleId, `凭据副本 ${ENV_KEY} ${historicalEnvKey}`, NOW);
  } finally { storage.close(); }
  await app.close();
  const pkg = captureRoleTransfer(config, role.roleId);
  assert.equal(pkg.tables.messages[0]?.content, ordinaryFact);
  assert.equal(pkg.tables.tasks[0]?.goal, ordinaryFact);
  assert.ok(pkg.tables.task_notes.some((row) => row.note === ordinaryFact));
  assert.ok(pkg.tables.task_notes.some((row) => row.note === "凭据副本 [credential removed] [credential removed]"));
  assert.doesNotMatch(String(pkg.tables.tool_calls[0]?.args_json), /development|documentation|HISTORIC_API_KEY/);
  const note = pkg.files.find((entry) => entry.path === "workspace/development.md");
  assert.ok(note?.kind === "file");
  assert.equal(Buffer.from(note.data, "base64").toString(), ordinaryFact);
  assert.doesNotMatch(JSON.stringify(pkg), new RegExp(`${ENV_KEY}|${historicalEnvKey}`));
});

test("角色选择的生图模型随未映射及没有全局模型名的服务往返", async (t) => {
  const source = installation();
  const unmapped = installation();
  const target = installation();
  const origin = createBackendApp(source, options);
  const destination = createBackendApp(target, options);
  t.after(async () => {
    await origin.close(); await destination.close();
    removeInstallation(source); removeInstallation(unmapped); removeInstallation(target);
  });
  const role = origin.services.roles.createRole(roleInput);
  const inputService = origin.services.imageServices.create({ name: "来源生图服务",
    config: { protocol: "comfyui", baseUrl: "https://source-image.invalid", modelName: "unused-source-default.safetensors" } });
  const targetService = destination.services.imageServices.create({ name: "目标生图服务",
    config: { protocol: "comfyui", baseUrl: "https://target-image.invalid" } });
  const roleModel = "checkpoints/role-choice.safetensors";
  origin.services.sceneImageSettings.save(role.roleId, sceneImageSettingsSchema.parse({
    serviceId: inputService.serviceId, modelType: "text2img", modelPath: roleModel, basePrompt: "a library",
  }));
  await origin.close(); await destination.close();
  const sourcePackage = captureRoleTransfer(source, role.roleId);
  const imageBinding = sourcePackage.bindings.find((item) => item.capability === "image")!;
  assert.equal(imageBinding.modelName, roleModel);
  assert.doesNotMatch(JSON.stringify(sourcePackage), /source-image\.invalid|unused-source-default/);

  const unmappedPaths = rolePaths(unmapped.dataRoot, role.roleId);
  stageRoleTransfer(unmappedPaths, sourcePackage, resolveRoleTransferBindings(unmapped, sourcePackage));
  const roundTrip = captureRoleTransfer(unmapped, role.roleId);
  assert.equal(roundTrip.bindings.find((item) => item.capability === "image")?.modelName, roleModel);
  const targetPaths = rolePaths(target.dataRoot, role.roleId);
  stageRoleTransfer(targetPaths, roundTrip,
    resolveRoleTransferBindings(target, roundTrip, { [imageBinding.key]: targetService.serviceId }));
  const imported = RoleStorage.openExisting(targetPaths);
  try {
    const settings = new SceneImageSettingsStore(imported.business.db, role.roleId).get();
    assert.equal(settings?.serviceId, targetService.serviceId);
    assert.equal(settings?.modelPath, roleModel);
  } finally { imported.close(); }
  const targetPackage = captureRoleTransfer(target, role.roleId);
  assert.equal(targetPackage.bindings.find((item) => item.capability === "image")?.modelName, roleModel);
  assert.equal(targetPackage.timelineFingerprint, sourcePackage.timelineFingerprint);
});

test("迁移包读取：超过字节上限时在解析前拒绝", async (t) => {
  const dir = readFixtureDir(t);
  const file = path.join(dir, "huge.json");
  fs.writeFileSync(file, Buffer.alloc(1024, 0x7b));
  assert.throws(() => readRoleTransferPackage(file, { maxBytes: 16 }), /ROLE_TRANSFER_PACKAGE_TOO_LARGE/);
  await assert.rejects(readRoleTransferPackageAsync(file, { maxBytes: 16 }), /ROLE_TRANSFER_PACKAGE_TOO_LARGE/);
  // 未设置上限时按默认 256 MiB 放行体积检查，随后因内容不是合法 JSON 失败。
  assert.throws(() => readRoleTransferPackage(file), /ROLE_TRANSFER_PACKAGE_INVALID/);
});

test("迁移包读取：缺失文件立即失败，不再有 200ms 阻塞重试", async (t) => {
  const dir = readFixtureDir(t);
  const missing = path.join(dir, "missing.json");
  const started = Date.now();
  assert.throws(() => readRoleTransferPackage(missing), /ROLE_TRANSFER_UNSAFE_PATH/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 50, `缺失文件应在 50ms 内返回，实际 ${elapsed}ms`);
  await assert.rejects(readRoleTransferPackageAsync(missing), /ROLE_TRANSFER_UNSAFE_PATH/);
});

test("迁移包读取：目录与符号链接按不安全路径拒绝", async (t) => {
  const dir = readFixtureDir(t);
  const directory = path.join(dir, "packet-dir.json");
  fs.mkdirSync(directory);
  const directoryStarted = Date.now();
  assert.throws(() => readRoleTransferPackage(directory), /ROLE_TRANSFER_UNSAFE_PATH/);
  assert.ok(Date.now() - directoryStarted < 50, "目录应立即被拒绝");
  await assert.rejects(readRoleTransferPackageAsync(directory), /ROLE_TRANSFER_UNSAFE_PATH/);

  const target = path.join(dir, "target.json");
  fs.writeFileSync(target, "{}");
  const link = path.join(dir, "link.json");
  try {
    fs.symlinkSync(target, link, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.diagnostic("当前 Windows 沙箱拒绝创建文件符号链接，已执行目录拒绝检查。");
    return;
  }
  const linkStarted = Date.now();
  assert.throws(() => readRoleTransferPackage(link), /ROLE_TRANSFER_UNSAFE_PATH/);
  assert.ok(Date.now() - linkStarted < 50, "符号链接应立即被拒绝");
  await assert.rejects(readRoleTransferPackageAsync(link), /ROLE_TRANSFER_UNSAFE_PATH/);
});

test("导出与读取共用最终 UTF-8 字节预算：恰好达限成功，超出一字节拒绝", async (t) => {
  const config = installation();
  const app = createBackendApp(config, options);
  t.after(async () => { await app.close(); removeInstallation(config); });
  const role = app.services.roles.createRole({
    displayName: "预算角色", definition: { text: "多字节定义：雨天读书与远方来信。" },
  });
  const workspace = rolePaths(config.dataRoot, role.roleId).workspaceDir;
  // 非 ASCII 笔记与二进制素材同时覆盖 Base64、非 ASCII 文字和 JSON 结构。
  fs.writeFileSync(path.join(workspace, "中文笔记.md"), "多字节文字与 Base64 预算\n".repeat(12));
  fs.writeFileSync(path.join(workspace, "素材.bin"), Buffer.from(Array.from({ length: 517 }, (_, index) => index & 0xff)));
  const pkg = captureRoleTransfer(config, role.roleId);
  assert.ok(pkg.files.some((entry) => entry.kind === "file" && entry.data.length > 0));
  const dir = readFixtureDir(t);
  const baseline = path.join(dir, "baseline.json");
  writeRoleTransferPackage(baseline, pkg);
  const exact = fs.statSync(baseline).size;
  const serialized = canonicalJson(pkg);
  assert.equal(Buffer.byteLength(serialized, "utf8"), exact);
  assert.ok(Buffer.byteLength(serialized, "utf8") > serialized.length, "样例应包含非 ASCII 多字节字符");

  // 写入端恰好达限成功，且同版本读取预检按同一预算放行。
  const exactFile = path.join(dir, "exact.json");
  writeRoleTransferPackage(exactFile, pkg, { maxBytes: exact });
  assert.equal(fs.statSync(exactFile).size, exact);
  assert.equal(readRoleTransferPackage(exactFile, { maxBytes: exact }).digest, pkg.digest);
  assert.throws(() => readRoleTransferPackage(exactFile, { maxBytes: exact - 1 }), /ROLE_TRANSFER_PACKAGE_TOO_LARGE/);

  // 超出一字节：可识别错误，且不创建临时文件、不改动已有目标。
  const target = path.join(dir, "target.json");
  fs.writeFileSync(target, "已有目标文件");
  const before = fs.readdirSync(dir).sort();
  assert.throws(() => writeRoleTransferPackage(target, pkg, { maxBytes: exact - 1 }), /ROLE_TRANSFER_PACKAGE_TOO_LARGE/);
  assert.equal(fs.readFileSync(target, "utf8"), "已有目标文件");
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});

test("DL-210 场景账本与消息快照随包往返，缺表旧包仍可导入", async (t) => {
  const source = installation();
  const target = installation();
  const legacyTarget = installation();
  const app = createBackendApp(source, options);
  t.after(async () => {
    await app.close();
    removeInstallation(source); removeInstallation(target); removeInstallation(legacyTarget);
  });
  const role = app.services.roles.createRole(roleInput);
  await app.close();

  const messageId = randomUUID();
  const stateJson = canonicalJson({
    timeAndScene: { clockMode: "story", location: "书房", subLocation: "靠窗书桌" },
    present: [{ name: "沈砚", kind: "role", position: "窗边", action: "翻书" }],
    goals: [{ title: "找出密室钥匙", status: "active" }],
  });
  const flagsJson = canonicalJson({ locationChanged: true, summary: "进入书房" });
  const storage = RoleStorage.openExisting(rolePaths(source.dataRoot, role.roleId));
  try {
    const { db } = storage.business;
    db.prepare("UPDATE windows SET scene_ledger_enabled = 1, dialogue_mode = 'story' WHERE window_id = ?")
      .run(role.defaultWindowId);
    db.prepare(`INSERT INTO messages
      (message_id,window_id,sender,content,source_platform,status,sequence,created_at,updated_at)
      VALUES (?,?,'assistant','场景已更新。','nowadays','completed',1,?,?)`)
      .run(messageId, role.defaultWindowId, NOW, NOW);
    db.prepare(`INSERT INTO window_scene_states
      (window_id,role_id,version,state_json,last_message_id,updated_at)
      VALUES (?,?,1,?,?,?)`)
      .run(role.defaultWindowId, role.roleId, stateJson, messageId, NOW);
    db.prepare(`INSERT INTO message_scene_snapshots
      (message_id,role_id,window_id,sequence,snapshot_json,change_flags_json,created_at)
      VALUES (?,?,?,1,?,?,?)`)
      .run(messageId, role.roleId, role.defaultWindowId, stateJson, flagsJson, NOW);
  } finally {
    storage.close();
  }

  const pkg = captureRoleTransfer(source, role.roleId);
  assert.equal(pkg.tables.window_scene_states.length, 1);
  assert.equal(pkg.tables.window_scene_states[0]?.window_id, role.defaultWindowId);
  assert.equal(pkg.tables.message_scene_snapshots.length, 1);
  assert.equal(pkg.tables.message_scene_snapshots[0]?.message_id, messageId);
  assert.equal(pkg.tables.windows.find((row) => row.window_id === role.defaultWindowId)?.scene_ledger_enabled, 1);
  assert.equal(pkg.timelineFingerprint, roleTransferTimelineFingerprint(pkg));

  // 完整包导入目标后快照身份与状态原样保留。
  const targetPaths = rolePaths(target.dataRoot, role.roleId);
  stageRoleTransfer(targetPaths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(targetPaths);
  try {
    const state = restored.business.db
      .prepare("SELECT version, last_message_id FROM window_scene_states WHERE window_id = ?")
      .get(role.defaultWindowId) as { version: number; last_message_id: string | null };
    assert.deepEqual(state, { version: 1, last_message_id: messageId });
    assert.equal(restored.business.db
      .prepare("SELECT message_id FROM message_scene_snapshots")
      .pluck().get(), messageId);
  } finally {
    restored.close();
  }
  assert.equal(captureRoleTransfer(target, role.roleId).timelineFingerprint, pkg.timelineFingerprint);

  // 过渡版/旧包整体缺少两张新表：按原投影保持摘要与时间线指纹，并可正常导入。
  const legacy = structuredClone(pkg);
  Reflect.deleteProperty(legacy.tables, "window_scene_states");
  Reflect.deleteProperty(legacy.tables, "message_scene_snapshots");
  legacy.timelineFingerprint = roleTransferTimelineFingerprint(legacy);
  const { digest: _legacyDigest, ...legacyBody } = legacy;
  const legacyPath = path.join(source.appRoot, "legacy-no-scene.json");
  fs.writeFileSync(legacyPath, canonicalJson({ ...legacyBody, digest: sha256(canonicalJson(legacyBody)) }));
  const legacyRead = readRoleTransferPackage(legacyPath);
  assert.equal(legacyRead.timelineFingerprint, legacy.timelineFingerprint);
  assert.equal(Object.hasOwn(legacyRead.tables, "window_scene_states"), false);
  assert.equal(Object.hasOwn(legacyRead.tables, "message_scene_snapshots"), false);

  const legacyPaths = rolePaths(legacyTarget.dataRoot, role.roleId);
  stageRoleTransfer(legacyPaths, legacyRead, resolveRoleTransferBindings(legacyTarget, legacyRead, {}));
  assert.equal(
    captureRoleTransfer(legacyTarget, role.roleId).timelineFingerprint,
    legacyRead.timelineFingerprint,
  );
});

test("导出采集按 stat 的 Base64 预估体积提前拒绝明显超限", async (t) => {
  const config = installation();
  const app = createBackendApp(config, options);
  t.after(async () => { await app.close(); removeInstallation(config); });
  const role = app.services.roles.createRole({ displayName: "采集预算", definition: { text: "大文件提前终止。" } });
  const workspace = rolePaths(config.dataRoot, role.roleId).workspaceDir;
  fs.writeFileSync(path.join(workspace, "large.md"), Buffer.alloc(4096, 0x61));
  assert.throws(
    () => captureRoleTransfer(config, role.roleId, [], { maxBytes: 512 }),
    /ROLE_TRANSFER_PACKAGE_TOO_LARGE/,
  );
  // 未设置小上限时仍可正常采集，说明提前终止只针对明显超限输入。
  assert.ok(captureRoleTransfer(config, role.roleId).files.length > 0);
});

test("对话附件随角色包导出、导入还原并校验摘要与旧包兼容", async (t) => {
  const source = installation();
  const target = installation();
  const legacyTarget = installation();
  const app = createBackendApp(source, options);
  t.after(async () => {
    await app.close();
    removeInstallation(source);
    removeInstallation(target);
    removeInstallation(legacyTarget);
  });
  const role = app.services.roles.createRole(roleInput);
  const content = Buffer.from("# 行程\n第二天上午去美术馆\n");
  const extraContent = Buffer.from("# 备忘\n临行前删除的消息附件\n");
  const uploadedKeep = await app.services.attachments.upload(role.roleId, [{ fileName: "行程.md", data: content }]);
  const uploadedDelete = await app.services.attachments.upload(role.roleId, [{ fileName: "临时.md", data: extraContent }]);
  assert.equal(uploadedKeep.length, 1);
  assert.equal(uploadedDelete.length, 1);

  const submittedKeep = app.services.conversation.submitMessage(role.roleId, role.defaultWindowId, {
    content: "看这份行程",
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
    attachmentIds: [uploadedKeep[0]!.attachmentId],
  });
  const submittedRef = app.services.conversation.submitMessage(role.roleId, role.defaultWindowId, {
    content: "参考这页修改",
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
    references: [{
      targetKind: "attachment",
      messageId: submittedKeep.message.messageId,
      attachmentId: uploadedKeep[0]!.attachmentId,
      locator: { type: "page", page: 2 },
      excerpt: "第二天上午去美术馆",
    }],
  });
  const submittedDelete = app.services.conversation.submitMessage(role.roleId, role.defaultWindowId, {
    content: "临时补充",
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
    attachmentIds: [uploadedDelete[0]!.attachmentId],
  });
  const markDeleted = RoleStorage.openExisting(rolePaths(source.dataRoot, role.roleId));
  try {
    markDeleted.business.db
      .prepare("UPDATE messages SET deleted_at = ? WHERE message_id = ?")
      .run(NOW, submittedDelete.message.messageId);
  } finally {
    markDeleted.close();
  }
  assert.equal(submittedKeep.message.attachments?.[0]?.fileName, "行程.md");
  assert.equal(submittedRef.message.references?.[0]?.locator?.type, "page");

  const pkg = captureRoleTransfer(source, role.roleId);
  const table = pkg.tables.message_attachments;
  assert.ok(table !== undefined && table.length >= 1);
  assert.equal(pkg.tables.message_references?.length, 1);
  const keepRow = table.find((row) => row.message_id === submittedKeep.message.messageId);
  assert.equal(keepRow?.status, "committed");
  const relative = String(keepRow?.relative_path);
  const file = pkg.files.find((entry) => entry.path === relative);
  assert.ok(file !== undefined && file.kind === "file");
  assert.equal(file.sha256, sha256(content));
  assert.equal(file.byteSize, content.length);

  // 完整往返导入：目标库与 attachments 目录完整还原且时间线指纹不变。
  const targetPaths = rolePaths(target.dataRoot, role.roleId);
  stageRoleTransfer(targetPaths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  assert.deepEqual(fs.readFileSync(path.join(targetPaths.attachmentsDir, relative.replace(/^attachments\//u, ""))), content);
  const restored = RoleStorage.openExisting(targetPaths);
  try {
    const row = restored.business.db
      .prepare("SELECT status, file_name FROM message_attachments WHERE attachment_id = ?")
      .get(submittedKeep.message.attachments![0]!.attachmentId) as { status: string; file_name: string } | undefined;
    assert.deepEqual(row, { status: "committed", file_name: "行程.md" });
    assert.equal(restored.business.db.prepare("SELECT COUNT(*) FROM message_references").pluck().get(), 1);
  } finally {
    restored.close();
  }
  assert.equal(captureRoleTransfer(target, role.roleId).timelineFingerprint, pkg.timelineFingerprint);

  // 篡改附件字节内容后导入必须因文件摘要失配失败。
  const tampered = structuredClone(pkg);
  const tamperedFile = tampered.files.find((entry) => entry.path === relative);
  assert.ok(tamperedFile !== undefined && tamperedFile.kind === "file");
  tamperedFile.data = Buffer.from(Buffer.alloc(content.length, 0x58)).toString("base64");
  const { digest: _tamperedDigest, ...tamperedBody } = tampered;
  const tamperedSigned = { ...tamperedBody, digest: sha256(canonicalJson(tamperedBody)) };
  const tamperTarget = installation();
  t.after(() => removeInstallation(tamperTarget));
  assert.throws(
    () => stageRoleTransfer(rolePaths(tamperTarget.dataRoot, role.roleId), tamperedSigned, resolveRoleTransferBindings(tamperTarget, tamperedSigned, {})),
    /ROLE_TRANSFER_FILE_DIGEST_MISMATCH/,
  );

  // 缺少 message_attachments 与 message_references 表的旧迁移包仍可正常导入。
  const legacy = structuredClone(pkg);
  Reflect.deleteProperty(legacy.tables, "message_attachments");
  Reflect.deleteProperty(legacy.tables, "message_references");
  legacy.files = legacy.files.filter((entry) => !entry.path.startsWith("attachments/"));
  legacy.timelineFingerprint = roleTransferTimelineFingerprint(legacy);
  const { digest: _legacyDigest, ...legacyBody } = legacy;
  const legacyPath = path.join(source.appRoot, "legacy-no-attachments.json");
  fs.writeFileSync(legacyPath, canonicalJson({ ...legacyBody, digest: sha256(canonicalJson(legacyBody)) }));
  const legacyRead = readRoleTransferPackage(legacyPath);
  const legacyPaths = rolePaths(legacyTarget.dataRoot, role.roleId);
  stageRoleTransfer(legacyPaths, legacyRead, resolveRoleTransferBindings(legacyTarget, legacyRead, {}));
  assert.equal(captureRoleTransfer(legacyTarget, role.roleId).timelineFingerprint, legacyRead.timelineFingerprint);
});

test("V62 角色包在导出前恢复日记，已完成回执、未决日志与私有临时文件均留在源机", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const { roleId } = app.services.roles.createRole(roleInput);
  const diary = app.services.memory.createDiary(roleId, { operationId: "receipt-local", content: "原稿" });
  const edited = app.services.memory.createDiary(roleId, { operationId: "edited-local", content: "手改前" });
  const paths = rolePaths(source.dataRoot, roleId);
  const content = "原稿\n\n补写秋日车站";
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    new DiaryWriteJournalStore(db, roleId).prepare({
      operationId: "retry-local", diaryId: diary.diaryId, operationKind: "append", relativePath: diary.relativePath,
      previousHash: sha256(diary.content), targetHash: sha256(content), targetContent: content, eventIds: [],
      metadata: { occurredAt: diary.occurredAt, experienceDate: diary.experienceDate }, createdAt: NOW,
    });
  });
  await app.close();
  const file = path.join(paths.workspaceDir, diary.relativePath);
  fs.writeFileSync(path.join(paths.workspaceDir, edited.relativePath), "手改后");
  fs.writeFileSync(path.join(path.dirname(file), `.nowadays-diary-${sha256("stray")}.tmp`), "临时文件残留");
  assert.throws(() => captureRoleTransfer(source, roleId, [], { readOnly: true }), /ROLE_TRANSFER_DIARY_RECOVERY_REQUIRED/);
  assert.equal(fs.readFileSync(file, "utf8"), "原稿");
  const pkg = captureRoleTransfer(source, roleId);
  assert.equal(Object.hasOwn(pkg.tables, "diary_write_journal"), false);
  assert.doesNotMatch(JSON.stringify(pkg), /receipt-local|retry-local|edited-local|\.nowadays-diary-/);
  assert.equal(pkg.tables.diaries.find(row => row.diary_id === diary.diaryId)?.content, content);
  assert.equal(pkg.tables.diaries.find(row => row.diary_id === edited.diaryId)?.content_hash, sha256("手改后"));
  assert.equal(fs.readFileSync(file, "utf8"), content);
  const original = RoleStorage.openExisting(paths);
  try {
    assert.deepEqual(original.business.db.prepare("SELECT state,target_content FROM diary_write_journal").all(),
      Array(3).fill({ state: "completed", target_content: "" }));
  } finally { original.close(); }
  const destination = rolePaths(target.dataRoot, roleId);
  stageRoleTransfer(destination, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(destination);
  try {
    assert.equal(restored.business.db.prepare("SELECT count(*) FROM diary_write_journal").pluck().get(), 0);
    assert.equal(restored.business.db.prepare("SELECT content FROM diaries WHERE diary_id=?").pluck().get(diary.diaryId), content);
    assert.equal(fs.readFileSync(path.join(destination.workspaceDir, diary.relativePath), "utf8"), content);
    assert.equal(restored.business.db.prepare("SELECT count(*) FROM memory_search_fts WHERE memory_search_fts MATCH '秋日车站'").pluck().get(), 1);
  } finally { restored.close(); }
  assert.equal(captureRoleTransfer(target, roleId).timelineFingerprint, pkg.timelineFingerprint);
});

test("V63 兼容 v1 白名单，重建合法原件，撤回与本机重算队列不随包复活", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const {roleId,defaultWindowId:windowId} = app.services.roles.createRole(roleInput);
  app.roleAccess.withStore(roleId, ({business}) => {
    for (const text of ["保留", "撤回"]) {
      const {message} = business.submitMessage(roleId, windowId, {content:text, submissionId:randomUUID(), sourcePlatform:"nowadays"});
      registerMessageEvidence(business.db,{roleId,executionId:null,messageIds:[message.messageId]});
      if (text === "撤回") business.db.prepare("UPDATE messages SET deleted_at=? WHERE message_id=?").run(NOW,message.messageId);
    }
    assert.equal(business.db.prepare("SELECT count(*) FROM memory_derivation_invalidations WHERE state='pending'").pluck().get(),1);
  });
  await app.close();
  const pkg = captureRoleTransfer(source,roleId);
  for (const table of ["experience_references", "experience_participants", "experience_derivations", "memory_fact_versions", "memory_fact_sources", "memory_derivation_invalidations"])
    assert.equal(Object.hasOwn(pkg.tables,table),false);
  const paths = rolePaths(target.dataRoot,roleId);
  stageRoleTransfer(paths,pkg,resolveRoleTransferBindings(target,pkg,{}));
  const restored = RoleStorage.openExisting(paths);
  try {
    const db = restored.business.db;
    assert.deepEqual(db.prepare("SELECT status FROM experience_references ORDER BY status").pluck().all(),["completed","revoked"]);
    assert.equal(db.prepare("SELECT count(*) FROM memory_derivation_invalidations").pluck().get(),0);
    assert.deepEqual(db.pragma("foreign_key_check"),[]);
  } finally { restored.close(); }
});

test("V68/V69/V79 本机状态不进入 v1 时间线或角色包，目标机不重放委托和内部队列",async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source,options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const {roleId,defaultWindowId:windowId} = app.services.roles.createRole(roleInput);
  const before = captureRoleTransfer(source,roleId);
  app.roleAccess.withStore(roleId,({business:{db}}) => {
    db.prepare(`INSERT INTO worldbook_activation_states VALUES (?, 'direct',1,'only-local',1,1,3,NULL,NULL,1,?)`).run(roleId,NOW);
    db.prepare(`INSERT INTO story_progress_projections VALUES (?,?,1,0,'["only-local"]','[]','[]','[]',NULL,?)`).run(windowId,roleId,NOW);
    db.prepare("INSERT INTO reflection_inputs VALUES (?,1,'only-local',?,1,'[]',NULL,NULL)").run(roleId,NOW);
    db.prepare("INSERT INTO autonomy_schedule_commands VALUES ('only-local',?,'create','x','step','local',NULL,'{}','awaiting_commit','{}',?)").run(roleId,NOW);
    db.prepare("INSERT INTO reminder_deliveries(schedule_id,schedule_revision,role_id,status,due_at,attempt_count,next_retry_at,updated_at) VALUES ('only-local',1,?,'pending',?,1,?,?)").run(roleId,NOW,NOW,NOW);
    db.prepare(`INSERT INTO reflection_opportunities (opportunity_id,role_id,kind,local_date,eligible_at,expires_at,source_revision,idempotency_key,status,created_at,updated_at) VALUES ('only-local',?,'idle','2026-12-17',?,NULL,1,'idle','pending',?,?)`)
      .run(roleId,NOW,NOW,NOW);
    db.prepare(`INSERT INTO proactive_share_candidates (candidate_id,role_id,execution_id,source_evidence_ids_json,thread_id,preferred_channel,content,topic_key,created_at,expires_at,conversation_revision,status,delivered_message_id,resolved_reason,updated_at) VALUES ('only-local',?,'x','[]',NULL,'phone','only-local','local',?,NULL,0,'pending',NULL,NULL,?)`)
      .run(roleId,NOW,NOW);
  });
  const pkg = captureRoleTransfer(source,roleId);
  assert.equal(pkg.timelineFingerprint,before.timelineFingerprint);
  assert.doesNotMatch(JSON.stringify(pkg.tables),/only-local|worldbook_activation_states|story_progress_projections|reflection_opportunities|proactive_share_candidates|reflection_inputs|autonomy_schedule_commands|reminder_deliveries|memory_formation_units|concern_signals/);
  const file = path.join(source.appRoot,"local.json");
  writeRoleTransferPackage(file,pkg);
  assert.equal(applyRoleTransfer(target,file,preflightRoleTransfer(target,file).token).outcome,"published");
  const storage = RoleStorage.openExisting(rolePaths(target.dataRoot,roleId));
  try {
    for (const name of ["worldbook_activation_states","story_progress_projections","reflection_opportunities","proactive_share_candidates",
      "reflection_inputs","autonomy_schedule_commands","reminder_deliveries","memory_formation_units","memory_formation_effects","concern_signals"])
      assert.equal(storage.business.db.prepare("SELECT count(*) FROM "+name).pluck().get(),0);
  } finally { storage.close(); }
});

test("V66/V67 直聊原件、锁定、删除抑制与旧 v1 兼容，旧时间线不能复活目标机删除项", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const {roleId,defaultWindowId:windowId} = app.services.roles.createRole(roleInput);
  const legacy = captureRoleTransfer(source,roleId);
  for (const name of INTERACTION_TABLES) Reflect.deleteProperty(legacy.tables,name);
  assert.equal(roleTransferTimelineFingerprint(legacy),legacy.timelineFingerprint);
  const legacyFile = path.join(source.appRoot,"old.json");
  writeRoleTransferPackage(legacyFile,roleTransferWithAncestors(legacy,[]));
  assert.equal(readRoleTransferPackage(legacyFile).timelineFingerprint,legacy.timelineFingerprint);
  const {proposal,thread,deleted} = app.roleAccess.withStore(roleId,({business})=>{
    const proposal = teaEvidence(business,roleId,windowId);
    const service = new LearnedPreferenceService(business.db,roleId);
    const locked = service.propose(proposal,NOW)!;
    service.manage(locked.preferenceId,locked.revision,"lock",NOW);
    const deleted = service.propose({...proposal,subjectId:"shared",description:"一起品尝红茶"},NOW)!;
    const thread = new CharacterThreadService(business.db,roleId).propose({kind:"promise",description:"带红茶",
      subjectIds:["player"],salience:0.8,sourceEvidenceIds:[proposal.sourceEvidenceIds[0]!]},NOW)!;
    return {proposal,thread,deleted};
  });
  const older = captureRoleTransfer(source,roleId);
  const olderFile = path.join(source.appRoot,"older.json");
  // 分支上的旧包曾换过属性名。强制走实际发布路径，检查相同来源仍受本机删除约束。
  older.tables.learned_preferences.find(row => row.subject_id === "shared")!.canonical_key = "口味:红茶";
  older.tables.roles[0]!.display_name = "旧时间线";
  older.timelineFingerprint = roleTransferTimelineFingerprint(older);
  writeRoleTransferPackage(olderFile, roleTransferWithAncestors(older, []));
  app.services.memory.manageLearnedPreference(roleId,deleted.preferenceId,deleted.revision,"delete");
  await app.close();
  const pkg = captureRoleTransfer(source,roleId);
  assert.equal(pkg.tables.learned_preferences.length,1);
  assert.equal(pkg.tables.preference_suppressions.length,1);
  assert.equal(pkg.tables.learned_preferences[0]?.status,"locked");
  assert.doesNotMatch(JSON.stringify(pkg.tables.learned_preferences),/一起品尝/);
  const file = path.join(source.appRoot,"role.json");
  writeRoleTransferPackage(file,pkg);
  assert.equal(applyRoleTransfer(target,file,preflightRoleTransfer(target,file).token).outcome,"published");
  const check = () => {
    const storage = RoleStorage.openExisting(rolePaths(target.dataRoot,roleId));
    try {
      const db = storage.business.db;
      const prefs = new LearnedPreferenceService(db,roleId);
      assert.equal(prefs.list()[0]?.locked,true);
      assert.equal(prefs.list()[0]?.sources.length,3);
      assert.equal(prefs.propose({...proposal,subjectId:"shared",description:"又喝红茶"},NOW),undefined);
      assert.equal(prefs.list().length,1);
      const history = new CharacterThreadService(db,roleId).history(thread.threadId,directAudience(roleId,windowId,"scene"));
      assert.match(history!.sources[0]!.content,/喜欢和你喝红茶/);
      assert.equal(history?.transitions[0]?.toStatus,"active");
      assert.deepEqual(db.pragma("foreign_key_check"),[]);
    } finally { storage.close(); }
  };
  check();
  const oldPreview = preflightRoleTransfer(target,olderFile);
  assert.equal(applyRoleTransfer(target,olderFile,oldPreview.token,{},"package").outcome, "published");
  check();
  const bad = structuredClone(pkg);
  bad.tables.character_thread_sources[0]!.evidence_id = randomUUID();
  bad.timelineFingerprint = roleTransferTimelineFingerprint(bad);
  assert.throws(()=>writeRoleTransferPackage(path.join(source.appRoot,"bad.json"),roleTransferWithAncestors(bad,[])),/ROLE_TRANSFER_/);
});

test("V65 待核准的跨房候选、授权和消费回执留在源机，v1 包仅承接已生效阶段", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const { roleId, defaultWindowId: windowId } = app.services.roles.createRole(roleInput);
  const local = ["main_stage_evidence_candidates", "main_stage_candidate_sources", "stage_evidence_consumptions"];
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    const entry = new SceneLedgerStore(db, roleId).setWindowStage({
      windowId, dialogueMode: "chat", currentStageId: "friends", now: NOW,
    });
    db.prepare("INSERT INTO group_turn_mirrors VALUES('turn','room','旧房',1,1,NULL,'玩家','房内原话',?)").run(NOW);
    upsertEvidence(db, { roleId, sourceKind: "group_turn", sourceId: "turn", windowId: null, taskId: null, executionId: null,
      sourceStatus: "completed", occurredAt: NOW, localDate: "2026-11-20",
      room: { revision: 1, channel: "phone", actorId: "player", witnessIds: [roleId], recipientIds: [roleId] } }, NOW);
    assert.equal(db.prepare("SELECT room_channel FROM experience_references WHERE source_id='turn'").pluck().get(), "phone");
    const store = new MainStageCandidateStore(db, roleId);
    const candidate = store.prepare({ roleId, windowId, target: "main", roomId: "room", currentStageId: "friends",
      stageEntryId: entry.stageEntryId, ledgerVersion: entry.version, evidenceVersion: 0,
      cardRevision: 1, policy: "allow_main_review", policyRevision: 1 }, "rule-1", "together",
      [store.source("room", "turn", 1)!.ref], NOW)!;
    assert.ok(store.consume(candidate, NOW));
    assert.ok(store.change(candidate, "review_required", "VERIFIED", NOW));
    for (const table of local) assert.ok(db.prepare("SELECT 1 FROM " + table).get());
  });
  await app.close();
  const pkg = captureRoleTransfer(source, roleId);
  assert.equal(pkg.version, 1);
  for (const name of local) assert.equal(Object.hasOwn(pkg.tables, name), false);
  assert.doesNotMatch(JSON.stringify(pkg.tables), /房内原话|allow_main_review|review_required|room_channel/);
  const paths = rolePaths(target.dataRoot, roleId);
  stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(paths);
  try {
    const db = restored.business.db;
    for (const table of local) assert.equal(db.prepare("SELECT count(*) FROM " + table).pluck().get(), 0);
    assert.equal(db.prepare("SELECT count(*) FROM experience_references WHERE scope_kind='room'").pluck().get(), 0);
    assert.equal(new SceneLedgerStore(db, roleId).getWindowState(windowId, "chat").state.progression?.currentStageId, "friends");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { restored.close(); }
});

test("V64 角色包从有效场景快照重建字段来源，任务、手改修订和依赖不出机", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const { roleId, defaultWindowId: windowId } = app.services.roles.createRole(roleInput);
  const local = ["scene_field_versions", "pending_scene_fields", "scene_field_dependencies", "scene_extraction_jobs"];
  const reply = app.roleAccess.withStore(roleId, ({ business }) => {
    const { db } = business;
    business.submitMessage(roleId, windowId, { content: "来了吗？", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    const store = new ConversationStore(db, roleId), ledger = new SceneLedgerStore(db, roleId);
    const { execution: { executionId } } = store.beginExecution({ windowId })!;
    const { replyMessage } = store.commitConversation({ executionId, content: "我在车站。", statePatch: {},
      countsAsConversationRound: false, onBeforeComplete({ replyMessage: { messageId, sequence }, now }) {
        const saved = ledger.commitTurnSceneState({
          windowId, dialogueMode: "chat", messageId, sequence, now, capturedBlocks: [], invalidScenePatch: false,
          patches: [{ timeAndScene: { location: "车站" } }], enabledSectionKeys: new Set(["builtin:time_and_scene"]),
        });
        const job = { windowId, dialogueMode: "chat" as const, executionId, messageId, sequence, now,
          version: saved.version, stageEntryId: saved.stageEntryId, definitionRevision: 1, presetVersion: 1,
          bindingKey: "a".repeat(32), replyKey: "b".repeat(64), sourceKey: "c".repeat(64), resetScene: false, protectPlace: true };
        assert.ok(new SceneExtractionStore(db, roleId).enqueue(job));
        new SceneFieldStore(db, roleId).register(job, [{ key: "spatial", operation: "verify", dependsOn: ["position:role"] }], now);
      } });
    const record = ledger.getWindowState(windowId, "chat");
    record.state.userLocked.windowRules = ["请保留本窗规则"];
    ledger.saveWindowState({ windowId, state: record.state, userEdit: true, now: NOW });
    for (const name of local) assert.ok(db.prepare("SELECT 1 FROM " + name).get());
    return replyMessage;
  });
  await app.close();
  const pkg = captureRoleTransfer(source, roleId);
  for (const name of local) assert.equal(Object.hasOwn(pkg.tables, name), false);
  const paths = rolePaths(target.dataRoot, roleId);
  stageRoleTransfer(paths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(paths);
  try {
    const db = restored.business.db;
    const anchors = new SceneFieldStore(db, roleId).anchors(windowId);
    assert.equal(anchors.find(a => a.key === "place")?.sourceMessageId, reply.messageId);
    assert.equal(anchors.find(a => a.key === "userLocked")?.manualRevision, 0);
    const { state } = new SceneLedgerStore(db, roleId).getWindowState(windowId, "chat");
    assert.deepEqual(state.userLocked.windowRules, ["请保留本窗规则"]);
    assert.equal(state.timeAndScene.location, "车站");
    for (const name of local.slice(1)) assert.equal(db.prepare("SELECT count(*) FROM " + name).pluck().get(), 0);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { restored.close(); }
});

test("V61 角色包只迁移已发布的消息和句段，五张本机运行态表及未发布草稿不随包传递", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const { roleId, defaultWindowId: windowId } = app.services.roles.createRole(roleInput);
  await app.close();
  const storage = RoleStorage.openExisting(rolePaths(source.dataRoot, roleId));
  const names = ["execution_outputs", "execution_drafts", "published_output_units", "presentation_acks", "conversation_stream_cursors"];
  try {
    const { business } = storage;
    business.submitMessage(roleId, windowId, { content: "来看", submissionId: randomUUID(), sourcePlatform: "nowadays" });
    const store = new ConversationStore(business.db, roleId);
    const { execution: { executionId } } = store.beginExecution({ windowId })!;
    const delivery = new ConversationOutputDelivery(store, {
      executionId, windowId, channel: "scene", roleName: "阿临", dialogueMode: "chat", resume: false, now: () => new Date(NOW),
    });
    delivery.append("已经说完。仅本机草稿", {});
    new PresentationAckStore(business.db, roleId).recordAck({ executionId, outputEpoch: 1, windowId,
      clientId: "仅本机阅读设备", throughOrdinal: 1, updatedAt: NOW });
    new ConversationStreamCursorStore(business.db, roleId).advance({ windowId, streamEpoch: 1, highWatermark: store.latestEventId(windowId),
      retainedAfter: 0, updatedAt: NOW });
    for (const name of names) assert.equal(business.db.prepare(`SELECT count(*) FROM ${name}`).pluck().get(), 1);
  } finally { storage.close(); }
  const pkg = captureRoleTransfer(source, roleId);
  for (const name of names) assert.equal(Object.hasOwn(pkg.tables, name), false);
  assert.doesNotMatch(JSON.stringify(pkg), /仅本机草稿|仅本机阅读设备/u);
  const targetPaths = rolePaths(target.dataRoot, roleId);
  stageRoleTransfer(targetPaths, pkg, resolveRoleTransferBindings(target, pkg, {}));
  const restored = RoleStorage.openExisting(targetPaths);
  try {
    const db = restored.business.db;
    for (const name of names) assert.equal(db.prepare(`SELECT count(*) FROM ${name}`).pluck().get(), 0);
    assert.deepEqual(db.prepare("SELECT content,status FROM messages WHERE sender='assistant'").all(),
      [{ content: "已经说完。", status: "interrupted" }]);
    assert.equal(db.prepare("SELECT text FROM message_segments").pluck().get(), "已经说完。");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { restored.close(); }
});

test("V82 项目步骤与双方相处叙事随原件往返，拒绝篡改修订、成果、指引，不重放本机观察", async t => {
  const source = installation(), target = installation();
  const app = createBackendApp(source, options);
  t.after(async () => { await app.close(); removeInstallation(source); removeInstallation(target); });
  const {roleId,defaultWindowId:windowId} = app.services.roles.createRole(roleInput);
  app.roleAccess.withStore(roleId,({business})=>{
    const {db}=business;
    const conversation=new ConversationStore(db,roleId,"UTC");
    for (const time of ["2026-11-17T11:00:00.000Z","2026-11-18T11:00:00.000Z"]) {
      const id=interactionMessage(business,roleId,windowId,"晚安",time);
      const {executionId}=business.createExecution({roleId,windowId,triggerType:"user_message"});
      db.prepare("UPDATE messages SET processed_by_execution_id=? WHERE message_id=(SELECT source_id FROM evidence_records WHERE evidence_id=?)")
        .run(executionId,id);
      db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
      conversation.appendProactiveMessage({windowId,content:"晚安。",executionId,now:time});
      new RelationshipEvolutionService(db,roleId).capture(windowId,executionId,time);
    }
    const solo=business.createWindow({roleId,kind:"custom",source:"nowadays-autonomy"});
    const store=new AutonomyStore(db,roleId,"UTC");
    const wake=store.createWake({kind:"scheduled",scheduledAt:NOW,intent:"琢磨一下版画。",now:NOW});
    const begun=store.beginDueWake({windowId:solo.windowId,selectedWakeId:wake.wakeId,now:NOW})!;
    const {executionId}=begun.execution;
    const content="我想试试版画。";
    conversation.appendProactiveMessage({windowId:solo.windowId,content,executionId,now:NOW});
    db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(executionId);
    store.updateActivity({activityId:begun.activity.activityId,status:"completed",summary:content,now:NOW});
    store.completeWake({wakeId:wake.wakeId,now:NOW});
    new AutonomyRecordStore(db,roleId).record(executionId,content,NOW);
    const projects=new LifeProjectService(db,roleId);
    assert.equal(projects.record(executionId,NOW)?.result,"planned");
    assert.equal(projects.record(executionId,NOW),undefined);
  });
  const pkg=captureRoleTransfer(source,roleId);
  assert.equal(pkg.tables.life_projects.length,1);
  assert.equal(pkg.tables.life_project_steps.length,1);
  assert.equal(pkg.tables.relationship_episode_versions.filter(r=>r.status==="active").length,1);
  for (const key of ["thread_delivery_observations","reflection_opportunities","worldbook_autonomy_turns"])
    assert.ok(!Object.hasOwn(pkg.tables,key));
  const file=path.join(source.appRoot,"v82.json");
  writeRoleTransferPackage(file,pkg);
  assert.equal(applyRoleTransfer(target,file,preflightRoleTransfer(target,file).token).outcome,"published");
  const restored=RoleStorage.openExisting(rolePaths(target.dataRoot,roleId));
  try {
    const {db}=restored.business;
    assert.match(new LifeProjectService(db,roleId).project(NOW,"版画")!,/仅有念头/);
    assert.equal(relationshipGuidance(db,roleId,directAudience(roleId,windowId,"scene"),"晚安",NOW).length,1);
    assert.deepEqual(db.pragma("foreign_key_check"),[]);
  } finally {restored.close();}
  for (const [table,key,value] of [["projection_dependencies","dependency_revision",999],
    ["life_project_steps","result_state","produced"],["relationship_episode_versions","current_guidance","无原件的说法"]] as const) {
    const bad=structuredClone(pkg);
    bad.tables[table][0]![key]=value;
    bad.timelineFingerprint=roleTransferTimelineFingerprint(bad);
    assert.throws(()=>writeRoleTransferPackage(path.join(source.appRoot,"bad-"+table+".json"),roleTransferWithAncestors(bad,[])),/ROLE_TRANSFER_/);
  }
});
