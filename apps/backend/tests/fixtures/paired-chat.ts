import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { createFixture, type Fixture } from "./conversation-fixture.js";
import { loopbackHost, testPhone } from "./mobile-host.js";
import type { MobileMessage } from "../../src/domain/mobile.js";

export const answer = (text: string) =>
  [{ type: "text_delta" as const, text }, { type: "completed" as const, stopReason: "stop" as const }];

export async function pairedChat(t: TestContext, f: Fixture = createFixture([answer("已收到你的消息。")]),
  { history = false, messages = true, allowImages = false } = {}) {
  const host = await loopbackHost(f);
  t.after(() => host.close());
  assert.ok((await host.open()).running);
  const phone = testPhone(host, host.mobile.issue([f.roleId], history, messages, [], { allowImages }).uri);
  const id = await phone.approve();
  const state = (await phone.signed(id, "GET", "/mobile/v1/session")).data;
  const chat = state.chats[0];
  const route = "/mobile/v1/chats/" + chat.chatId + "/messages";
  const get = async (version = 1) => phone.signed(id, "GET", route + "?scopeVersion=" + version);
  const send = (text: string, submissionId: string = randomUUID()) =>
    phone.signed(id, "POST", route, { scopeVersion: 1, text, submissionId });
  const waitFor = async (count: number) => {
    for (let n = 0; n < 60; n++) {
      const reply = await get();
      assert.equal(reply.status, 200, JSON.stringify(reply.data.error));
      const page: MobileMessage[] = reply.data.messages;
      if (page.length >= count) return page;
      await delay(80);
    }
    throw new Error("MOBILE_REPLY_TIMEOUT");
  };
  return { host, f, phone, id, state, chat, route, get, send, waitFor };
}
