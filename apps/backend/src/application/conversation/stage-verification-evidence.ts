import type Database from "better-sqlite3";
import type { StageTransitionRule } from "../../domain/stage-card.js";

export interface StageEvidenceMessage {
  message_id: string;
  sender: "user" | "assistant";
  channel: "scene" | "phone";
  content: string;
  sequence: number;
  created_at: string;
  round_key: string;
}

export interface StageEvidenceRule extends StageTransitionRule {
  ruleId: string;
  targetTitle: string;
}

const segmenter = new Intl.Segmenter(["zh", "en"], { granularity: "word" });
const genericWords = new Set([
  "用户", "玩家", "角色", "双方", "对方", "自己", "我们", "他们", "她们", "已经", "发生",
  "完成", "达成", "成功", "实际", "确认", "需要", "必须", "进行", "情况", "行为", "互动", "进入", "到达",
  "阶段", "条件", "阶段卡", "不是", "只有", "一次", "多次", "重复", "真正", "只是", "这次", "等到",
  "the", "with", "and", "that", "must", "user", "player", "character", "after", "before",
  "actually", "then", "this", "stage", "have", "has", "happened", "completed",
]);
const ordinaryActions = new Set(["开始", "离开", "回来", "觉得", "知道", "看到", "告诉", "表示", "喜欢", "收到"]);

// 按常见动作和对象归并表达。局部命中只负责送审，原义和事件真伪由复核确定。
const relatedTerms = [
  /交(?:还|给|付|出|回|上|到)|递(?:过去|过来|给|出|上|到|了)|呈(?:交|上)|归还|移交|缴回|交接|放进|塞进|投进|投到|推到.{0,12}(?:面前|那边)|送到.{0,12}(?:手里|手上)|\b(?:hand(?:ed)? over|pass(?:ed)?|deliver(?:ed|y)?|return(?:ed)?)\b/iu,
  /信封|封套|信袋|牛皮纸袋|\b(?:envelope|mailer)\b/iu,
  /票(?:据|券|根|码|号)|(?:入场|通行|车|纸|门|凭)票|[两几各双一二三四五六七八九十\d]张票|另一张.{0,12}(?:甲|乙|号)|\b(?:tickets?|vouchers?|stubs?)\b/iu,
  /照拂|照顾|关照|体贴|关心|体谅|照料|陪伴|替.{1,10}(?:挡|留|端|拿|准备|备好|撑伞|盖上)|留.{0,8}(?:灯|位子|座位|热茶|热饭|食物)|(?:披|裹|递|端|盖).{0,8}(?:外套|大衣|被子|毛毯|暖手|热水|热茶)|(?:外套|大衣|被子|毛毯).{0,8}(?:披|裹|盖)|怕.{1,8}(?:冷|饿|累)|(?:送|带).{0,8}(?:药|饭)|\b(?:look(?:ed)? after|care(?:d)? for|comfort(?:ed)?)\b/iu,
  /信任|托付|信赖|交心|敞开.{0,3}心|放心把|心里话|袒露|吐露|秘密只.{0,3}告诉|\b(?:confid(?:e|ed|ence)|trust(?:ed)?|open(?:ed)? up)\b/iu,
  /表白|告白|示爱|倾诉爱意|心意相通|心上人|想和.{0,8}(?:在一起|交往)|\b(?:confess(?:ed)? (?:my |his |her |their )?feelings|declare(?:d)? (?:my |his |her |their )?love)\b/iu,
  /道歉|认错|歉意|对不起|赔不是|\b(?:apolog(?:y|ize|ise|ized|ised)|sorry)\b/iu,
  /和解|原谅|冰释|重归于好|不再怪|既往不咎|\b(?:reconcil(?:e|ed|iation)|forgiv(?:e|en|eness))\b/iu,
  /拥抱|抱住|抱在怀里|搂住|揽入怀|\b(?:hugg?(?:ed)?|embrac(?:e|ed))\b/iu,
  /攻陷|拿下|攻克|占领|破城|夺取|沦陷|夺下|\b(?:conquer(?:ed)?|captur(?:e|ed)|seiz(?:e|ed))\b/iu,
  /解锁|打开|揭开|开启|解除封印|解除锁定|\b(?:unlock(?:ed)?|open(?:ed)?)\b/iu,
  /计时|倒计时|计时器|定时(?:器|钟)|掐表|\b(?:timer|countdown|stopwatch)\b/iu,
];

