import { stripPhoneControls } from "../../domain/phone-speech.js";
import { activeImageTopics } from "./mobile-images.js";
import { segmented } from "../../domain/mobile-segments.js";
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { mobileMessages, type MobileBinding, type MobileMessage, type MobileReference } from "../../domain/mobile.js";
import { directSources, mobileWhitespace, type DirectGrant } from "./mobile-history.js";
import { TaskReplyRequests } from "../conversation/task-reply-requests.js";

const changed = () => new AppError(409, "MOBILE_HISTORY_CHANGED", "消息已变更，请刷新会话");
const eligible = "m.channel='phone' AND m.sender='assistant' AND m.status IN ('completed','interrupted','receipt_delivered') AND m.deleted_at IS NULL";
const upsert = `INSERT INTO mobile_read_marks(message_id,revision) VALUES (?,?)
  ON CONFLICT(message_id) DO UPDATE SET revision=excluded.revision WHERE mobile_read_marks.revision<excluded.revision`;

export interface VisibleIndex {
  entries: MobileMessage[];
  pending?: Map<string,boolean>;
  unread: number;
  cursor: string;
}

// 每次短等待只观察已经获准读取的库，不占用事务或租约。变更计数不能作为手机游标。
export class MobileSyncWatch {
  private readonly checks: (() => boolean)[] = [];

  observe(db: Database.Database) {
    const revision = db.prepare("SELECT total_changes() || '/' || data_version FROM pragma_data_version").pluck();
    const initial = revision.get();
    this.checks.push(() => !db.open || revision.get() !== initial);
  }

  changed() {
    return this.checks.some(check => check());
  }
}

// 游标只包含本机可见的条目数和顺序、版本、引用的摘要。无法证明前缀未变时重取整个可见页。
export function messageCursor(chatId: string, rows: readonly MobileMessage[], count = rows.length) {
  const hash = createHash("sha256").update(chatId);
  for (let i = 0; i < count; i++) {
    const m = rows[i]!;
    hash.update(JSON.stringify([m.messageId, m.revision, m.senderName, m.replyTo]));
    // 新分支也会改变旧气泡的计数，不能把带旧计数的页当作未变的前缀。
    if (m.mentionedMe !== undefined) hash.update(JSON.stringify([
      m.topicId, m.threadRoot, m.replyKind, m.branchCount, m.mentionedMe,
    ]));
    if (m.invite) hash.update(m.invite);
    if (m.topicSelected) hash.update("imageTopic");
  }
  return "v1_" + count + "_" + hash.digest("base64url");
}

const cache = new WeakMap<Database.Database, { key: string; snapshot: VisibleIndex }>();
export function visibleIndex(db: Database.Database, binding: MobileBinding, grant: DirectGrant): VisibleIndex {
  // total_changes 观察此连接，data_version 观察其他连接。弱引用不延长角色库的生命周期。
  const key = JSON.stringify([binding.deviceId, binding.hostId, binding.scopeVersion, grant,
    db.prepare("SELECT total_changes()").pluck().get(), db.pragma("data_version", { simple: true })]);
  const previous = cache.get(db);
  if (previous?.key === key) return previous.snapshot;
  const request = { hostId: binding.hostId, deviceId: binding.deviceId, scopeVersion: binding.scopeVersion,
    chatId: grant.chatId, protocolVersion: 1 };
  const sources = directSources(db, grant);
  const entries = mobileMessages(binding, request, sources);
  if (grant.canImage) {
    const topics = new Map(activeImageTopics(db, grant.chatId).map(t => [t.id,t.revision]));
    for (const row of entries) if (row.sender === "user" && topics.get(row.messageId) === row.revision) row.topicSelected = true;
  }
  // 只标注已通过手机可见性检查的正式分享。任务关闭不改动原文修订，交互状态另计入游标。
  const shares = new Set(sources.filter(s => s.origin?.kind === "proactive").map(s => s.messageId));
  if (shares.size) {
    const questions = new Set(new TaskReplyRequests(db, grant.peer.roleId)
      .listPendingByWindow(grant.windowId).map(r => r.messageId));
    for (const item of entries) {
      if (item.sender === "role" && shares.has(item.messageId)) {
        item.invite = questions.has(item.messageId) ? "question" : "share";
      }
    }
  }
  const read = new Map(db.prepare(`SELECT r.message_id AS id, r.revision FROM mobile_read_marks r
    JOIN messages m USING(message_id) WHERE m.window_id=?`).all(grant.windowId)
    .map(row => { const item = row as { id: string; revision: number }; return [item.id, item.revision] as const; }));
  let unread = 0;
  const pending = new Map<string,boolean>();
  for (const row of entries) if (row.sender === "role" && read.get(row.messageId) !== row.revision) {
    unread++;
    pending.set(row.messageId, false);
  }
  const snapshot = { entries, pending, unread, cursor: messageCursor(grant.chatId, entries) };
  if (!db.inTransaction) cache.set(db, { key, snapshot });
  return snapshot;
}

