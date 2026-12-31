import { collectBurst, type Burst } from "./mobile-burst.js";
import type { RoleStore } from "./role-store.js";
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type { MessageChannel } from "../../domain/conversation-records.js";
import { AppError } from "../../domain/errors.js";
import { requireCognitionAdmin } from "../../domain/mobile-cognition.js";
import { MOBILE_SUBMISSION_PREFIX, mobileMessages, type MobileDirectSource, type MobileGrant, type MobileReference } from "../../domain/mobile.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "./desktop-model-message.js";
import { hiddenStoryMessages } from "../conversation/story-history.js";
import { VISIBLE_HISTORY_MESSAGE_SQL } from "../memory/evidence.js";
import { LIVE_MESSAGE_SQL } from "../memory/experience-reference-store.js";
import { mobileImageInfo } from "./mobile-images.js";

export { DESKTOP_MODEL_MESSAGE_SQL };

/** 仅供已获准的桌面只读回复。只取本轮前的主窗现场原话，不回灌手机原件和跨端派生回答。 */
export function desktopReplyHistory(db: Database.Database, roleId: string, windowId: string, before: number, storyTime?: string) {
  requireCognitionAdmin(db.prepare("SELECT builtin_key FROM roles WHERE role_id=?").pluck().get(roleId) as string | null);
  const rows = db.prepare(`SELECT m.message_id AS id,m.sender,m.content AS text,m.created_at AS createdAt,
      m.updated_at AS updatedAt,e.trigger_message_id AS triggerId
    FROM messages m JOIN windows w USING(window_id)
    JOIN executions e ON e.execution_id=CASE m.sender WHEN 'user' THEN m.processed_by_execution_id ELSE m.execution_id END
      AND e.role_id=w.role_id AND e.window_id=w.window_id
    WHERE w.role_id=? AND w.window_id=? AND w.kind='main' AND w.source='nowadays'
      AND m.sequence BETWEEN ? AND ? AND m.channel='scene' AND m.source_platform='nowadays' AND m.is_opening=0
      AND ${DESKTOP_MODEL_MESSAGE_SQL} AND ${VISIBLE_HISTORY_MESSAGE_SQL}
      AND m.status=CASE m.sender WHEN 'user' THEN 'received' ELSE 'completed' END
      AND (m.sender='assistant' OR (m.submission_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM evidence_records er JOIN experience_references xr USING(evidence_id)
        WHERE er.role_id=w.role_id AND er.source_kind='message' AND er.source_id=m.message_id
          AND xr.status='completed' AND xr.scope_kind='direct' AND xr.scope_id=m.window_id AND xr.actor_id='player')))
      AND e.trigger_type='user_message' AND e.status='completed' AND e.room_id IS NULL AND e.dialogue_mode=w.dialogue_mode
      AND (m.sender='user' OR NOT EXISTS (SELECT 1 FROM messages p WHERE p.sender='user'
        AND p.processed_by_execution_id=e.execution_id AND p.message_id<>e.trigger_message_id))
      AND NOT EXISTS(SELECT 1 FROM execution_tasks t WHERE t.execution_id=e.execution_id)
      AND NOT EXISTS(SELECT 1 FROM tool_calls t WHERE t.execution_id=e.execution_id)
      AND NOT EXISTS(SELECT 1 FROM message_attachments a WHERE a.message_id=m.message_id)
      AND NOT EXISTS(SELECT 1 FROM message_references r WHERE r.source_message_id=m.message_id)
      AND length(trim(m.content))>0 AND length(m.content)<=4000 AND instr(m.content,char(0))=0
    ORDER BY m.sequence`).all(roleId, windowId, Math.max(1,before-12), before-1) as {
      id: string; sender:"user"|"assistant"; text:string; createdAt:string; updatedAt:string; triggerId:string | null;
    }[];
  // 原提问被撤回、引用其他材料或已超出近期范围时，不单独拼入相应回复。
  const hidden = hiddenStoryMessages(db, roleId, windowId, storyTime, true, rows.map(row => row.id));
  const visible = rows.filter(row => !hidden.has(row.id));
  const inputs = new Set(visible.filter(row => row.sender==="user").map(row => row.id));
  return visible.filter(row => row.sender==="user" || row.triggerId && inputs.has(row.triggerId));
}

