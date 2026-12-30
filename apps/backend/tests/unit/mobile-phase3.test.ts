import assert from "node:assert/strict";
import test from "node:test";
import type { MobileBinding, MobileMessage } from "../../src/domain/mobile.js";
import type { GroupGrant } from "../../src/application/mobile/mobile-room-grants.js";
import { projectThreads, threadPage } from "../../src/application/mobile/mobile-room-history.js";
import { messageCursor } from "../../src/storage/role/mobile-sync.js";
import { MobileTranscript } from "../../src/application/mobile/mobile-transcript.js";

const grant: GroupGrant = { kind: "group", chatId: "c", roomId: "r", fromSequence: 1,
  title: "群", canSend: false, seats: [] };
const binding: MobileBinding = { hostId: "h", deviceId: "d", scopeVersion: 1, active: true, grants: [grant] };
function history(count: number, scopeVersion = 1) {
  const entries: MobileMessage[] = Array.from({ length: count }, (_, i) => ({
    sender: "user", senderName: "我", chatId: "c", messageId: String(i), revision: 1, text: "话题", createdAt: "",
    ...(i && { replyTo: { messageId: String(Math.floor((i - 1) / 2)), revision: 1 } }),
  }));
  projectThreads(entries, { ...binding, scopeVersion }, grant, new Map());
  return { entries, cursor: messageCursor("c", entries), unread: 0, pending: new Map(), mentioned: false };
}

test("分支只沿可见回复链，翻页绑定授权、根修订与话题快照", () => {
  const h = history(36);
  const { topicId, threadRoot } = h.entries[0]!;
  assert.ok(topicId && threadRoot);
  assert.equal(h.entries.at(-1)?.branchCount, 35);
  assert.deepEqual(h.entries.at(-1)?.threadRoot, threadRoot);
  assert.notEqual(history(36, 2).entries[0]?.topicId, topicId);
  const page = threadPage(h, "c", 1, topicId, threadRoot);
  assert.equal(page.messages.length, 30);
  assert.ok(page.nextCursor);
  const more = threadPage(h, "c", 1, topicId, threadRoot, page.nextCursor);
  assert.deepEqual([...page.messages, ...more.messages], h.entries.slice(1));
  assert.equal(more.nextCursor, undefined);
  assert.throws(() => threadPage(h, "c", 1, topicId, threadRoot, h.cursor), { code: "MOBILE_HISTORY_CHANGED" });
  assert.throws(() => threadPage(history(37), "c", 1, topicId, threadRoot, page.nextCursor), { code: "MOBILE_HISTORY_CHANGED" });
  assert.throws(() => threadPage(h, "c", 1, topicId, { ...threadRoot, revision: 2 }), { code: "MOBILE_REFERENCE_CHANGED" });
  assert.notEqual(messageCursor("c", history(37).entries, 36), h.cursor);
});

test("仅开字幕或转写已失效时，结束不交付选留原件", () => {
  for (const remember of [false, true]) {
    const transcript = new MobileTranscript(true, remember);
    for (const speaker of ["user", "role"] as const)
      transcript.receive({ type: "transcript", eventId: speaker, speaker, delta: "临时字幕", startMs: 0, endMs: 1 });
    assert.equal(transcript.recent().length, 2);
    if (remember) transcript.invalidate();
    assert.deepEqual(transcript.finish(), []);
    assert.deepEqual(transcript.recent(), []);
  }
});
