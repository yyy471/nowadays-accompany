import { createHash } from "node:crypto";
import { turnToken } from "../conversation/mobile-room-run.js";
import { AppError } from "../../domain/errors.js";
import { mobileMessages, type MobileBinding, type MobileGroupSource, type MobileMessage, type MobileReference } from "../../domain/mobile.js";
import { mobileInteractionState, phoneInteraction } from "../../storage/conversation/mobile-room-interactions.js";
import { markRoomMessages, roomPhoneRows } from "../../storage/conversation/mobile-room-data.js";
import type { RoomStore } from "../../storage/conversation/room-store.js";
import { messageCursor, messagePage } from "../../storage/role/mobile-sync.js";
import { sharedWith } from "../../domain/experience-visibility.js";
import { mobileRoomVisible, sameMobileRoom } from "../conversation/room-mobile-scope.js";
import { type GroupGrant, roomScope } from "./mobile-room-grants.js";

export interface RoomPhoneHistory {
  entries: MobileMessage[];
  cursor: string;
  unread: number;
  mentioned: boolean;
  pending: Map<string,boolean>;
}

const indexes = new WeakMap<RoomStore, { key: string; history: RoomPhoneHistory }>();
const changed = () => new AppError(409, "MOBILE_HISTORY_CHANGED", "群消息已更新，请刷新后再试");

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

// mobileMessages 已按顺序剔除失效引用。单次前向遍历，不沿存档中的父指针跨过不可见棒。
export function projectThreads(entries: MobileMessage[], binding: MobileBinding, grant: GroupGrant,
    signals: ReadonlyMap<string, ReturnType<typeof phoneInteraction>>) {
  const roots = new Map<string, MobileMessage>();
  const topics = new Map<MobileMessage, MobileMessage[]>();
  for (const entry of entries) {
    const signal = signals.get(entry.messageId);
    entry.mentionedMe = signal?.mentionedMe ?? false;
    delete entry.threadRoot;
    delete entry.topicId;
    delete entry.branchCount;
    delete entry.replyKind;
    if (!entry.replyTo) {
      roots.set(entry.messageId, entry);
      continue;
    }
    const root = roots.get(entry.replyTo.messageId);
    if (!root) {
      delete entry.replyTo;
      continue;
    }
    roots.set(entry.messageId, root);
    entry.replyKind = signal?.replyKind ?? "answer";
    const replies = topics.get(root) ?? [];
    replies.push(entry);
    topics.set(root, replies);
  }
  for (const [root, replies] of topics) {
    const threadRoot = { messageId: root.messageId, revision: root.revision };
    const topicId = digest(["thread-v1", binding.hostId, binding.deviceId, binding.scopeVersion,
      grant.chatId, grant.audienceVersion, threadRoot]);
    for (const message of [root, ...replies]) {
      Object.assign(message, { topicId, threadRoot, branchCount: replies.length });
    }
  }
}

export function threadPage(history: RoomPhoneHistory, chatId: string, scopeVersion: number,
    topicId: string, rootRef: MobileReference, cursor?: string) {
  const [root, ...replies] = history.entries.filter(m => m.topicId === topicId);
  if (!root || root.messageId !== rootRef.messageId || root.revision !== rootRef.revision || !replies.length)
    throw new AppError(409, "MOBILE_REFERENCE_CHANGED", "原消息已变更或不可见");
  // 独立分页，仅以本话题可见版本为锚点，不能用时间线游标或其他话题的页码。
  const snapshot = messageCursor(topicId, [root, ...replies]);
  const token = (index: number) => digest([snapshot, index]);
  const offset = cursor ? replies.findIndex((_, index) => token(index) === cursor) : 0;
  if (offset < 0) throw changed();
  const messages: MobileMessage[] = [];
  let bytes = Buffer.byteLength(JSON.stringify(root));
  for (const message of replies.slice(offset, offset + 30)) {
    bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
    if (bytes > 800_000) break;
    messages.push(message);
  }
  if (!messages.length) throw new AppError(413, "MOBILE_MESSAGE_TOO_LONG", "请在电脑上查看超长消息");
  const end = offset + messages.length;
  return { chatId, scopeVersion, topicId, rootRef, root, messages, ...(end < replies.length && { nextCursor: token(end) }) };
}