/** 授权时以主窗口的全局序号划界，已存在的消息稍后改渠道也不能越过边界。 */
export function nextMobileSequence(store: RoleStore, windowId: string): number {
  return Number(store.db.prepare("SELECT COALESCE(MAX(sequence), 0) + 1 FROM messages WHERE window_id = ?")
    .pluck().get(windowId));
}

// 对话恢复不能因取不到手机映射而继承桌面权限。提交号和输入快照分别提供来源依据。
export function isMobileExecution(db: Database.Database, executionId: string) {
  return !!db.prepare(`SELECT 1 FROM executions e JOIN messages m ON
    (m.message_id=e.trigger_message_id OR m.claimed_by_execution_id=e.execution_id OR m.message_id IN (
      SELECT message_id FROM mobile_execution_inputs WHERE execution_id=e.execution_id))
    LEFT JOIN mobile_submissions s ON s.message_id=m.message_id
    WHERE e.execution_id=? AND (m.submission_id GLOB ? OR s.message_id IS NOT NULL) LIMIT 1`)
    .get(executionId, MOBILE_SUBMISSION_PREFIX + "*");
}

// 一旦登记过跨端派发，撤权也不能把该执行恢复成可重放的普通请求。
export function hasCognitionDelivery(db: Database.Database, executionId: string) {
  return !!db.prepare("SELECT 1 FROM mobile_cognition_deliveries WHERE execution_id=?").get(executionId);
}

export function nextMobileOrdinal(db: Database.Database): number {
  return Number(db.prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='mobile_message_versions'), 0) + 1")
    .pluck().get());
}

export type DirectGrant = Extract<MobileGrant, { kind: "direct" }>;
interface DirectRow {
  message_id: string; window_id: string; sender: "user" | "assistant"; sequence: number; content: string;
  source_platform: string; channel: MessageChannel; status: string; created_at: string; deleted_at: string | null;
  is_opening: number; revision: number; submission_id: string | null;
  host_id: string | null; device_id: string | null; chat_id: string | null; external_id: string | null;
  execution_id: string | null; execution_status: string | null; trigger_type: string | null;
  kind: "main" | "custom"; source: string; role_id: string;
  proactive: number;
  has_image: number; reply_message_id: string | null; reply_revision: number | null;
}

// SQLite 默认 trim 只去除空格，和手机投影的空白判断保持一致。
export const mobileWhitespace = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
// 主动短信、完成事件和投递渠道在同一事务提交，后续独处收尾失败不撤销送达。
// 缺少投递渠道的历史候选仍须由完成的执行佐证。普通回复另按完整输入批次核验。
const projection = (includeText = true) => `SELECT m.message_id, m.window_id, m.sender, m.sequence,
  ${includeText ? "m.content" : `CASE WHEN trim(m.content, ${mobileWhitespace})='' THEN '' ELSE 'x' END`} AS content,
  m.source_platform, m.channel,
  m.status, m.created_at, m.deleted_at, m.is_opening, v.revision, m.submission_id, m.execution_id,
  w.kind, w.source, w.role_id, s.host_id, s.device_id, s.chat_id, s.submission_id AS external_id,
  s.reply_message_id, s.reply_revision,
  CASE WHEN m.sender='user' AND EXISTS(SELECT 1 FROM message_attachments a
    WHERE a.message_id=m.message_id AND a.kind='image' AND a.status='committed') THEN 1 ELSE 0 END AS has_image,
  e.status AS execution_status, e.trigger_type,
  CASE WHEN m.sender='assistant' AND EXISTS (
    SELECT 1 FROM proactive_share_candidates c
      JOIN executions x ON x.execution_id=c.execution_id AND x.role_id=c.role_id
      JOIN execution_stream_events event ON event.execution_id=c.execution_id AND event.role_id=c.role_id
    WHERE c.role_id=w.role_id AND c.delivered_message_id=m.message_id AND c.status='delivered'
      AND c.execution_id=m.execution_id AND event.window_id=m.window_id AND x.room_id IS NULL
      AND x.trigger_type<>'user_message' AND c.resolved_reason='DELIVERED'
      AND (c.delivery_channel='phone' OR (c.delivery_channel IS NULL AND x.status='completed'))
      AND m.status='completed' AND ${LIVE_MESSAGE_SQL}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(c.source_evidence_ids_json) src
        LEFT JOIN experience_references xr ON xr.evidence_id=src.value AND xr.role_id=c.role_id
        WHERE xr.evidence_id IS NULL OR xr.status='revoked')
      AND event.event_type='message_completed' AND json_extract(event.payload_json,'$.source')='autonomy_share'
      AND json_extract(event.payload_json,'$.proactive')=1
      AND json_extract(event.payload_json,'$.channel')='phone'
      AND json_extract(event.payload_json,'$.phoneMessage.status')='completed'
      AND json_extract(event.payload_json,'$.phoneMessage.sender')='assistant'
      AND json_extract(event.payload_json,'$.phoneMessage.channel')='phone'
      AND json_extract(event.payload_json,'$.phoneMessage.sourcePlatform')='nowadays'
      AND json_extract(event.payload_json,'$.phoneMessage.windowId')=m.window_id
      AND json_extract(event.payload_json,'$.phoneMessage.messageId')=m.message_id
      AND json_extract(event.payload_json,'$.replyMessageId')=m.message_id
  ) THEN 1 ELSE 0 END AS proactive
  FROM messages m JOIN windows w ON w.window_id=m.window_id
  JOIN mobile_message_versions v ON v.message_id=m.message_id
  LEFT JOIN mobile_submissions s ON s.message_id=m.message_id
  LEFT JOIN executions e ON m.execution_id=e.execution_id AND e.role_id=w.role_id AND e.window_id=m.window_id`;

