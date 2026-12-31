import type Database from "better-sqlite3";
import { activeImageTopics } from "../../storage/role/mobile-images.js";
import { requireCognitionAdmin } from "../../domain/mobile-cognition.js";
import type { MobileBinding } from "../../domain/mobile.js";
import type { Destination, MobileCognitionPolicy } from "../../domain/mobile-cognition.js";
import type { DirectGrant } from "../../storage/role/mobile-history.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/mobile-history.js";
import { projectEvidence, type SharedEvidence } from "../memory/cognition-projection.js";

type MobileEvidence = SharedEvidence & { spokenAt?: number };
type MobileItem = ReturnType<typeof projectEvidence>[number] & { callRef?: string };
export type Supplement = (binding: MobileBinding, grant: DirectGrant, policy: MobileCognitionPolicy,
  destination: Destination) => MobileEvidence[];

/** 投影主窗已结算的用户原话。图片仅限明确选留、单独授权的摘要，不共享原图和 OCR。 */
export function cognitionProjection(db: Database.Database, binding: MobileBinding, grant: DirectGrant,
    p: MobileCognitionPolicy, destination: Destination, now: number, supplement?: Supplement) {
  requireCognitionAdmin(db.prepare("SELECT builtin_key FROM roles WHERE role_id=?").pluck().get(grant.peer.roleId) as string | null);
  const desktop = destination === "desktopRp" || destination === "concernTracking";
  const origin = desktop ? "mobileSms" : "desktopExperiences";
  const rows = !p.sources.includes(origin) ? [] : db.prepare(`
    SELECT m.message_id AS ref, m.content AS text, m.updated_at AS revision, m.created_at AS created
    FROM messages m JOIN windows w USING(window_id)
    JOIN executions e ON e.execution_id=m.processed_by_execution_id AND e.window_id=w.window_id AND e.role_id=w.role_id
    ${desktop ? "JOIN mobile_submissions s ON s.message_id=m.message_id JOIN mobile_message_versions v ON v.message_id=m.message_id" : ""}
    WHERE w.role_id=? AND w.window_id=? AND w.source='nowadays' AND w.kind='main'
      AND m.sequence>=? AND m.status='received' AND m.sender='user' AND m.source_platform='nowadays'
      AND m.deleted_at IS NULL AND m.is_opening=0 AND e.status='completed' AND e.trigger_type='user_message'
      AND NOT EXISTS(SELECT 1 FROM execution_tasks t WHERE t.execution_id=e.execution_id)
      AND NOT EXISTS(SELECT 1 FROM message_attachments a WHERE a.message_id=m.message_id)
      AND ${desktop ? "m.channel='phone' AND s.image_hash IS NULL AND s.host_id=? AND s.device_id=? AND s.chat_id=? AND v.ordinal>=?" :
        "m.channel='scene' AND " + DESKTOP_MODEL_MESSAGE_SQL}
    ORDER BY m.sequence DESC LIMIT 32`).all(grant.peer.roleId, grant.windowId, Math.max(grant.fromSequence,p.fromSequence),
      ...(desktop ? [binding.hostId,binding.deviceId,grant.chatId,Math.max(p.fromOrdinal,grant.fromOrdinal ?? 1)] : [])) as
      { ref: string; text: string; revision: string; created: string }[];
  const evidence: MobileEvidence[] = rows.map(row => ({ ...row, at: Date.parse(row.created), source: origin }));
  if (destination === "desktopRp" && grant.canImage && p.sources.includes("mobileSms") &&
      p.destinations.includes(destination) && p.categories.includes("imageTopic")) {
    for (const t of activeImageTopics(db,grant.chatId)) {
      if (t.roleId !== grant.peer.roleId || t.windowId !== grant.windowId || t.host !== binding.hostId ||
          t.device !== binding.deviceId || t.sequence < Math.max(grant.fromSequence,p.fromSequence) ||
          t.ordinal < Math.max(grant.fromOrdinal ?? 1,p.fromOrdinal)) continue;
      evidence.push({ source:"mobileSms", ref:t.id, revision:String(t.revision), text:t.summary,
        at:Date.parse(t.createdAt), imageTopic:true });
    }
  }
  evidence.push(...(supplement?.(binding, grant, p, destination) ?? []));
  evidence.sort((a, b) => (b.approvedAt ?? b.at) - (a.approvedAt ?? a.at));
  const projected: MobileItem[] = destination !== "concernTracking" ? projectEvidence(p, evidence, now) : evidence.flatMap(e => {
    // 先按原登记时间核对授权、分类和时效，片段时刻只供牵挂比较先后。
    const items = projectEvidence(p, [e], now);
    if (e.source === "selectedCalls" && e.speaker === "user") {
      const callRef = e.ref.split("/", 1)[0]!;
      return items.map(item => ({ ...item, callRef, observedAt: e.spokenAt ?? item.observedAt }));
    }
    return items;
  });
  const override = db.prepare("SELECT state,summary FROM mobile_cognition_items WHERE grant_id=? AND chat_id=? AND item_id=?");
  const visible = projected.flatMap(item => {
    const saved = override.get(p.grantId, grant.chatId, item.itemId) as { state: string; summary: string } | undefined;
    if (!saved) return [item];
    const { afterglow: _closing, ...original } = item;
    return saved.state === "corrected" ? [{ ...original, summary: saved.summary }] : [];
  });
  // 每类有效来源先保留一条，再按时间补齐。新批准的群片段不会被短信或通话独占的窗口挤掉。
  const first = new Set(visible.map(item => item.source));
  const selected = new Set(visible.filter(item => first.delete(item.source)));
  for (const item of visible) {
    if (selected.size >= 12) break;
    selected.add(item);
  }
  return visible.filter(item => selected.has(item));
}
