import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { rolePaths } from "../../src/bootstrap/config.js";
import type {
  SceneImageGenerationInput,
  SceneImageGeneratorPort,
} from "../../src/domain/scene-image.js";
import { SCENE_IMAGE_MESSAGE_MUTATED_CODE } from "../../src/application/media/scene-image-service.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
import { FixedSceneImagePlanner } from "../../src/scene/fixed-planner.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { SceneImageStore } from "../../src/storage/media/scene-image-store.js";
import {
  createFixtureWithModel,
  deferred,
  ScriptedChatModel,
  withStorage,
  type Fixture,
} from "../fixtures/conversation-fixture.js";

const REPLY_CONTENT = "风从窗缝里钻进来。\n（她把外套往肩上拢了拢）\n那就走吧，趁天还没黑。";

function replyScript(): Array<
  { type: "text_delta"; text: string } | { type: "completed"; stopReason: "stop" }
> {
  return [
    { type: "text_delta", text: REPLY_CONTENT },
    { type: "completed", stopReason: "stop" },
  ];
}

function submit(fixture: Fixture, content: string): void {
  fixture.app.conversation.submitMessage(fixture.roleId, fixture.windowId, {
    content,
    submissionId: randomUUID(),
    sourcePlatform: "nowadays",
  });
}

async function latestReply(fixture: Fixture): Promise<{ messageId: string }> {
  const page = fixture.app.services.messages.list(
    fixture.roleId,
    fixture.windowId,
    null,
    100,
  );
  const reply = page.items.filter((item) => item.sender === "assistant").at(-1);
  assert.ok(reply, "应已保存一条角色回复");
  return { messageId: reply.messageId };
}

async function replyOnce(fixture: Fixture): Promise<{ messageId: string }> {
  submit(fixture, "今天还出门吗？");
  await fixture.app.conversation.waitForIdle(fixture.roleId);
  return latestReply(fixture);
}

function sceneDir(fixture: Fixture): string {
  return rolePaths(fixture.app.config.dataRoot, fixture.roleId).sceneImageDir;
}

function assetPath(fixture: Fixture, assetId: string): string {
  const relative = withStorage(fixture, (storage) =>
    storage.business.db
      .prepare("SELECT relative_path AS relativePath FROM scene_image_assets WHERE asset_id = ?")
      .pluck()
      .get(assetId),
  );
  assert.equal(typeof relative, "string");
  return path.join(rolePaths(fixture.app.config.dataRoot, fixture.roleId).roleDir, relative as string);
}

function assetCount(fixture: Fixture): number {
  return withStorage(
    fixture,
    (storage) =>
      (
        storage.business.db
          .prepare("SELECT COUNT(*) AS count FROM scene_image_assets")
          .get() as { count: number }
      ).count,
  );
}

class GatedGenerator implements SceneImageGeneratorPort {
  readonly started = deferred<void>();
  readonly release = deferred<void>();
  readonly calls: SceneImageGenerationInput[] = [];
  private readonly inner = new FakeSceneImageGenerator();

  async generate(input: SceneImageGenerationInput) {
    this.calls.push(input);
    this.started.resolve();
    await this.release.promise;
    return this.inner.generate(input);
  }
}

test("cancelForMessage 中止在途任务并拒绝晚到落盘", { timeout: 30_000 }, async (t) => {
  const generator = new GatedGenerator();
  const fixture = createFixtureWithModel(new ScriptedChatModel([replyScript()]), {
    sceneImageGenerator: generator,
    sceneImagePlanner: new FixedSceneImagePlanner(),
  });
  t.after(() => {
    generator.release.resolve();
    return fixture.close();
  });
  try {
    const reply = await replyOnce(fixture);
    const request = fixture.app.services.sceneImages.requestManual(
      fixture.roleId,
      fixture.windowId,
      reply.messageId,
      { idempotencyKey: randomUUID(), layerMode: "background" },
    );
    await generator.started.promise;
    assert.equal(
      fixture.app.services.sceneImages.getTask(
        fixture.roleId,
        fixture.windowId,
        request.task.taskId,
      ).status,
      "generating",
    );

    const result = await fixture.app.services.sceneImages.cancelForMessage(
      fixture.roleId,
      fixture.windowId,
      reply.messageId,
    );
    assert.deepEqual(result.canceledTaskIds, [request.task.taskId]);
    assert.deepEqual(result.removedAssetIds, []);
    assert.deepEqual(result.undeletedFiles, []);

    const canceled = fixture.app.services.sceneImages.getTask(
      fixture.roleId,
      fixture.windowId,
      request.task.taskId,
    );
    assert.equal(canceled.status, "skipped");
    assert.equal(canceled.errorCode, SCENE_IMAGE_MESSAGE_MUTATED_CODE);
    assert.equal(canceled.result, null);

    // 生成器忽略中止并晚到返回：不得重新落库或写盘。
    generator.release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await fixture.app.services.sceneImages.waitForIdle(fixture.roleId);
    const late = fixture.app.services.sceneImages.getTask(
      fixture.roleId,
      fixture.windowId,
      request.task.taskId,
    );
    assert.equal(late.status, "skipped");
    assert.equal(late.result, null);
    assert.equal(assetCount(fixture), 0);
    const directory = sceneDir(fixture);
    assert.deepEqual(fs.existsSync(directory) ? fs.readdirSync(directory) : [], []);
  } finally {
    generator.release.resolve();
  }
});