export function hydrate(db: Database.Database, entries: MobileMessage[], preview = false) {
  if (!entries.length) return [];
  const values = db.prepare(`SELECT message_id, ${preview ? `substr(ltrim(content, ${mobileWhitespace}),1,240)` : "content"} AS content
    FROM messages WHERE message_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(entries.map(m => m.messageId))) as
    { message_id: string; content: string }[];
  const content = new Map(values.map(row => [row.message_id, row.content]));
  return entries.map(entry => {
    const text = content.get(entry.messageId);
    if (entry.image && !text?.trim()) return { ...entry, text: "[图片]" };
    if (!text?.trim()) throw changed();
    return { ...entry, text: entry.sender === "role" ? stripPhoneControls(text).trim() || "[消息不可用]" : text };
  });
}

export function mobileSummary(db: Database.Database, binding: MobileBinding, grant: DirectGrant) {
  const { entries, unread, cursor } = visibleIndex(db, binding, grant);
  const last = hydrate(db, entries.slice(-1), true)[0];
  return { chatId: grant.chatId, unread, cursor, ...(last && { last }) };
}

export function mobilePage(db: Database.Database, binding: MobileBinding, grant: DirectGrant, since?: string, before?: string) {
  return messagePage(visibleIndex(db, binding, grant), binding, grant, rows => hydrate(db, rows), since, before);
}

// 两类会话共用游标、翻页和响应上限。读正文前先完成各自的授权投影。
export function messagePage({ entries, unread, cursor }: VisibleIndex, binding: MobileBinding, grant: { chatId: string },
  load: (rows: MobileMessage[]) => MobileMessage[], since?: string, before?: string) {
  const end = before ? entries.findIndex(m => m.messageId === before) : entries.length;
  if (end < 0) throw changed();
  let start = Math.max(0, end - 60);
  let mode = before ? "older" : "replace";
  const count = Number(/^v1_(\d{1,10})_/.exec(since ?? "")?.[1]);
  if (!before && since && count >= start && count <= end && messageCursor(grant.chatId, entries, count) === since) {
    start = count;
    mode = "append";
  }
  let messages = load(entries.slice(start, end)).map(segmented);
  // 防止巨大的历史正文撑爆手机解码限额。若增量放不下，以最新完整页替换。
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(messages[i])) + 1;
    if (bytes <= 800_000) continue;
    if (i === messages.length - 1) throw new AppError(413, "MOBILE_MESSAGE_TOO_LONG", "请在电脑上查看超长短信");
    start += i + 1;
    messages = messages.slice(i + 1);
    if (mode === "append") mode = "replace";
    break;
  }
  return { chatId: grant.chatId, scopeVersion: binding.scopeVersion, cursor, mode, messages, hasMore: start > 0, unread };
}

export function markMobileRead(db: Database.Database, binding: MobileBinding, grant: DirectGrant,
  ref: MobileReference & { cursor: string }) {
  return db.transaction(() => {
    const { entries, cursor } = visibleIndex(db, binding, grant);
    if (cursor !== ref.cursor) throw changed();
    const last = entries.findIndex(m => m.sender === "role" && m.messageId === ref.messageId && m.revision === ref.revision);
    if (last < 0) throw changed();
    const write = db.prepare(upsert);
    for (let i = 0; i <= last; i++) {
      const m = entries[i]!;
      if (m.sender === "role") write.run(m.messageId, m.revision);
    }
    return { ok: true, unread: visibleIndex(db, binding, grant).unread };
  })();
}

export interface DesktopReadChange {
  through: number;
  initialize?: boolean;
  cursor?: string | undefined;
  seen?: { ids: string[]; digest: string } | undefined;
}

/** 桌面还看得到其他私有渠道的短信。手机只能标记其投影，不能代读整段桌面历史。 */
export function desktopPhoneRead(db: Database.Database, windowId: string, input?: DesktopReadChange) {
  return db.transaction(() => {
    const hash = createHash("sha256").update(windowId);
    const index = db.prepare(`SELECT v.ordinal, v.revision, m.sequence FROM messages m
      JOIN mobile_message_versions v USING(message_id) WHERE m.window_id=? AND ${eligible} ORDER BY m.sequence`);
    for (const row of index.raw().iterate(windowId)) hash.update(JSON.stringify(row));
    const cursor = hash.digest("base64url");
    let initialized = !!db.prepare("SELECT 1 FROM mobile_window_sync WHERE window_id=?").get(windowId);
    if (input && !(input.initialize && initialized)) {
      if (input.initialize) {
        db.prepare(`INSERT INTO mobile_read_marks(message_id,revision)
            SELECT m.message_id, v.revision FROM messages m JOIN mobile_message_versions v USING(message_id)
             WHERE m.window_id=? AND m.sequence<=? AND ${eligible}
            ON CONFLICT(message_id) DO UPDATE SET revision=excluded.revision WHERE mobile_read_marks.revision<excluded.revision`)
          .run(windowId, input.through);
      } else {
        // 首次状态查询可能晚于界面正文。校验展示过的原文，防止拿新版游标确认旧版页面。
        if (input.cursor !== cursor || !input.seen?.ids.length) throw changed();
        const rows = db.prepare(`SELECT m.message_id, m.sequence, m.content, v.revision FROM messages m
            JOIN mobile_message_versions v USING(message_id) WHERE m.window_id=? AND m.sequence<=? AND ${eligible}
              AND m.message_id IN (SELECT value FROM json_each(?)) ORDER BY m.sequence`)
          .raw().all(windowId, input.through, JSON.stringify(input.seen.ids)) as [string, number, string, number][];
        if (rows.length !== input.seen.ids.length || createHash("sha256")
            .update(JSON.stringify(rows.map(r => r.slice(0, 3)))).digest("hex") !== input.seen.digest) throw changed();
        const write = db.prepare(upsert);
        for (const [id, , , revision] of rows) write.run(id, revision);
      }
      db.prepare("INSERT OR IGNORE INTO mobile_window_sync(window_id) VALUES(?)").run(windowId);
      initialized = true;
    }
    const row = db.prepare(`SELECT count(*) FILTER (WHERE r.revision IS NOT v.revision) AS unread,
        COALESCE(min(m.sequence) FILTER (WHERE r.revision IS NOT v.revision)-1,max(m.sequence),0) AS readThrough
        FROM messages m JOIN mobile_message_versions v USING(message_id)
        LEFT JOIN mobile_read_marks r USING(message_id) WHERE m.window_id=? AND ${eligible}`).get(windowId) as
      { unread: number; readThrough: number };
    return { ...row, initialized, cursor };
  })();
}