export function roomHistory(room: RoomStore, binding: MobileBinding, grant: GroupGrant): RoomPhoneHistory {
  const scope = roomScope(binding, grant, "send");
  const key = JSON.stringify([scope, grant.seats, room.db.pragma("data_version", { simple: true }),
    room.db.prepare("SELECT total_changes()").pluck().get()]);
  const previous = indexes.get(room);
  if (previous?.key === key) return previous.history;
  const audience = grant.seats.filter(s => s.phonePresent).map(s => s.roleId);
  const sources: MobileGroupSource[] = [];
  // 只在本群公开发言通过两层可见性校验后统计。手机不接收受话人名单。
  const pending = new Map<string, boolean>();
  const signals = new Map<string, ReturnType<typeof phoneInteraction>>();
  if (audience.length) for (const row of roomPhoneRows(room, scope)) {
    const { turn } = row;
    if (!mobileRoomVisible(turn, scope, audience)) continue;
    const signal = phoneInteraction(turn, audience);
    signals.set(turn.turnId, signal);
    if (!row.read && turn.kind === "role") pending.set(turn.turnId, signal.mentionedMe);
    sources.push({ kind: "group", roomId: grant.roomId, public: true, turn,
      ...(turn.kind === "user" && (row.submission ?
        { origin: { kind: "device", hostId: scope.hostId, deviceId: scope.deviceId, chatId: grant.chatId }, submissionId: row.submission }
        : { origin: { kind: "desktop" } })) });
  }
  const entries = mobileMessages(binding, { ...scope, protocolVersion: 1 }, sources);
  projectThreads(entries, binding, grant, signals);
  let unread = 0, mentioned = false;
  for (const entry of entries) {
    if (entry.sender !== "role" || !pending.has(entry.messageId)) continue;
    unread++;
    if (pending.get(entry.messageId)) mentioned = true;
  }
  const history = { entries, unread, mentioned, pending, cursor: messageCursor(grant.chatId, entries) };
  // 房间回执在事务中核对。未提交的正文不能在回滚后通过缓存重新出现。
  if (!room.db.inTransaction) indexes.set(room, { key, history });
  return history;
}