test("cancelForMessage 只清理目标消息，正常重画保留旧资产直到撤回", { timeout: 30_000 }, async (t) => {
  const fixture = createFixtureWithModel(
    new ScriptedChatModel([replyScript(), replyScript()]),
    {
      sceneImageGenerator: new FakeSceneImageGenerator(),
      sceneImagePlanner: new FixedSceneImagePlanner(),
    },
  );
  t.after(() => fixture.close());
  const firstReply = await replyOnce(fixture);

  const firstTask = fixture.app.services.sceneImages.requestManual(
    fixture.roleId,
    fixture.windowId,
    firstReply.messageId,
    { idempotencyKey: randomUUID(), layerMode: "background" },
  ).task;
  await fixture.app.services.sceneImages.waitForIdle(fixture.roleId);
  const firstAsset = fixture.app.services.sceneImages.getTask(
    fixture.roleId,
    fixture.windowId,
    firstTask.taskId,
  ).result?.assetId;
  assert.ok(firstAsset, "首次任务应成功出图");
  // 撤回会删除素材记录，路径必须在记录仍存在时先解析出来。
  const firstAssetPath = assetPath(fixture, firstAsset);
  assert.ok(fs.existsSync(assetPath(fixture, firstAsset)));

  // 正常「重新生成过场图」创建新任务，旧资产必须保留。
  const redrawTask = fixture.app.services.sceneImages.requestManual(
    fixture.roleId,
    fixture.windowId,
    firstReply.messageId,
    { idempotencyKey: randomUUID(), layerMode: "background" },
  ).task;
  await fixture.app.services.sceneImages.waitForIdle(fixture.roleId);
  const redrawAsset = fixture.app.services.sceneImages.getTask(
    fixture.roleId,
    fixture.windowId,
    redrawTask.taskId,
  ).result?.assetId;
  assert.ok(redrawAsset, "重画任务应成功出图");
  const redrawAssetPath = assetPath(fixture, redrawAsset);
  assert.notEqual(redrawAsset, firstAsset);
  assert.equal(
    fixture.app.services.sceneImages.getTask(
      fixture.roleId,
      fixture.windowId,
      firstTask.taskId,
    ).status,
    "succeeded",
    "重画不应改写旧任务",
  );
  assert.ok(fs.existsSync(assetPath(fixture, firstAsset)), "旧资产在正常重画后应保留");
  assert.ok(fs.existsSync(assetPath(fixture, redrawAsset)));

  // 同一窗口的另一条回复保持独立。
  const secondReply = await replyOnce(fixture);
  assert.notEqual(secondReply.messageId, firstReply.messageId);
  const secondTask = fixture.app.services.sceneImages.requestManual(
    fixture.roleId,
    fixture.windowId,
    secondReply.messageId,
    { idempotencyKey: randomUUID(), layerMode: "background" },
  ).task;
  await fixture.app.services.sceneImages.waitForIdle(fixture.roleId);
  const secondAsset = fixture.app.services.sceneImages.getTask(
    fixture.roleId,
    fixture.windowId,
    secondTask.taskId,
  ).result?.assetId;
  assert.ok(secondAsset);
  assert.ok(fs.existsSync(assetPath(fixture, secondAsset)));

  const result = await fixture.app.services.sceneImages.cancelForMessage(
    fixture.roleId,
    fixture.windowId,
    firstReply.messageId,
  );
  assert.deepEqual(
    [...result.canceledTaskIds].sort(),
    [firstTask.taskId, redrawTask.taskId].sort(),
  );
  assert.deepEqual(
    [...result.removedAssetIds].sort(),
    [firstAsset, redrawAsset].sort(),
  );
  assert.deepEqual(result.undeletedFiles, []);
  for (const taskId of [firstTask.taskId, redrawTask.taskId]) {
    const task = fixture.app.services.sceneImages.getTask(
      fixture.roleId,
      fixture.windowId,
      taskId,
    );
    assert.equal(task.status, "skipped");
    assert.equal(task.errorCode, SCENE_IMAGE_MESSAGE_MUTATED_CODE);
    assert.equal(task.result, null);
  }
  assert.equal(fs.existsSync(firstAssetPath), false, "撤回后旧资产文件应被删除");
  assert.equal(fs.existsSync(redrawAssetPath), false, "撤回后重画资产文件应被删除");

  const kept = fixture.app.services.sceneImages.getTask(
    fixture.roleId,
    fixture.windowId,
    secondTask.taskId,
  );
  assert.equal(kept.status, "succeeded");
  assert.equal(kept.result?.assetId, secondAsset);
  assert.ok(fs.existsSync(assetPath(fixture, secondAsset)), "其他消息的素材不受影响");
  assert.equal(assetCount(fixture), 1);

  // 幂等：再次撤销没有可处理的任务与素材。
  const again = await fixture.app.services.sceneImages.cancelForMessage(
    fixture.roleId,
    fixture.windowId,
    firstReply.messageId,
  );
  assert.deepEqual(again.canceledTaskIds, []);
  assert.deepEqual(again.removedAssetIds, []);
});