export function stageEvidenceTerms(value: string): Set<string> {
  const words = new Set<string>();
  const text = value.normalize("NFKC").toLowerCase().replaceAll("_", " ");
  let previousHan = "";
  for (const segment of segmenter.segment(text)) {
    const word = segment.segment;
    const singleHan = segment.isWordLike && /^\p{Script=Han}$/u.test(word);
    if (singleHan && previousHan) words.add(previousHan + word);
    previousHan = singleHan ? word : "";
    if (segment.isWordLike && word.length >= 2 && !genericWords.has(word) &&
        !ordinaryActions.has(word) && /\p{Letter}/u.test(word)) words.add(word);
  }
  return words;
}

function evidenceScore(value: string, condition: string): number {
  const text = value.normalize("NFKC").toLowerCase().replaceAll("_", " ");
  const trigger = condition.normalize("NFKC").toLowerCase();
  const evidence = stageEvidenceTerms(text);
  const triggerTerms = stageEvidenceTerms(trigger);
  let score = 0;
  for (const term of triggerTerms) {
    const singleAnchor = triggerTerms.size === 1 && /^\p{Script=Han}+$/u.test(term);
    if (evidence.has(term) || (singleAnchor && text.includes(term))) {
      score += term.length >= 3 || triggerTerms.size === 1 ? 3 : 2;
    }
  }
  for (const group of relatedTerms) {
    if (group.test(trigger) && group.test(text)) score += 3;
  }
  return score;
}

export function isRelevantStageEvidence(value: string, rule: StageTransitionRule): boolean {
  return evidenceScore(value, rule.trigger) >= 3;
}

export function selectEarlierStageEvidence(
  rounds: StageEvidenceMessage[][],
  rules: readonly StageEvidenceRule[],
  proposalEvidence: string | undefined,
  count: number,
): StageEvidenceMessage[][] {
  const scored = rounds.map((messages, index) => {
    const original = messages.map((message) => message.content).join("\n");
    const score = Math.max(...rules.map((rule) => evidenceScore(original, rule.trigger)));
    return {
      index,
      score: score + (proposalEvidence ? evidenceScore(original, proposalEvidence) : 0),
    };
  });
  return scored
    .filter((round) => round.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, count)
    .sort((a, b) => a.index - b.index)
    .map(({ index }) => rounds[index]!);
}

export function collectStageEvidenceRounds(
  db: Database.Database,
  windowId: string,
  throughSequence: number,
  maxRounds: number,
): StageEvidenceMessage[][] {
  const rows = db.prepare(
    `WITH eligible AS (
       SELECT message_id, sequence,
              COALESCE(processed_by_execution_id, execution_id, message_id) AS round_key
         FROM messages
        WHERE window_id = ? AND deleted_at IS NULL AND is_opening = 0 AND sequence <= ?
          AND (sender = 'user' OR (status IN ('completed', 'interrupted', 'receipt_delivered') AND content <> ''))
     ), latest_rounds AS (
       SELECT round_key, MAX(sequence) AS last_sequence
         FROM eligible GROUP BY round_key ORDER BY last_sequence DESC LIMIT ?
     )
     SELECT m.message_id, m.sender, m.channel, m.content, m.created_at,
            eligible.sequence, eligible.round_key
       FROM eligible JOIN latest_rounds USING (round_key)
       JOIN messages m ON m.message_id = eligible.message_id
      ORDER BY last_sequence ASC, eligible.sequence ASC`,
  ).all(windowId, throughSequence, maxRounds) as StageEvidenceMessage[];
  const rounds = new Map<string, StageEvidenceMessage[]>();
  for (const row of rows) {
    const round = rounds.get(row.round_key) ?? [];
    round.push(row);
    rounds.set(row.round_key, round);
  }
  return [...rounds.values()];
}