// 只返回允许操作时需要的公开末棒。现场与未授权棒不能用编号、时间和片段形成旁路。
function roomActivity(room: RoomStore, binding: MobileBinding, grant: GroupGrant, entries: MobileMessage[]) {
  const state = room.read();
  const last = room.latest();
  const end = entries.at(-1);
  const expected = end && last && end.messageId === last.turnId && end.revision === last.revision
    ? { messageId: end.messageId, revision: end.revision } : null;
  const base: { version: number; expected: typeof expected; audienceToken?: string; interaction?: { kind: string; memberId: string;
    messageId: string; revision: number } } = { version: state.version, expected };
  const scope = roomScope(binding, grant, "send");
  if (grant.audienceVersion) base.audienceToken = grant.audienceVersion;
  const visible = grant.seats.filter(s => s.phonePresent);
  if (!visible.length) return { ...base, status: "busy" };
  const turns = roomPhoneRows(room, scope, { limit: 16 }).map(r => r.turn).filter(t =>
    entries.some(m => m.messageId === t.turnId && m.revision === t.revision));
  const open = mobileInteractionState(room, scope, turns, visible.map(s => s.roleId)).interactions[0];
  const member = open && visible.find(s => open.targetIds.includes(s.roleId));
  if (open && member) base.interaction = { kind: open.kind, memberId: member.memberId,
    messageId: open.sourceTurnId, revision: open.sourceRevision };
  // 只根据当前手机棒产生短时提示；不向模型询问是否正在倾听。
  const age = last ? Date.now() - Date.parse(last.createdAt) : Infinity;
  const recent = !!last?.mobile && sameMobileRoom(scope,last.mobile) && age >= 0 && age < 12_000;
  if (last && !last.deleted && !last.sealed && last.status === "completed" && state.presented !== last.turnId + "/" + last.revision) {
    const segmentId = last.segments.at(-1)?.segmentId;
    if (expected && segmentId && last.kind === "role" && grant.canContinue) {
      return { ...base, status: "awaiting", ...(recent && {presence:"yielding"}), presentation: { ...expected, segmentId } };
    }
    if (expected && (grant.canSend || grant.canNominate) && last.kind === "role" && last.channel === "phone")
      return { ...base, status: "idle" };
    return { ...base, status: "busy" };
  }
  // 当前棒与预点名可能来自不同渠道。只有本次授权共同见证的手机棒才能暴露正在发言的成员。
  const audience = visible.map(s => s.roleId);
  const inScope = last && !last.deleted && last.channel === "phone" && last.seq >= grant.fromSequence &&
    last.kind === "role" && last.speakerRoleId && audience.includes(last.speakerRoleId) &&
    (last.mobile ? sameMobileRoom(scope, last.mobile) && sharedWith(last.mobileWitnesses ?? [], audience)
      : last.mobileWitnesses === undefined && sharedWith(last.witnesses, audience));
  if (last?.status === "generating") {
    if (!inScope) return { version: state.version, expected, status: "busy" };
    const interruptible = grant.canSend && last.mobile && last.mobile.scopeVersion === scope.scopeVersion &&
      last.mobile.audienceVersion === scope.audienceVersion && !last.segments.length;
    return { ...base, status: "replying", ...(recent && {presence:"typing"}),
      ...(interruptible && { activeTurnToken: turnToken(scope,last) }), next: visible.find(s => s.roleId === last.speakerRoleId)!.memberId };
  }
  if (state.ready || state.pending) {
    const phone = (state.pendingChannel ?? state.channel) === "phone" &&
      (!state.mobile || sameMobileRoom(scope, state.mobile));
    const next = phone && visible.find(s => s.roleId === state.pending)?.memberId;
    return { ...base, status: phone ? "replying" : "busy", ...(phone && (recent || !last) && { presence: last?.kind === "user" ? "listening" : "considering" }), ...(next && { next }) };
  }
  if (inScope && (last.status === "interrupted" || last.status === "failed"))
    return { ...base, status: "interrupted", ...(recent && { presence: last.status === "failed" ? "declined" : "quiet" }) };
  return { ...base, status: "idle", ...(recent && expected && state.waitReason === "PLAYER" && { presence:"quiet" }) };
}

export function roomSummary(room: RoomStore, binding: MobileBinding, grant: GroupGrant) {
  const { entries, unread, cursor, mentioned } = roomHistory(room, binding, grant);
  const last = entries.at(-1);
  return { chatId: grant.chatId, unread, cursor, mentioned, room: roomActivity(room, binding, grant, entries),
    ...(last && { last: { ...last, text: Array.from(last.text.trimStart()).slice(0, 240).join("") } }) };
}

export function roomPage(room: RoomStore, binding: MobileBinding, grant: GroupGrant, since?: string, before?: string) {
  const history = roomHistory(room, binding, grant);
  return { ...messagePage(history, binding, grant, items => items, since, before),
    mentioned: history.mentioned, room: roomActivity(room, binding, grant, history.entries) };
}

export function roomRead(room: RoomStore, binding: MobileBinding, grant: GroupGrant, ref: MobileReference & { cursor: string }) {
  return room.db.transaction(() => {
    const { entries, cursor } = roomHistory(room, binding, grant);
    if (cursor !== ref.cursor) throw changed();
    const through = entries.findIndex(m => m.sender === "role" && m.messageId === ref.messageId && m.revision === ref.revision);
    if (through < 0) throw changed();
    markRoomMessages(room, entries.slice(0, through + 1));
    const { unread, mentioned } = roomHistory(room, binding, grant);
    return { ok: true, unread, ...(mentioned && { mentioned }) };
  })();
}