test("cancelForMessage 把尚未派发的排队自动任务直接墓碑化", { timeout: 30_000 }, async (t) => {
  let generations = 0;
  const inner = new FakeSceneImageGenerator({ background: { width: 32, height: 32 } });
  const fixture = createFixtureWithModel(new ScriptedChatModel([replyScript()]), {
    sceneImageGenerator: {
      generate(input) {
        generations += 1;
        return inner.generate(input);
      },
    },
    sceneImagePlanner: new FixedSceneImagePlanner(),
  });
  t.after(() => fixture.close());
  const reply = await replyOnce(fixture);

  const queued = withStorage(fixture, (storage) => {
    const store = new SceneImageStore(storage.business.db, fixture.roleId);
    const anchor = store.getAnchor(fixture.windowId, reply.messageId);
    assert.ok(anchor, "目标回复应存在");
    assert.ok(anchor.executionId, "目标回复应有执行归属");
    const segments = new ConversationStore(
      storage.business.db,
      fixture.roleId,
    ).listMessageSegments(reply.messageId);
    assert.ok(segments.length > 0);
    return store.createTask({
      roleId: fixture.roleId,
      windowId: fixture.windowId,
      messageId: reply.messageId,
      executionId: anchor.executionId,
      trigger: "auto",
      layerMode: "background",
      startSegmentId: segments[0]!.segmentId,
      endSegmentId: segments.at(-1)!.segmentId,
      idempotencyKey: null,
      config: null,
      now: new Date().toISOString(),
    }).task;
  });
  assert.equal(queued.status, "queued");

  const result = await fixture.app.services.sceneImages.cancelForMessage(
    fixture.roleId,
    fixture.windowId,
    reply.messageId,
  );
  assert.deepEqual(result.canceledTaskIds, [queued.taskId]);
  assert.deepEqual(result.removedAssetIds, []);

  fixture.app.services.sceneImages.dispatchAutomatic(
    fixture.roleId,
    fixture.windowId,
  );
  await fixture.app.services.sceneImages.waitForIdle(fixture.roleId);
  assert.equal(generations, 0, "墓碑化的排队任务不应再出图");
  const tombstone = fixture.app.services.sceneImages.getTask(
    fixture.roleId,
    fixture.windowId,
    queued.taskId,
  );
  assert.equal(tombstone.status, "skipped");
  assert.equal(tombstone.errorCode, SCENE_IMAGE_MESSAGE_MUTATED_CODE);
  assert.equal(assetCount(fixture), 0);
});
