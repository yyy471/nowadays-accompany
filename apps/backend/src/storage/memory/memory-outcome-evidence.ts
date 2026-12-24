import type Database from "better-sqlite3";
import { assertedCompletions, supportsCompletion, type OutcomeSource } from "../../domain/action-outcome.js";
import type { MemoryEventPatch } from "../../domain/memory.js";
import { summarySupported, supportedSentences } from "../../domain/summary-evidence.js";

/** 同一条候选的多个字段按需共享原件。不要借用同批次其他事件或其他窗口的回执。 */
export function outcomeEvidence(
  db: Database.Database, roleId: string, evidenceIds: readonly string[], eventIds: readonly string[] = [],
) {
  let sources: OutcomeSource[] | undefined;
  let transcript: string | undefined;
  function originals() {
    return sources ??= db.prepare(`SELECT er.source_kind kind, m.sender speaker,
        CASE WHEN er.source_kind='tool_result' AND tr.status IS NOT 'success' THEN 'unknown' ELSE er.source_status END status,
        coalesce(m.content, substr(coalesce(tr.raw_response_json,tr.adapted_result_json),1,4096),'') content,
        EXISTS (SELECT 1 FROM message_attachments a WHERE a.role_id=er.role_id AND a.message_id=m.message_id
          AND a.execution_id=m.execution_id AND a.sender='assistant' AND a.status='committed') deliveredAttachment
      FROM evidence_records er JOIN experience_references xr USING(evidence_id)
      LEFT JOIN messages m ON er.source_kind='message' AND m.message_id=er.source_id AND m.deleted_at IS NULL
      LEFT JOIN tool_results tr ON er.source_kind='tool_result' AND tr.tool_call_id=er.source_id
      WHERE er.role_id=? AND xr.status<>'revoked' AND er.source_kind IN ('message','tool_result')
        AND er.evidence_id IN (SELECT value FROM json_each(?) UNION SELECT evidence_id FROM memory_event_sources
          WHERE event_id IN (SELECT value FROM json_each(?)))`).all(roleId, JSON.stringify(evidenceIds), JSON.stringify(eventIds)) as OutcomeSource[];
  }
  function allows(text: string, topic = "") {
    const clauses = assertedCompletions(text, topic);
    if (!clauses.length) return true;
    // 群聊和互聊沿用各自的可见性与转述约束，没有在这里将其他席位映射成角色。
    const rows = originals();
    return !rows.length || clauses.every(clause => rows.some(source => supportsCompletion(clause, topic, source)));
  }
  function allowsSummary(text: string, topic = "") {
    if (!allows(text, topic)) return false;
    const source = () => transcript ??= originals()
      .filter(row => row.kind === "message" || row.status === "success")
      .map(row => row.kind === "message" && row.speaker
        ? `[${row.speaker === "user" ? "用户" : "角色"}]: ${row.content}` : row.content).join("\n");
    return summarySupported(text, source) || !originals().length;
  }
  function fields(input: MemoryEventPatch): MemoryEventPatch {
    const patch = { ...input };
    // 只移除无据字段。增补沿用已有值，首次创建由调用方补中性描述，原件与引文完整保留。
    if (patch.title && !allowsSummary(patch.title)) delete patch.title;
    if (patch.summary && !allowsSummary(patch.summary, input.title)) {
      const verified = supportedSentences(patch.summary, sentence => allowsSummary(sentence, input.title));
      if (verified) patch.summary = verified;
      else delete patch.summary;
    }
    if (patch.subjectiveExperience && !allows(patch.subjectiveExperience, input.title)) delete patch.subjectiveExperience;
    return patch;
  }
  return { allows, allowsSummary, fields };
}