function provenance(db: Database.Database, row: DirectRow): MobileDirectSource["origin"] {
  if (row.sender === "user") {
    if (row.external_id && row.device_id && row.chat_id && row.host_id) {
      return { kind: "device", deviceId: row.device_id, chatId: row.chat_id, hostId: row.host_id };
    }
    return row.submission_id?.startsWith(MOBILE_SUBMISSION_PREFIX) ? null : { kind: "desktop" };
  }
  if (row.proactive) return { kind: "proactive", roleId: row.role_id, windowId: row.window_id,
    channel: row.channel, sourcePlatform: row.source_platform };
  if (row.execution_id === null || row.execution_status !== "completed" || row.trigger_type !== "user_message") return null;
  // 对照实际结算的完整批次。原文撤回、被编辑、跨平台或转移后缺失证据，回复一律隐藏。
  const inputs = db.prepare(`SELECT i.message_id AS messageId, i.revision,
      m.processed_by_execution_id AS processed, m.sequence
    FROM mobile_execution_inputs i LEFT JOIN messages m ON m.message_id=i.message_id
    WHERE i.execution_id=? ORDER BY m.sequence`).all(row.execution_id) as Array<{
      messageId: string; revision: number; processed: string | null;
    }>;
  if (!inputs.length || inputs.some(i => i.processed !== row.execution_id || i.revision < 1)) return null;
  const count = db.prepare("SELECT count(*) FROM messages WHERE processed_by_execution_id=? AND sender='user'")
    .pluck().get(row.execution_id);
  if (inputs.length !== count) return null;
  return { kind: "reply", inputs: inputs.map(({ messageId, revision }) => ({ messageId, revision })) };
}

function toSource(db: Database.Database, row: DirectRow, images = false): MobileDirectSource {
  const image = images && row.has_image ? mobileImageInfo(db, row.role_id, row.window_id, row.message_id) : undefined;
  return {
    ...(image && { image: { width: image.width, height: image.height } }),
    ...(row.reply_message_id && row.reply_revision && { quote: { messageId: row.reply_message_id, revision: row.reply_revision } }),
    kind: "direct", roleId: row.role_id, windowKind: row.kind, windowSource: row.source,
    messageId: row.message_id, windowId: row.window_id, sequence: row.sequence, revision: row.revision,
    sender: row.sender, content: image && !row.content.trim() ? "[图片]" : row.content, sourcePlatform: row.source_platform,
    channel: row.channel, status: row.status, createdAt: row.created_at, isOpening: !!row.is_opening,
    submissionId: row.external_id ?? row.submission_id, deleted: row.deleted_at !== null, origin: provenance(db, row),
  };
}

