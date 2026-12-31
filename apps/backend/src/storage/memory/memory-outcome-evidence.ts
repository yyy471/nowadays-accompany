import type Database from "better-sqlite3";
import { assertedCompletions, supportsCompletion, type OutcomeSource } from "../../domain/action-outcome.js";
import { relationshipConclusion } from "../../domain/dialogue-excerpt.js";
import type { MemoryEventPatch } from "../../domain/memory.js";
import { groundEventAttributions, supportsPlayerFact } from "../../domain/memory-fact.js";
import { summarySupported, supportedSentences } from "../../domain/summary-evidence.js";
import { interactionRanges, interactionSources } from "./interaction-evidence.js";
import type { NextSegment } from "./memory-store-types.js";

/** 同一条候选的多个字段按需共享原件。不要借用同批次其他事件或其他窗口的回执。 */
export function outcomeEvidence(
  db: Database.Database, roleId: string, evidenceIds: readonly string[], eventIds: readonly string[] = [],
  segments?: readonly NextSegment[],
) {
  let sources: OutcomeSource[] | undefined;
  let conversation: ReturnType<typeof interactionSources> | undefined;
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
  function participants() {
    if (!conversation) {
      const prior = eventIds.length ? db.prepare(`SELECT evidence_id FROM memory_event_sources
        WHERE event_id IN (SELECT value FROM json_each(?))`).pluck().all(JSON.stringify(eventIds)) as string[] : [];
      conversation = interactionSources(db, roleId, [...evidenceIds, ...prior]);
    }
    return conversation;
  }
  function account(s: ReturnType<typeof participants>[number]): OutcomeSource {
    return { kind: "message", content: s.content, status: "completed", deliveredAttachment: 0,
      speaker: s.actorId === "player" ? "user" : s.actorId === roleId ? "assistant" : null };
  }
  function allows(text: string, topic = "") {
    const clauses = assertedCompletions(text, topic);
    if (!clauses.length) return true;
    // 群聊只有在场原件。没有直聊记录或工具回执时，仍要核对实际发言人和行动，不能凭空放行。
    const rows = originals();
    return clauses.every(clause => rows.some(source => supportsCompletion(clause, topic, source)) ||
      participants().some(s => s.scopeKey.startsWith("room:") && supportsCompletion(clause, topic, account(s))));
  }
  // 见证者不能代替说话人，一条原件要能同时证明归属和所称的结果。
  function supportsPlayer(claim: string) {
    return participants().some(s => {
      if (s.actorId !== "player") return false;
      const ranges = interactionRanges(s, evidenceIds.includes(s.evidenceId) ? segments : undefined);
      return supportsPlayerFact(s.content, claim, ranges, s.channel) && assertedCompletions(claim).every(clause =>
        supportsCompletion(clause, "", account(s)));
    });
  }
  // 关系判断只作可核实的单方陈述。整句比对保留限制和转折，不能从两份互相矛盾的原件拼成共同立场。
  function supportsPosition(text: string, subjectId?: string) {
    if (!relationshipConclusion(text)) return true;
    const match = /^(用户|玩家|角色)(说|表示|自述)?[：:]?\s*/u.exec(text);
    const speaker = match ? (match[1] === "角色" ? roleId : "player") : subjectId;
    if (!speaker || (subjectId && subjectId !== speaker)) return false;
    const plain = (line: string) => line.trim().replace(/^[“「『"]/u, "").replace(/[。！!」”』"]+$/u, "");
    const detail = plain(text.slice(match?.[0].length ?? 0));
    if (!detail || /[?？]/u.test(detail)) return false;
    return participants().some(s => {
      if (s.actorId !== speaker) return false;
      const ranges = interactionRanges(s, evidenceIds.includes(s.evidenceId) ? segments : undefined);
      if (!ranges.some(range => range.fromChar === 0 && range.toChar === Array.from(s.content).length)) return false;
      const line = plain(s.content);
      if (match?.[2]) return line === detail;
      return /^我(?!们)/u.test(line) && (line === detail || line.slice(1) === detail);
    });
  }
  function allowsSummary(text: string, topic = "") {
    if (!allows(text, topic) || !supportsPosition(text) || groundEventAttributions(text, supportsPlayer) !== text) return false;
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
    if (patch.summary) {
      const filtered = groundEventAttributions(patch.summary, supportsPlayer);
      const verified = allowsSummary(filtered, input.title) ? filtered :
        supportedSentences(filtered, sentence => allowsSummary(sentence, input.title));
      if (verified) patch.summary = verified;
      else delete patch.summary;
    }
    // 反思仍可保留当时的误会和本人的感受。换到主观栏的双向断言不能替另一方确认。
    if (patch.subjectiveExperience) {
      const feeling = supportedSentences(patch.subjectiveExperience, line =>
        allows(line, input.title) && (!/^\s*(?:双方|二人|两人|彼此|我们|用户|玩家|角色)/u.test(line) || supportsPosition(line)));
      if (feeling) patch.subjectiveExperience = feeling;
      else delete patch.subjectiveExperience;
    }
    if (patch.tags) {
      patch.tags = Object.fromEntries(Object.entries(patch.tags).flatMap(([key, values]) => {
        const valid = values?.filter(value => supportsPosition(value));
        return values?.length && !valid?.length ? [] : [[key, valid]];
      }));
    }
    // 新记录只有关系推断时沿用明确的发言归属，不把关系写成有待完成的任务。修订仍保留原字段。
    if (!eventIds.length && relationshipConclusion([input.title, input.summary].join("\n"))) {
      patch.title ??= "当时的交谈";
      patch.summary ??= "各自的说法以当时的原话为准。";
    }
    return patch;
  }
  return { allows, allowsSummary, fields, supportsPlayer, supportsPosition };
}
