import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { MobileChats } from "../../src/application/mobile/mobile-chats.js";
import type { MobileChat } from "../../src/domain/mobile.js";
import { loopbackHost, testPhone } from "../fixtures/mobile-host.js";
import { pairedChat } from "../fixtures/paired-chat.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";

const route = (chat: MobileChat, version = 1) => "/mobile/v1/chats/" + chat.chatId + "/avatar?scopeVersion=" + version;
const image = (background: string) => sharp({ create: { width: 512, height: 512, channels: 3, background } });

async function thumbnail(response: { status: number; data: Record<string, unknown> }) {
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.data), ["dataBase64"]);
  assert.ok(typeof response.data.dataBase64 === "string");
  const bytes = Buffer.from(response.data.dataBase64, "base64");
  assert.ok(bytes.length <= 64 * 1024);
  const meta = await sharp(bytes).metadata();
  assert.ok(meta.format === "jpeg" || meta.format === "webp");
  assert.equal(meta.exif, undefined);
  assert.equal(meta.width, meta.height);
  assert.ok(meta.width <= 192);
  return bytes;
}

test("手机单聊只取当前主页形象的头部，未授权附件也不能取原图或其它素材", async t => {
  const { host, phone, id, f, chat } = await pairedChat(t);
  const url = route(chat);
  const get = (suffix = "") => phone.signed(id, "GET", url + suffix);
  assert.notEqual((await host.http("GET", url)).status, 200);
  assert.deepEqual((await get()).data, {});
  const red = await image("red").png().toBuffer();
  const blue = await image("blue").png().toBuffer();
  await f.app.services.appearance.importOutfit(f.roleId, {
    name: "旧服装", home: { fileName: "旧主页.png", data: blue },
  });
  const data = await sharp({ create: { width: 512, height: 2048, channels: 4, background: "blue" } })
    .composite([{ input: red, top: 0, left: 0 }]).withMetadata().png().toBuffer();
  const outfit = await f.app.services.appearance.importOutfit(f.roleId, {
    name: "常服", home: { fileName: "内部原图.png", data }, sprites: [{ fileName: "差分.png", data: blue }],
  });
  f.app.services.roles.setState(f.roleId, { state: { outfitId: outfit.outfitId } });
  const bytes = await thumbnail(await get());
  const { channels } = await sharp(bytes).stats();
  assert.ok(channels[0]!.mean > 245 && channels[2]!.mean < 10);
  assert.equal((await get("&memberId=" + chat.members[0].memberId)).status, 403);
  assert.equal((await get("&assetId=" + outfit.sprites[0]!.assetId)).status, 404);
  assert.equal((await phone.signed(id, "GET", route(chat, 2))).status, 409);
  const binding = host.access.load().device!.binding;
  const chats = new MobileChats(f.app.roleAccess, () => true, () => {});
  const packet = { method: "GET", path: url, body: undefined, raw: Buffer.alloc(0), bearer: "",
    auth: { nonce: "", deviceId: id, signature: "" } };
  const concurrent = Array.from({ length: 4 }, () => chats.receive(binding, packet, new Set(), () => binding));
  await assert.rejects(chats.receive(binding, packet, new Set(), () => binding), { code: "MOBILE_TRY_LATER" });
  await Promise.all(concurrent);
  const reading = chats.receive(binding, packet, new Set(), () => ({ ...binding, active: false }));
  await assert.rejects(reading, { code: "MOBILE_ACCESS_DENIED" });
  const replaced = chats.receive(binding, packet, new Set(), () => {
    f.app.roleAccess.withStore(f.roleId, ({ paths }) => fs.writeFileSync(path.join(paths.roleDir, outfit.home!.relativePath), red));
    return binding;
  });
  assert.deepEqual(await replaced, {});
});

test("旧版只读角色名单没有头像权限", async t => {
  const { phone, id, chat } = await pairedChat(t, undefined, { messages: false });
  assert.equal((await phone.signed(id, "GET", route(chat))).status, 403);
});

test("群头像和成员形象分别读取，不能跨群、越过离席限制或回退到成员私聊", async t => {
  const f = createRoomFixture();
  const host = await loopbackHost(f);
  t.after(() => host.close());
  const { rooms, appearance } = f.app.services;
  const home = { fileName: "主页.png", data: await image("red").png().toBuffer() };
  await appearance.importOutfit(f.secondId, { name: "入群服装", home });
  const avatar = await image("blue").webp().toBuffer();
  const first = rooms.create("群一", [f.roleId, f.secondId], null, "isolated", { avatar });
  const second = rooms.create("群二", [f.roleId, f.secondId]);
  await appearance.importOutfit(f.roleId, { name: "仅单聊", home });
  await host.open();
  const grants = [first, second].map(({ roomId }) => ({ roomId, canSend: false, canNominate: false, canContinue: false }));
  const phone = testPhone(host, host.mobile.issue([], false, false, grants).uri);
  const id = await phone.approve();
  const get = (url: string) => phone.signed(id, "GET", url);
  const { chats } = (await get("/mobile/v1/session")).data as { chats: [MobileChat, MobileChat] };
  const [a, b] = chats;
  const member = "&memberId=" + a.members[1]!.memberId;
  assert.deepEqual((await get(route(b))).data, {});
  assert.deepEqual((await get(route(a) + "&memberId=" + a.members[0]!.memberId)).data, {});
  assert.equal((await get(route(b) + member)).status, 403);
  assert.equal((await get(route(a) + "&memberId=" + f.secondId)).status, 403);
  const group = await thumbnail(await get(route(a)));
  assert.notDeepEqual(group, avatar);
  assert.notDeepEqual(await thumbnail(await get(route(a) + member)), group);
  rooms.setAvatar(first.roomId, null, 0);
  assert.deepEqual((await get(route(a))).data, {});
  rooms.presence(first.roomId, randomUUID(), f.secondId, false, "phone");
  assert.equal((await get(route(a) + member)).status, 409);
  assert.equal((await get(route(a, 2) + member)).status, 403);
  host.mobile.removeRoom(id, first.roomId);
  assert.equal((await get(route(a, 3))).status, 403);
});