export function directSources(db: Database.Database, grant: DirectGrant, before = Number.MAX_SAFE_INTEGER, contextOnly = false) {
  // 索引只保留非空标记，正文按页回读。扫描完整授权范围，确保跨页回复能获得原文证据。
  const sql = projection(false);
  const rows = db.prepare(sql + `
    WHERE m.window_id=? AND w.role_id=? AND m.channel='phone' AND m.sequence>=? AND m.sequence<?
      AND v.ordinal>=? AND m.source_platform='nowadays' AND m.deleted_at IS NULL
      AND (?=0 OR m.sender<>'assistant' OR NOT EXISTS(
        SELECT 1 FROM mobile_cognition_deliveries d WHERE d.execution_id=m.execution_id))
      AND (?=0 OR m.sender<>'user' OR EXISTS (
        SELECT 1 FROM executions done WHERE done.execution_id=m.processed_by_execution_id AND done.status='completed'
          AND done.role_id=w.role_id AND done.window_id=w.window_id))
    ORDER BY m.sequence DESC`)
    .all(grant.windowId, grant.peer.roleId, grant.fromSequence, before, grant.fromOrdinal ?? 1, Number(contextOnly), Number(contextOnly)) as DirectRow[];
  return rows.map(row => toSource(db, row, grant.canImage));
}

interface Submission {
  hostId: string; deviceId: string; chatId: string; submissionId: string; text: string;
  replyTo?: MobileReference | undefined;
  burst?: Burst | undefined;
  imageHash?: string | undefined;
  retention?: "turnOnly" | "keepInChat" | "rememberTopic" | undefined;
}

function reservedId(submission: Submission) {
  const { hostId, deviceId, chatId, submissionId } = submission;
  return MOBILE_SUBMISSION_PREFIX + createHash("sha256")
    .update(JSON.stringify([hostId, deviceId, chatId, submissionId])).digest("hex");
}

export function findMobileInput(db: Database.Database, grant: DirectGrant, input: Omit<Submission, "text">) {
  const internalId = reservedId({ ...input, text: "" });
  const row = db.prepare(projection() + " WHERE m.window_id=? AND m.submission_id=? AND v.ordinal>=?")
    .get(grant.windowId, internalId, grant.fromOrdinal ?? 1) as DirectRow | undefined;
  return row ? toSource(db, row) : null;
}

export function mobileOwner(db: Database.Database, windowId: string, internalId: string) {
  if (!internalId.startsWith(MOBILE_SUBMISSION_PREFIX)) return undefined;
  return db.prepare(`SELECT s.host_id AS hostId, s.device_id AS deviceId, s.chat_id AS chatId, s.attachment_id AS attachmentId,
    b.scope_version AS scope, b.policy_key AS policy
    FROM messages m JOIN mobile_submissions s ON m.message_id=s.message_id
    LEFT JOIN mobile_reply_batch_inputs i ON i.message_id=m.message_id LEFT JOIN mobile_bursts b USING(batch_id)
    WHERE m.window_id=? AND m.submission_id=? AND m.source_platform='nowadays' AND m.channel='phone'
    AND m.deleted_at IS NULL AND m.sender='user'`).get(windowId, internalId) as
    (Pick<Submission, "hostId" | "deviceId" | "chatId"> & { attachmentId: string | null; scope: number | null; policy: string | null }) | undefined;
}

