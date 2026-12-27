import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  mobileMessages, mobileReceipt, mobileSession, revokeMobileChats,
  type MobileBinding, type MobileDirectSource, type MobileGrant, type MobileGroupSource, type MobileSource,
} from "../../src/domain/mobile.js";

const sample = JSON.parse(readFileSync(new URL("../fixtures/mobile-v1.json", import.meta.url), "utf8"));
const client = { hostId: "host-demo", deviceId: "phone-demo", protocolVersion: 1 };
const direct = { ...client, scopeVersion: 1, chatId: "chat-1" };
const group = { ...client, scopeVersion: 1, chatId: "chat-2" };
const peer = { memberId: "m1", roleId: "role-a", name: "小满", privateNote: "不可见" };
const personal = {
  kind: "direct", chatId: direct.chatId, fromSequence: 1, windowId: "main", peer, canSend: true, canCall: true,
} satisfies MobileGrant;
const room = {
  kind: "group", chatId: group.chatId, fromSequence: 1, roomId: "room-a", title: "周末小队",
  canSend: true, canNominate: true, canContinue: true,
  seats: [
    { ...peer, memberId: "m2", phonePresent: true },
    { roleId: "role-b", memberId: "m3", name: "阿澈", phonePresent: true },
    { roleId: "role-c", memberId: "m4", name: "南星", phonePresent: true },
    { roleId: "role-d", memberId: "m5", name: "现场成员", phonePresent: false },
  ],
} satisfies MobileGrant;
const binding: MobileBinding = { ...client, active: true, scopeVersion: 1, grants: [personal, room] };
const sent: MobileDirectSource = {
  kind: "direct", roleId: peer.roleId, windowId: personal.windowId, windowKind: "main", windowSource: "nowadays",
  sourcePlatform: "nowadays", channel: "phone", deleted: false, messageId: "msg-2", sequence: 2, revision: 1,
  sender: "user", status: "received", content: "顺利，刚走到车站。", createdAt: "2026-12-25T10:22:00.000Z",
  submissionId: "send-1", origin: { kind: "device", hostId: client.hostId, deviceId: client.deviceId, chatId: direct.chatId },
};
const submit = { ...direct, submissionId: "send-1", text: sent.content };
const input = { messageId: sent.messageId, revision: sent.revision };
const reply: MobileDirectSource = {
  ...sent, messageId: "msg-3", sequence: 3, sender: "assistant", status: "completed", submissionId: null,
  content: "那正好，陪你等会儿车。", createdAt: "2026-12-25T10:23:00.000Z", origin: { kind: "reply", inputs: [input] },
};
const target = {
  kind: "proactive", roleId: peer.roleId, windowId: personal.windowId, channel: "phone", sourcePlatform: "nowadays",
} as const;
const proactive: MobileDirectSource = {
  ...reply, messageId: "msg-1", sequence: 1, content: "刚才说好下班再聊，今天顺利吗？",
  createdAt: "2026-12-25T10:20:00.000Z", origin: target,
};
const player: MobileGroupSource = {
  kind: "group", roomId: room.roomId, public: true, origin: { kind: "desktop" },
  turn: { turnId: "msg-4", revision: 1, seq: 1, channel: "phone", kind: "user", speakerRoleId: null,
    status: "completed", content: "明天几点在公园门口集合？", createdAt: "2026-12-25T10:25:00.000Z" },
};
const first: MobileGroupSource = {
  kind: "group", roomId: room.roomId, public: true,
  turn: { ...player.turn, turnId: "msg-5", revision: 2, seq: 2, kind: "role", speakerRoleId: "role-b",
    content: "十点吧，我带相机。", createdAt: "2026-12-25T10:26:00.000Z", replyToTurnId: "msg-4", replyToRevision: 1 },
};
const second: MobileGroupSource = {
  ...first, turn: { ...first.turn, turnId: "msg-6", revision: 1, seq: 3, speakerRoleId: peer.roleId,
    content: "好呀，我带热茶。", createdAt: "2026-12-25T10:27:00.000Z", replyToTurnId: "msg-5", replyToRevision: 2 },
};
const otherRoom: MobileGroupSource = {
  ...second, roomId: "room-b", turn: { ...second.turn, turnId: "private-group", seq: 1, content: "另一个群" },
};
const qq: MobileDirectSource = {
  ...sent, messageId: "private", sequence: 4, sourcePlatform: "qq", content: "私信", origin: { kind: "desktop" },
};
const qqReply: MobileDirectSource = {
  ...reply, messageId: "private-reply", sequence: 5, content: "私信回复",
  origin: { kind: "reply", inputs: [{ messageId: qq.messageId, revision: 1 }] },
};

