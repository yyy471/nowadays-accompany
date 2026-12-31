import type { ClaimedMessage, RecallBrief } from "../../domain/conversation.js";
import { addDaysToIsoDate } from "../../domain/autonomy-clock.js";
import { personalSpeechLines, personalOpening } from "../../domain/direct-greeting.js";
import type { RoleStorage } from "../../storage/core/role-storage.js";
import { latestSoloDiary } from "../../storage/conversation/solo-diary.js";
import { createLocalClockFormatter, localDateFromIso } from "../../storage/memory/evidence.js";
import { AutonomyRecordStore } from "../../storage/conversation/autonomy-record-store.js";
import { threadMatches } from "../../domain/character-thread.js";
import { DESKTOP_MODEL_MESSAGE_SQL } from "../../storage/role/desktop-model-message.js";

/** 独处与本人主窗共用原件。近况可以影响重逢，较早的经历只在话题有关时带回。
 *  一次最多两段完整原文，顺序保留后来的变化，不从无记录推断进度。 */
export function personalScenes(storage: RoleStorage, roleId: string, until: string, zone: string | undefined,
    direct?: { first: ClaimedMessage; query: string }) {
  if (direct && (direct.first.sourcePlatform !== "nowadays" ||
      direct.first.windowId !== storage.business.getDefaultWindow(roleId).windowId ||
      direct.first.createdAt > until)) return;
  const boundary = direct?.first.createdAt ?? until;
  const rows = new AutonomyRecordStore(storage.business.db, roleId).recentScenes(boundary);
  if (!rows.length) return;
  const clock = createLocalClockFormatter(zone);
  const since = addDaysToIsoDate(clock(boundary).localDate, -1);
  const selected = rows.filter(row => clock(row.at).localDate >= since || direct && threadMatches(row.digest, direct.query))
    .slice(0, 2).reverse();
  if (selected.length) return selected.map(row => ({ at: clock(row.at).label, text: row.digest }));
}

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
