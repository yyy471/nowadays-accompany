import type { ClaimedMessage, RecallBrief } from "../../domain/conversation.js";
import { addDaysToIsoDate } from "../../domain/autonomy-clock.js";
import { personalSpeechLines, personalOpening } from "../../domain/direct-greeting.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { latestSoloDiary } from "../../storage/conversation/solo-diary.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/desktop-model-message.js";

/** 短暂回看自己的近况，不追溯旧档案，不消耗一次主动联系。普通招呼只承接两次来信之间的新记录。 */
export function recentPersonalEntry(storage: RoleStorage, roleId: string, pending: readonly ClaimedMessage[],
    now: string, zone?: string): RecallBrief | undefined {
  const [first] = pending;
  if (!first || first.createdAt > now) return;
  let asked = false, yesterday = false, today = false;
  for (const message of pending) {
    if (message.sourcePlatform !== "nowadays" || message.windowId !== first.windowId || message.attachments?.length || message.references?.length) return;
    const lines = personalSpeechLines(message.content);
    if (!lines.length) return;
    for (const line of lines) {
      const kind = personalOpening(line);
      if (!kind) return;
      asked ||= kind === "asked";
      yesterday ||= /昨/u.test(line);
      today ||= /今/u.test(line);
    }
  }
  if (storage.business.getDefaultWindow(roleId).windowId !== first.windowId) return;
  const date = localDateFromIso(first.createdAt, zone);
  const since = new Date(Date.parse(now) - 86_400_000).toISOString();
  const diary = latestSoloDiary(storage.business.db, roleId, since, first.createdAt);
  if (!diary || diary.day !== localDateFromIso(diary.createdAt, zone) ||
      yesterday && diary.day !== addDaysToIsoDate(date, -1) ||
      today && diary.day !== date) return;
  if (!asked && storage.business.db.prepare(`SELECT 1 FROM messages m WHERE m.window_id=? AND m.sender='user'
      AND m.sequence<? AND m.deleted_at IS NULL AND m.created_at>=? AND ${DESKTOP_MODEL_MESSAGE_SQL}`)
      .get(first.windowId, first.sequence, diary.createdAt)) return;
  // 与其余记忆一起在 ExperienceResolver.prompt 核验当前受众、正文版本和工作区文件。
  return { type: "diary", id: diary.id, experienceDate: diary.day, title: "个人日记", snippet: diary.body,
    diaryHash: diary.hash, soloEntry: true };
}