test("与 Android 共用的手机样例逐字段一致，屏蔽同角色私信及其回复、其他群、非手机席位和内部字段", () => {
  const withPrivateFields = { ...first, turn: { ...first.turn, beatIntent: "导演提示", seatSnapshot: peer } };
  const rows: MobileSource[] = [qqReply, second, otherRoom, player, reply, sent, proactive, qq, withPrivateFields];
  const session = mobileSession(binding, client);
  const messages = session.chats.flatMap(chat => mobileMessages(binding, { ...direct, chatId: chat.chatId }, rows));
  const receipt = mobileReceipt(binding, submit, sent);
  const { revocation } = revokeMobileChats(binding, [group.chatId, "chat-3"]);
  assert.deepEqual({ session, messages, receipt, revocation }, sample);
});

test("单聊只接受已知归属的主窗口短信，混合批次、缺失或已修改的来信均不能证明回复归属", () => {
  const hidden: Partial<MobileDirectSource>[] = [
    { roleId: "another-role" }, { windowId: "old-window" }, { windowKind: "custom" }, { windowSource: "peer" },
    { sourcePlatform: "qq" }, { channel: "scene" }, { origin: null }, { deleted: true }, { isOpening: true },
    { status: "receipt_delivered" }, { origin: { ...client, kind: "device", chatId: group.chatId } },
    { origin: { ...client, kind: "device", chatId: direct.chatId, deviceId: "foreign" } },
  ];
  for (const change of hidden) {
    assert.deepEqual(mobileMessages(binding, direct, [{ ...sent, ...change }, reply]), []);
  }
  const privateInput = { messageId: qq.messageId, revision: 1 };
  for (const inputs of [[], [input, privateInput], [privateInput, input], [{ ...input, revision: 2 }]]) {
    const rows: MobileSource[] = [qq, sent, { ...reply, origin: { kind: "reply", inputs } }];
    assert.deepEqual(mobileMessages(binding, direct, rows).map(m => m.messageId), [sent.messageId]);
  }
  assert.deepEqual(mobileMessages(binding, direct, [reply]), []);
  assert.deepEqual(mobileMessages(binding, direct, [{ ...reply, origin: null }]), []);
  const limited = { ...binding, grants: [{ ...personal, fromSequence: 3 }] };
  assert.deepEqual(mobileMessages(limited, direct, [sent, reply]), []);
  assert.throws(() => mobileMessages(binding, direct, [sent, { ...sent, revision: 2 }]), { code: "MOBILE_REVISION_AMBIGUOUS" });
});

test("主动投递需证明角色、窗口、渠道和平台，桌面直接发送的获准短信也能到手机", () => {
  for (const change of [{ channel: "scene" } as const, { windowId: "old" }, { roleId: "other" }, { sourcePlatform: "qq" }]) {
    assert.deepEqual(mobileMessages(binding, direct, [{ ...proactive, origin: { ...target, ...change } }]), []);
  }
  const desktop: MobileDirectSource = { ...sent, origin: { kind: "desktop" } };
  assert.deepEqual(mobileMessages(binding, direct, [desktop, reply]), sample.messages.slice(1, 3));
  assert.throws(() => mobileReceipt(binding, submit, desktop), { code: "MOBILE_ACCESS_DENIED" });
});

test("同一角色的两个获准群仍然隔离，跨群、跨渠道、撤回或旧修订的引用只保留本条正文", () => {
  const another = { ...room, chatId: "chat-3", roomId: otherRoom.roomId };
  const both = { ...binding, grants: [room, another] };
  const rows = [first, second, otherRoom];
  const third = { ...group, chatId: another.chatId };
  assert.deepEqual(mobileMessages(both, third, rows).map(m => m.text), ["另一个群"]);
  assert.throws(() => mobileMessages(binding, third, rows), { code: "MOBILE_ACCESS_DENIED" });
  assert.throws(() => mobileMessages(both, direct, [sent]), { code: "MOBILE_ACCESS_DENIED" });
  const { channel: _channel, ...legacyTurn } = first.turn;
  const hidden: MobileGroupSource[] = [
    { ...first, turn: legacyTurn }, { ...first, public: false }, { ...first, turn: { ...first.turn, deleted: true } },
    { ...first, turn: { ...first.turn, channel: "scene" } }, { ...first, turn: { ...first.turn, kind: "narrator" } },
    { ...first, turn: { ...first.turn, speakerRoleId: "role-d" } }, { ...first, turn: { ...first.turn, status: "generating" } },
  ];
  const { replyTo: _reply, ...standalone } = sample.messages[5];
  for (const item of hidden) assert.deepEqual(mobileMessages(both, group, [item, second]), [standalone]);
  const cross = { ...second, turn: { ...second.turn, replyToTurnId: otherRoom.turn.turnId, replyToRevision: 1 } };
  assert.deepEqual(mobileMessages(both, group, [otherRoom, cross]), [standalone]);
  const edited = { ...first, turn: { ...first.turn, revision: 3 } };
  assert.deepEqual(mobileMessages(both, group, [edited, second]).at(-1), standalone);
});

