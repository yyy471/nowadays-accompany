import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ConversationService } from "../../src/application/conversation/conversation-service.js";
import { ConversationStreamWake } from "../../src/application/conversation/conversation-stream-wake.js";
import { MemoryQueryService } from "../../src/application/memory/memory-query-service.js";
import { ModelBindingResolver } from "../../src/application/resources/model-binding-resolver.js";
import { RoleAccess } from "../../src/application/role/role-access.js";
import { AppStore } from "../../src/storage/core/app-store.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";

test("会话构造时不恢复或调度，装配完成后才领取上次已提交的待答消息", async t => {
  const model = new ScriptedChatModel([[
    { type: "text_delta", text: "收到来信。" },
    { type: "completed", stopReason: "stop" },
  ]]);
  const fixture = createFixtureWithModel(model);
  const { app, roleId, windowId } = fixture;
  await app.close();

  // 模拟消息已提交但尚未调度就退出。重开同一份数据库，不启动第二套应用宿主。
  const store = new AppStore(app.config.appDatabasePath);
  const streamWake = new ConversationStreamWake();
  const access = new RoleAccess(store, app.config.dataRoot, streamWake);
  let service: ConversationService | undefined;
  t.after(async () => {
    await service?.close();
    await access.closeAll();
    store.close();
    await fixture.close();
  });
  access.withStore(roleId, storage => storage.business.submitMessage(roleId, windowId, {
    content: "给你寄了一封信。", sourcePlatform: "nowadays", submissionId: randomUUID(),
  }));
  const scan = t.mock.method(store, "listRoleIndexes");
  const borrow = t.mock.method(access, "borrow");
  const isRoomBusy = t.mock.fn(() => false);
  const state = t.mock.fn(() => "idle" as const);
  const foregroundGuards = {
    isRoomBusy, outfitPreparation: { state, yieldToForeground() {}, isBusy: () => false, async cancel() {} },
  };
  const modelPortFactory = t.mock.fn(() => model);
  service = new ConversationService(store, access, new ModelBindingResolver(store, access),
    new MemoryQueryService(access), app.config.appRoot, { modelPortFactory, foregroundGuards, streamWake });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(borrow.mock.callCount(), 0);
  assert.equal(state.mock.callCount(), 0);
  assert.equal(isRoomBusy.mock.callCount(), 0);
  assert.equal(modelPortFactory.mock.callCount(), 0);

  service.recoverOnStartup();
  assert.ok(scan.mock.callCount() > 0);
  service.wakePendingWork(roleId);
  await service.waitForIdle(roleId);
  assert.ok(state.mock.callCount() > 0);
  assert.ok(isRoomBusy.mock.callCount() > 0);
  assert.equal(model.requests.length, 1);
  const messages = access.withStore(roleId, storage => storage.business.listMessages(roleId, windowId, 0, 10));
  assert.deepEqual(messages.items.map(message => message.content), ["给你寄了一封信。", "收到来信。"]);
});
