import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { authorizeChat, type MobileBinding, type MobileMessage } from "../../domain/mobile.js";
import { hydrate, visibleIndex, type VisibleIndex } from "../../storage/role/mobile-sync.js";
import type { RoleAccess } from "../role/role-access.js";
import type { MobileRooms } from "./mobile-rooms.js";

const scopeVersion = z.number().int().positive();
const search = z.strictObject({
  scopeVersion, chatId: z.string().uuid().optional(),
  query: z.string().trim().min(1).max(80).refine(v => !v.includes("\0")),
  cursor: z.string().min(1).max(128).optional(),
});
const locate = z.strictObject({ scopeVersion, messageId: z.string().min(1).max(128), revision: scopeVersion });
const invalid = () => new AppError(400, "MOBILE_INVALID_REQUEST", "请检查搜索条件");
const changed = () => new AppError(409, "MOBILE_HISTORY_CHANGED", "消息已变更，请重新搜索");
const denied = () => new AppError(403, "MOBILE_ACCESS_DENIED", "没有会话权限");
const unavailable = () => new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "会话暂时不可用");
const pageSize = 30;

interface History extends VisibleIndex {
  chatId: string;
  load: (entries: MobileMessage[]) => MobileMessage[];
}

// 搜索和定位使用与会话相同的可见投影，不建立第二份全文或附件索引。
function history(roles: RoleAccess, rooms: MobileRooms | undefined, binding: MobileBinding,
  paused: ReadonlySet<string>, version: number, chatId: string, required: boolean): History | undefined {
  const grant = authorizeChat(binding, { ...binding, protocolVersion: 1, chatId, scopeVersion: version });
  if (grant.kind === "group") {
    if (!rooms || paused.has(chatId) || !grant.seats.some(s => s.phonePresent)) {
      if (required) throw unavailable();
      return;
    }
    return { ...rooms.history(binding, grant), chatId, load: rows => rows };
  }
  if (!grant.canSend || !grant.fromOrdinal) {
    if (required) throw denied();
    return;
  }
  if (paused.has(grant.peer.roleId)) {
    if (required) throw unavailable();
    return;
  }
  const roleId = grant.peer.roleId;
  const index = roles.withStore(roleId, ({ business }) => visibleIndex(business.db, binding, grant));
  return { ...index, chatId, load: rows => roles.withStore(roleId, ({ business }) => {
    if (visibleIndex(business.db, binding, grant).cursor !== index.cursor) throw changed();
    return hydrate(business.db, rows);
  }) };
}

function excerpt(text: string, needle: string) {
  const normalized = text.normalize("NFKC");
  const position = normalized.toLowerCase().indexOf(needle);
  if (position < 0) return;
  if (text.length <= 198) return text;
  // 预览在命中前后截断，保留完整的代理对。定位始终返回未经改写的正文。
  const left = Math.max(0, position - 44);
  const start = left && /[\uDC00-\uDFFF]/.test(normalized[left] ?? "") ? left - 1 : left;
  const right = Math.min(normalized.length, start + 196);
  const end = /[\uD800-\uDBFF]/.test(normalized[right - 1] ?? "") ? right - 1 : right;
  return (start ? "…" : "") + normalized.slice(start, end) + (end < normalized.length ? "…" : "");
}

export function searchMobile(roles: RoleAccess, rooms: MobileRooms | undefined, binding: MobileBinding,
  paused: ReadonlySet<string>, body: unknown) {
  const request = search.safeParse(body).data;
  if (!request) throw invalid();
  const { scopeVersion, chatId, query, cursor } = request;
  if (scopeVersion !== binding.scopeVersion)
    throw new AppError(409, "MOBILE_SCOPE_CHANGED", "授权已变更，请重新同步");
  const ids = chatId ? [chatId] : binding.grants.map(g => g.chatId);
  const histories = ids.flatMap(id => history(roles, rooms, binding, paused, scopeVersion, id, !!chatId) ?? []);
  const needle = query.normalize("NFKC").toLowerCase();
  const signature = createHash("sha256").update(JSON.stringify([binding.deviceId, scopeVersion, needle, chatId,
    histories.map(h => [h.chatId, h.cursor])])).digest("base64url");
  const token = (offset: number) => "s1_" + offset + "_" + signature;
  const offset = cursor ? Number(/^s1_(\d{1,10})_/.exec(cursor)?.[1]) : 0;
  if (cursor && (!Number.isSafeInteger(offset) || token(offset) !== cursor)) throw changed();
  const rows = histories.flatMap(h => h.entries.map((entry, i) => ({ h, entry, i })));
  if (offset > rows.length) throw changed();
  // 同一毫秒的多条消息以各自的会话顺序为准，不能单独按时间翻页。
  rows.sort((a, b) => b.entry.createdAt.localeCompare(a.entry.createdAt) ||
    a.h.chatId.localeCompare(b.h.chatId) || b.i - a.i);
  const results: MobileMessage[] = [];
  for (let i = offset; i < rows.length; i += 64) {
    const batch = rows.slice(i, i + 64);
    const texts = new Map<MobileMessage, MobileMessage>();
    const groups = new Map<History, MobileMessage[]>();
    for (const { h, entry } of batch) {
      const group = groups.get(h);
      if (group) group.push(entry);
      else groups.set(h, [entry]);
    }
    for (const [h, group] of groups) {
      const loaded = h.load(group);
      group.forEach((entry, j) => texts.set(entry, loaded[j]!));
    }
    for (const [j, row] of batch.entries()) {
      const message = texts.get(row.entry)!;
      const text = excerpt(message.text, needle);
      if (text === undefined) continue;
      if (results.length === pageSize) return { scopeVersion, results, nextCursor: token(i + j) };
      results.push({ ...message, text });
    }
  }
  return { scopeVersion, results };
}

export function locateMobile(roles: RoleAccess, rooms: MobileRooms | undefined, binding: MobileBinding,
  paused: ReadonlySet<string>, chatId: string, body: unknown) {
  const request = locate.safeParse(body).data;
  if (!request) throw invalid();
  const { scopeVersion, messageId, revision } = request;
  const h = history(roles, rooms, binding, paused, scopeVersion, chatId, true);
  if (!h) throw denied();
  const target = h.entries.findIndex(m => m.messageId === messageId && m.revision === revision);
  if (target < 0) throw new AppError(409, "MOBILE_REFERENCE_CHANGED", "原消息已变更或不可见");
  let first = Math.max(target - 20, 0);
  let end = Math.min(target + 21, h.entries.length);
  const messages = h.load(h.entries.slice(first, end));
  const size = (m: MobileMessage) => Buffer.byteLength(JSON.stringify(m)) + 1;
  let bytes = messages.reduce((n, m) => n + size(m), 0);
  while (bytes > 800_000) {
    if (messages.length === 1) throw new AppError(413, "MOBILE_MESSAGE_TOO_LONG", "请在电脑上查看超长消息");
    if (target - first > end - 1 - target) {
      first++;
      bytes -= size(messages.shift()!);
    } else {
      end--;
      bytes -= size(messages.pop()!);
    }
  }
  // 此处的 cursor 只证明引用所依据的可见快照，定位页不签发已读或交棒凭证。
  return { chatId, scopeVersion, targetRef: { messageId, revision }, messages, cursor: h.cursor, unread: h.unread, hasMore: first > 0,
    hasNewer: end < h.entries.length };
}