test("首次确认与重试都按现有授权和原设备查回执，同编号改正文拒绝，跨设备不泄露冲突", () => {
  const refreshed = { ...binding, scopeVersion: 2, grants: [personal] };
  assert.deepEqual(mobileReceipt(refreshed, { ...submit, scopeVersion: 2 }, sent), sample.receipt);
  assert.throws(() => mobileReceipt(binding, { ...submit, text: "改过" }, sent), { code: "MOBILE_SUBMISSION_CONFLICT" });
  const another = { ...binding, deviceId: "phone-b" };
  assert.throws(() => mobileReceipt(another, { ...submit, deviceId: another.deviceId, text: "试探" }, sent),
    { code: "MOBILE_ACCESS_DENIED" });
  for (const change of [{ submissionId: "unknown" }, { deviceId: "phone-b" }, { hostId: "host-b" }, { chatId: group.chatId }]) {
    assert.throws(() => mobileReceipt(binding, { ...submit, ...change }, sent), { code: "MOBILE_ACCESS_DENIED" });
  }
  for (const change of [{ windowId: "new" }, { canSend: false }, { fromSequence: 3 }]) {
    const changed = { ...binding, grants: [{ ...personal, ...change }] };
    assert.throws(() => mobileReceipt(changed, submit, sent), { code: "MOBILE_ACCESS_DENIED" });
  }
  assert.throws(() => mobileReceipt(binding, submit, { ...sent, deleted: true }), { code: "MOBILE_ACCESS_DENIED" });
});

test("群回执只确认本群原提交，不借同名成员或其他会话的权限开放操作", () => {
  const request = { ...group, submissionId: submit.submissionId, text: player.turn.content };
  const stored: MobileGroupSource = {
    ...player, origin: { kind: "device", hostId: client.hostId, deviceId: client.deviceId, chatId: group.chatId },
    submissionId: request.submissionId,
  };
  assert.deepEqual(mobileReceipt(binding, request, stored), {
    chatId: group.chatId, submissionId: request.submissionId, messageId: player.turn.turnId, status: "accepted",
  });
  assert.throws(() => mobileReceipt(binding, request, { ...stored, roomId: otherRoom.roomId }), { code: "MOBILE_ACCESS_DENIED" });
  const readOnly = {
    ...room, canSend: false, canNominate: false, canContinue: false,
    seats: room.seats.map(s => ({ ...s, name: peer.name })),
  };
  const limited = { ...binding, grants: [readOnly] };
  const [chat] = mobileSession(limited, client).chats;
  assert.deepEqual(chat, {
    chatId: room.chatId, kind: "group", title: room.title, canSend: false,
    members: ["m2", "m3", "m4"].map(memberId => ({ memberId, name: peer.name })),
  });
  assert.deepEqual(mobileMessages(limited, group, [first, second]).map(m => m.sender === "role" && m.memberId), ["m3", "m2"]);
  assert.throws(() => mobileReceipt(limited, request, stored), { code: "MOBILE_ACCESS_DENIED" });
});

test("撤权后旧范围失效，刷新后保留其他授权，重复撤销不推进版本，整机停用与协议不兼容均被拒绝", () => {
  const { binding: next } = revokeMobileChats(binding, [direct.chatId]);
  assert.deepEqual(mobileSession(next, client).chats, [sample.session.chats[1]]);
  assert.throws(() => mobileReceipt(next, submit, sent), { code: "MOBILE_SCOPE_CHANGED" });
  assert.throws(() => mobileReceipt(next, { ...submit, scopeVersion: 2 }, sent), { code: "MOBILE_ACCESS_DENIED" });
  assert.throws(() => mobileMessages(next, direct, [sent]), { code: "MOBILE_SCOPE_CHANGED" });
  assert.deepEqual(mobileMessages(next, { ...group, scopeVersion: 2 }, [player]), [sample.messages[3]]);
  assert.deepEqual(revokeMobileChats(next, [direct.chatId]).binding, next);
  const disabled = { ...binding, active: false };
  assert.throws(() => mobileSession(disabled, client), { code: "MOBILE_ACCESS_DENIED" });
  assert.throws(() => mobileMessages(disabled, direct, [sent]), { code: "MOBILE_ACCESS_DENIED" });
  assert.throws(() => mobileReceipt(disabled, submit, sent), { code: "MOBILE_ACCESS_DENIED" });
  const ambiguous = { ...binding, grants: [personal, { ...room, chatId: personal.chatId }] };
  assert.throws(() => mobileSession(ambiguous, client), { code: "MOBILE_ACCESS_DENIED" });
  assert.throws(() => mobileMessages(ambiguous, direct, [sent, player]), { code: "MOBILE_ACCESS_DENIED" });
  assert.throws(() => mobileSession(binding, { ...client, protocolVersion: 2 }), { code: "MOBILE_VERSION_UNSUPPORTED" });
});
