import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { MockAgent } from "undici";
import { AppError } from "../../src/domain/errors.js";
import { modelProtocolSchema, type ModelProtocol } from "../../src/domain/model.js";
import { OutboundNetwork } from "../../src/model/outbound-network.js";
import { HttpModelAdapter } from "../../src/model/protocols.js";
import { storeMobileInput } from "../../src/storage/role/mobile-history.js";
import { createFixtureWithModel, withStorage, type Fixture } from "../fixtures/conversation-fixture.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

const origin = "https://offline.invalid";

function offline(t: TestContext, duringResolve: () => void, protocol: ModelProtocol = "openai-chat") {
  const agent = new MockAgent({ enableCallHistory: true });
  agent.disableNetConnect();
  const outbound = new OutboundNetwork({ settings: { mode: "off", proxyUrl: null, noProxy: null } });
  t.after(async () => { await outbound.close(); await agent.close(); });
  let resolutions = 0;
  // 模型已组装请求并完成路由诊断，在最终选择分派器的异步间隙撤权。
  outbound.resolve = async target => {
    const route = await outbound.routeFor(target);
    resolutions++;
    duringResolve();
    return { dispatcher: agent, route };
  };
  const model = new HttpModelAdapter({ protocol, baseUrl: origin + "/v1" }, undefined, { outbound });
  return { model, agent, get resolutions() { return resolutions; } };
}

function send(f: Fixture) {
  const { roleId, windowId, app } = f;
  withStorage(f, ({ business }) => business.db.transaction(() => storeMobileInput(business, {
    kind: "direct", windowId, chatId: "chat", canSend: true, fromSequence: 1,
    peer: { roleId, memberId: "role", name: "阿澄" },
  }, { hostId: "host", deviceId: "device", chatId: "chat", submissionId: randomUUID(), text: "之前的约定呢？" },
  () => true))());
  app.conversation.notifyMobileMessage(roleId, windowId);
  return app.conversation.waitForIdle(roleId);
}

for (const change of ["删除保留片段", "撤销设备授权"] as const) {
  test(`手机短信在路由解析期间${change}，不发送请求也不重试`, async t => {
    let allowed = true, memory = "上次约好周末去海边";
    const net = offline(t, () => {
      if (change === "删除保留片段") memory = "";
      else allowed = false;
    });
    const f = createFixtureWithModel(net.model);
    t.after(() => f.close());
    f.app.conversation.setMobileAuthorization(() => allowed);
    f.app.conversation.setMobileCallContext(() => memory);
    await send(f);
    assert.equal(net.resolutions, 1);
    assert.equal(net.agent.getCallHistory()!.calls().length, 0);
    withStorage(f, ({ business: { db } }) => {
      assert.deepEqual(db.prepare("SELECT status, error_code FROM model_calls").all(), [{
        status: "failed", error_code: allowed ? "MOBILE_REPLY_ONLY" : "MOBILE_AUTHORIZATION_REVOKED",
      }]);
      assert.equal(db.prepare("SELECT count(*) FROM messages WHERE sender='assistant'").pluck().get(), 0);
    });
  });
}

test("授权和片段仍有效时只发送一次，正文不含宿主回调", async t => {
  const net = offline(t, () => {});
  const memory = "上次约好周末去海边";
  const answer = "周末见。";
  net.agent.get(origin).intercept({ method: "POST", path: "/v1/chat/completions" }).reply(200,
    'data: {"choices":[{"delta":{"content":"' + answer + '"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  const f = createFixtureWithModel(net.model);
  t.after(() => f.close());
  f.app.conversation.setMobileAuthorization(() => true);
  f.app.conversation.setMobileCallContext(() => memory);
  await send(f);
  const calls = net.agent.getCallHistory()!.calls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.body?.includes(memory));
  assert.doesNotMatch(calls[0]!.body!, /beforeDispatch|onOutboundRoute/);
  assert.equal(f.app.services.messages.list(f.roleId, f.windowId, null, 10).items.at(-1)?.content, answer);
});

test("手机群聊在路由解析期间撤权，终止本棒且不外发", async t => {
  let allowed = true;
  const net = offline(t, () => { allowed = false; });
  const f = createRoomFixture(net.model);
  t.after(() => f.close());
  const { rooms } = f.app.services;
  const { roomId } = rooms.create("离线测试群", [f.roleId, f.secondId], null, "isolated");
  const room = rooms.mobileStore(roomId);
  rooms.setMobileAuthority(() => allowed);
  rooms.mobileCommand({
    hostId: randomUUID(), deviceId: randomUUID(), chatId: randomUUID(), roomId,
    fromSequence: 1, scopeVersion: 1, action: "nominate",
  }, { kind: "nominate", roleId: f.roleId, expectedVersion: room.read().version, expected: null },
  { replay: () => undefined, record: () => true });
  await t.waitFor(() => assert.equal(room.latest()?.status, "interrupted"));
  assert.equal(net.resolutions, 1);
  assert.equal(net.agent.getCallHistory()!.calls().length, 0);
});

for (const protocol of modelProtocolSchema.options) {
  test(`${protocol} 在解析分派器后执行本次请求的同步权限检查`, async t => {
    let allowed = true;
    const net = offline(t, () => { allowed = false; }, protocol);
    const stream = net.model.stream({
      modelName: "offline-chat", system: "离线测试", tools: [], messages: [{ role: "user", content: "手机消息" }],
      beforeDispatch() {
        if (!allowed) throw new AppError(403, "MOBILE_AUTHORIZATION_REVOKED", "手机会话授权已失效");
      },
    });
    await assert.rejects(stream[Symbol.asyncIterator]().next(), { code: "MOBILE_AUTHORIZATION_REVOKED" });
    assert.equal(net.resolutions, 1);
    assert.equal(net.agent.getCallHistory()!.calls().length, 0);
  });
}