export function storeMobileInput(store: RoleStore, grant: DirectGrant, input: Submission, ready: () => boolean,
  stage?: () => string, checkQuote?: (ref: MobileReference) => boolean) {
  const { db } = store;
  const id = reservedId(input);
  // 纯文字保持旧摘要，引用和图片把原稿摘要与被引版本一并绑定到原提交编号。
  const base = input.replyTo || input.imageHash ? "\0" + JSON.stringify([input.text, input.imageHash ?? null,
    input.replyTo?.messageId ?? null, input.replyTo?.revision ?? null, ...(input.retention ? [input.retention] : [])]) : input.text;
  const hash = createHash("sha256").update(input.burst ? JSON.stringify([base,input.burst]) : base).digest("hex");
  const existing = db.prepare(`SELECT m.message_id AS id, s.submission_hash AS hash FROM messages m
    LEFT JOIN mobile_submissions s ON s.message_id=m.message_id WHERE m.window_id=? AND m.submission_id=?`)
    .get(grant.windowId, id) as { id: string; hash: string | null } | undefined;
  let messageId: string;
  if (existing) {
    if (existing.hash !== hash) throw new AppError(409, "MOBILE_SUBMISSION_CONFLICT", "该提交编号已用于其他消息");
    messageId = existing.id;
  } else {
    if (!ready()) throw new AppError(409, "MOBILE_ROLE_STOPPED", "请先在电脑恢复角色活动");
    if (input.replyTo && !checkQuote?.(input.replyTo))
      throw new AppError(409, "MOBILE_REFERENCE_CHANGED", "引用的消息已撤回或修改，请重新选择");
    if (input.imageHash && (!grant.canImage || !stage)) throw new AppError(403, "MOBILE_ACCESS_DENIED", "未授权图片");
    const now = Date.now();
    const burst = input.burst && collectBurst(db, grant, input, input.burst, now);
    const attachmentId = input.imageHash ? stage!() : null;
    const { message } = store.submitMessage(grant.peer.roleId, grant.windowId, {
      content: input.text, submissionId: id, sourcePlatform: "nowadays", channel: "phone",
      ...(attachmentId && { attachmentIds: [attachmentId] }),
      ...(input.replyTo && { references: [{ targetKind: "message", messageId: input.replyTo.messageId }] }),
    });
    messageId = message.messageId;
    db.prepare(`INSERT INTO mobile_submissions
      (message_id,host_id,device_id,chat_id,submission_id,submission_hash,from_sequence,from_ordinal,
        attachment_id,image_hash,reply_message_id,reply_revision,image_scope)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(messageId, input.hostId, input.deviceId, input.chatId,
      input.submissionId, hash, grant.fromSequence, grant.fromOrdinal ?? 1,
      attachmentId, input.imageHash ?? null, input.replyTo?.messageId ?? null, input.replyTo?.revision ?? null, Number(!!grant.canImage));
    const batch = burst ?? createHash("sha256").update(id).digest("base64url");
    const retention = attachmentId ? input.retention ?? "keepInChat" : null;
    if (!burst) db.prepare(`INSERT INTO mobile_reply_batches(batch_id,chat_id,state,state_version,retention,expires_at,updated_at)
      VALUES(?,?,'queued',1,?,?,?)`).run(batch, grant.chatId, retention,
        retention && retention !== "keepInChat" ? now + 600000 : null, now);
    db.prepare(`INSERT INTO mobile_reply_batch_inputs SELECT message_id,?,?,revision
      FROM mobile_message_versions WHERE message_id=?`).run(batch, input.submissionId, messageId);
  }
  const row = db.prepare(projection() + " WHERE m.message_id=? AND v.ordinal>=?")
    .get(messageId, grant.fromOrdinal ?? 1) as DirectRow | undefined;
  if (!row) throw new AppError(403, "MOBILE_ACCESS_DENIED", "找不到已授权的消息");
  return { duplicate: !!existing, source: toSource(db, row) };
}

function executionScope(db: Database.Database, executionId: string) {
  const row = db.prepare(`SELECT s.host_id,s.device_id,s.chat_id,s.from_sequence,s.from_ordinal,s.reply_message_id,s.reply_revision,
      s.image_scope, m.sequence, m.window_id, e.role_id, r.display_name FROM executions e
    JOIN messages m ON e.trigger_message_id=m.message_id AND m.window_id=e.window_id
    JOIN mobile_submissions s ON s.message_id=m.message_id
    JOIN roles r ON r.role_id=e.role_id WHERE e.execution_id=?`).get(executionId) as {
      host_id: string; device_id: string; chat_id: string; from_sequence: number; from_ordinal: number;
      reply_message_id: string | null; reply_revision: number | null;
      sequence: number; window_id: string; role_id: string; display_name: string; image_scope: number;
    } | undefined;
  if (!row) return;
  const grant: DirectGrant = { kind: "direct", windowId: row.window_id, chatId: row.chat_id, canSend: true,
    fromSequence: row.from_sequence, fromOrdinal: row.from_ordinal, canImage: row.image_scope === 1,
    peer: { name: row.display_name, memberId: "role", roleId: row.role_id } };
  const identity = { hostId: row.host_id, deviceId: row.device_id, scopeVersion: 1 };
  return { identity, grant, row };
}

export function mobileExecutionOwner(db: Database.Database, executionId: string) {
  const scope = executionScope(db, executionId);
  return scope && { ...scope.identity, chatId: scope.grant.chatId };
}

// 只在当前授权投影中寻找指定版本，不信任客户端摘录，也不把被引图片再次发送给模型。
export function mobileQuotedEvidence(db: Database.Database, executionId: string) {
  const scope = executionScope(db, executionId);
  if (!scope?.row.reply_message_id || !scope.row.reply_revision) return;
  const { identity, grant, row } = scope;
  // 只检查被引行及其回复所依赖的用户原话，避免派发与结算时反复扫描全部历史。
  const rows = db.prepare(projection(false) + `
    WHERE m.message_id IN (SELECT ? UNION SELECT i.message_id FROM mobile_execution_inputs i
      JOIN messages target ON target.execution_id=i.execution_id WHERE target.message_id=? AND target.window_id=?)
      AND m.window_id=? AND w.role_id=? AND m.channel='phone' AND m.sequence>=? AND m.sequence<?
      AND v.ordinal>=? AND m.source_platform='nowadays' AND m.deleted_at IS NULL
      AND (m.sender<>'assistant' OR NOT EXISTS(
        SELECT 1 FROM mobile_cognition_deliveries d WHERE d.execution_id=m.execution_id))`)
    .all(row.reply_message_id, row.reply_message_id, grant.windowId, grant.windowId, grant.peer.roleId,
      grant.fromSequence, row.sequence, grant.fromOrdinal ?? 1) as DirectRow[];
  const entries = mobileMessages({ ...identity, active: true, grants: [grant] },
    { ...identity, protocolVersion: 1, chatId: row.chat_id }, rows.map(item => toSource(db, item, grant.canImage)));
  const target = entries.find(item => item.messageId === row.reply_message_id && item.revision === row.reply_revision);
  if (!target) return;
  if (!target.image && db.prepare("SELECT 1 FROM mobile_submissions WHERE message_id=? AND image_hash IS NOT NULL").get(target.messageId))
    return { text: "[发送过一张图片，原图不可用]", image: true, revision: target.revision };
  const text = db.prepare("SELECT substr(content,1,600) FROM messages WHERE message_id=?").pluck().get(target.messageId) as string;
  return { text: target.image && !text.trim() ? "[图片]" : text, image: !!target.image, revision: target.revision };
}

// 仅投影本轮之前已结算的授权短信索引。正文等到确定近期范围和候选后再读取。
export function mobileReplyIndex(db: Database.Database, executionId: string, includeCurrent = false) {
  const scope = executionScope(db, executionId);
  if (!scope) return [];
  const { identity, grant, row } = scope;
  // 结算只额外纳入本次冻结且已提交、仍为同一修订的原话。不能用最大序号扩大授权范围。
  const inputs = includeCurrent ? db.prepare(`SELECT m.message_id, m.sequence FROM mobile_execution_inputs i
    JOIN messages m ON m.message_id=i.message_id AND m.processed_by_execution_id=i.execution_id
    JOIN mobile_message_versions v ON v.message_id=m.message_id AND v.revision=i.revision
    JOIN mobile_submissions s ON s.message_id=m.message_id
    WHERE i.execution_id=? AND m.window_id=? AND m.sender='user' AND s.host_id=? AND s.device_id=? AND s.chat_id=?`)
    .all(executionId, grant.windowId, row.host_id, row.device_id, row.chat_id) as { message_id:string; sequence:number }[] : [];
  const ids = new Set(inputs.map(input => input.message_id));
  const before = Math.max(row.sequence, ...inputs.map(input => input.sequence + 1));
  const sources = directSources(db, grant, before, true).filter(source =>
    source.sequence < row.sequence || ids.has(source.messageId));
  return mobileMessages({ ...identity, active: true, grants: [grant] },
    { ...identity, protocolVersion: 1, chatId: row.chat_id }, sources);
}
