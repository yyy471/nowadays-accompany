import { randomUUID } from "node:crypto";
import { registerMessageEvidence } from "../../src/storage/memory/evidence.js";
import type { RoleStore } from "../../src/storage/role/role-store.js";

export function interactionMessage(business: RoleStore, roleId: string, windowId: string, content: string, at: string) {
  const { message } = business.submitMessage(roleId, windowId, { content, submissionId: randomUUID(), sourcePlatform: "nowadays" });
  business.db.prepare("UPDATE messages SET created_at=? WHERE message_id=?").run(at, message.messageId);
  registerMessageEvidence(business.db, { roleId, messageIds: [message.messageId], executionId: null, timeZone: "UTC", now: at });
  return business.db.prepare("SELECT evidence_id FROM evidence_records WHERE role_id=? AND source_id=?")
    .pluck().get(roleId, message.messageId) as string;
}

export function teaEvidence(business: RoleStore, roleId: string, windowId: string) {
  const sourceEvidenceIds = [1, 2, 3].map(day => interactionMessage(business, roleId, windowId,
    "第" + day + "次，我喜欢和你喝红茶。", "2026-11-0" + day + "T08:00:00.000Z"));
  return { subjectId: "player", canonicalKey: "饮品:红茶", description: "见面时偏爱红茶", confidence: 0.82, sourceEvidenceIds };
}