export function readConfirmedReceipts(
  db: Database.Database,
  executionIds: readonly string[],
  backgroundCallIds: readonly string[] = [],
): Array<{ id: string; tool: string; at: string; value: string; reportOnly?: true }> {
  const rows = db.prepare(
    `SELECT c.tool_call_id AS id, c.tool_name AS tool, c.effect, COALESCE(r.reconciled_at, r.saved_at) AS at,
            CASE WHEN r.previous_status = 'unknown' THEN proof.adapted_result_json ELSE r.adapted_result_json END AS value
       FROM tool_calls c JOIN tool_results r USING (tool_call_id)
       LEFT JOIN tool_calls checker ON checker.tool_call_id = r.reconciled_by_call_id AND checker.task_id = c.task_id
         AND checker.effect = 'read' AND checker.status = 'success' AND checker.rowid > c.rowid
       LEFT JOIN tool_results proof ON proof.tool_call_id = checker.tool_call_id AND proof.status = 'success'
      WHERE (c.execution_id IN (SELECT value FROM json_each(?)) OR c.tool_call_id IN (SELECT value FROM json_each(?)))
        AND c.status = 'success' AND r.status = 'success' AND r.adapted_result_json IS NOT NULL
        AND (r.previous_status IS NOT 'unknown' OR proof.adapted_result_json IS NOT NULL)
        AND c.effect <> 'read'
        AND (c.tool_name GLOB 'mcp_*' OR c.tool_name GLOB 'ext_*' OR c.tool_name IN ('skill_run', 'deliver_file'))
      ORDER BY at DESC, r.rowid DESC LIMIT 12`,
  ).all(JSON.stringify(executionIds), JSON.stringify(backgroundCallIds)) as Array<{
    id: string; tool: string; at: string; value: string; effect: "read" | "action" | "unknown";
  }>;
  return rows.flatMap((row) => {
    // transport success 只表示调用正常返回，读取材料、未知结果或执行计划都不构成履约证据。
    const toolName = row.tool.replace(/([a-z])([A-Z])/g, "$1_$2");
    if (row.effect === "unknown" &&
        /(?:^|[_-])(?:read|lookup|query|search|get|list|inspect|find|preview|check|fetch)(?:[_-]|$)/i.test(toolName)) return [];
    const parse = (value: string): unknown => {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        return null;
      }
    };
    const parsed = parse(row.value);
    const structured = typeof parsed === "string"
      ? parse(parsed) ?? parse(parsed.trim().split("\n").at(-1) ?? "")
      : parsed;
    if (row.tool === "deliver_file" && structured && typeof structured === "object") {
      const file = structured as Record<string, unknown>;
      if (typeof file.fileName === "string" || typeof file.name === "string") {
        return [{ ...row, value: JSON.stringify({ status: "delivered", fileName: file.fileName ?? file.name }) }];
      }
    }
    const payload = structured && typeof structured === "object" && "exitCode" in structured
      ? ("stdout" in structured && structured.exitCode === 0 && typeof structured.stdout === "string" ? parse(structured.stdout) : null)
      : structured;
    if (payload === null && row.effect === "action" && row.tool.startsWith("mcp_") && typeof parsed === "string" &&
        /已(?:完成|执行|启用|开始|发送|送达|创建|保存|写入|更新|取消)|\b(?:completed|executed|started|delivered|sent|created|saved|written|updated|cancelled|canceled)\b/iu.test(parsed) &&
        !/失败|错误|待确认|未(?:执行|完成|开始|收到)|尚未|如果|计划|未知|等待|处理中|\b(?:pending|unknown|not|failed|error|will|would|estimated)\b/iu.test(parsed)) {
      return [{ ...row, value: parsed.slice(0, 900), reportOnly: true as const }];
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
    const receipt = payload as Record<string, unknown>;
    if (typeof receipt.action === "string" &&
        /^(?:read|lookup|query|search|get|list|inspect|find|preview|check|fetch)\b/i.test(receipt.action)) return [];
    if (receipt.completed !== true && !(typeof receipt.status === "string" &&
        /^(?:completed|created|started|delivered|sent|written|saved|canceled|cancelled|deleted|updated|applied|executed)$/i.test(receipt.status))) return [];
    return [{ ...row, value: JSON.stringify(receipt).slice(0, 900) }];
  });
}

/** 背景工具的回执属于原执行，后续现场回复只读取本次同任务结算的新结果。 */
export function readBackgroundStageReceiptIds(
  db: Database.Database,
  input: { executionId: string; windowId: string; after: string | null; through: string },
): string[] {
  return (db.prepare(
    `SELECT DISTINCT c.tool_call_id AS id
       FROM execution_tasks link JOIN executions next ON next.execution_id = link.execution_id
       JOIN tool_calls c USING (task_id)
       JOIN executions origin ON origin.execution_id = c.execution_id
       JOIN tool_results r USING (tool_call_id)
      WHERE link.execution_id = @executionId AND link.relation = 'continues' AND next.trigger_type = 'tool_result'
        AND origin.role_id = next.role_id AND origin.window_id = @windowId AND origin.execution_id <> link.execution_id
        AND r.status = 'success' AND (@after IS NULL OR COALESCE(r.reconciled_at, r.saved_at) > @after)
        AND COALESCE(r.reconciled_at, r.saved_at) <= @through
        AND EXISTS (SELECT 1 FROM tool_call_mode_events mode WHERE mode.tool_call_id = c.tool_call_id
          AND mode.mode = 'background')`,
  ).all(input) as Array<{ id: string }>).map(({ id }) => id);
}
