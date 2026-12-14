import type Database from "better-sqlite3";
import type { StageTransitionRule } from "../../domain/stage-card.js";

export interface StageEvidenceMessage {
  message_id: string;
  sender: "user" | "assistant";
  channel: "scene" | "phone";
  content: string;
  sequence: number;
  created_at: string;
  story_time?: string | null;
  round_key: string;
}

export interface StageEvidenceRule extends StageTransitionRule {
  ruleId: string;
  targetTitle: string;
}

const segmenter = new Intl.Segmenter(["zh", "en"], { granularity: "word" });
const genericWords = new Set([
  "用户", "玩家", "角色", "双方", "对方", "自己", "我们", "他们", "她们", "已经", "发生",
  "他的", "她的", "你的", "我的", "两人", "你们", "彼此", "相互", "后的",
  "完成", "达成", "成功", "实际", "确认", "需要", "必须", "进行", "情况", "行为", "互动", "进入", "到达",
  "阶段", "条件", "阶段卡", "不是", "只有", "一次", "多次", "重复", "真正", "只是", "这次", "等到",
  "the", "with", "and", "that", "must", "user", "player", "character", "after", "before",
  "actually", "then", "this", "stage", "have", "has", "happened", "completed",
]);
const ordinaryActions = new Set(["开始", "离开", "回来", "觉得", "知道", "看到", "告诉", "表示", "喜欢", "收到"]);

// 关系变化常写成记住偏好、分担、回应等实际行动，未必出现规则中的抽象词。
const rapport = /默契|熟稔|生疏|亲近|亲密|依恋|信赖|信任|交心|敞开心扉|相互依靠|\b(?:rapport|trust|bond|closeness)\b/iu;
const affectionateContact = /亲昵|亲密(?:接触|举动|试探)|牵手|拥抱|相拥|依偎|相互搀扶/u;
const contactCue = /抱(?:住|紧|着)?(?:你|我)(?!的)|(?:抱(?:抱|一会儿?|一下)|(?:牵|拉|握)(?:着|起|住|一?会儿?|了)?(?:你|我)?的?手)(?=[吧吗了呀啊]|[^\p{L}\p{N}]|$)|十指相扣|(?:张开|伸开|敞开)(?:了|着)?(?:双臂|怀抱|双手|手臂|手)(?:等|迎|朝|向|示意)|靠在(?:你|我)的?(?:肩|怀)/u;
const consideration = /照拂|照顾|关照|体贴|关心|体谅|照料|陪伴|替(?!我).{1,10}(?:挡|留|端|拿|准备|备好|撑伞|盖上)|留.{0,8}(?:灯|位子|座位|热茶|热饭|食物)|(?:披|裹|递|端|盖).{0,8}(?:外套|大衣|被子|毛毯|暖手|热水|热茶)|(?:外套|大衣|被子|毛毯).{0,8}(?:披|裹|盖)|怕.{1,8}(?:冷|饿|累)|(?:送|带).{0,8}(?:药|饭)|\b(?:look(?:ed)? after|care(?:d)? for|comfort(?:ed)?)\b/iu;
const mutualCare = /记(?:得|着)你.{0,8}(?:爱|喜欢|习惯|怕|讨厌|不吃|不喝)|照旧|老规矩|还是你最?(?:爱|喜欢|习惯)|换我来|你来定.{0,6}我听你的|不用?(?:着?急|催你).{0,8}(?:慢慢|等你)|(?:不想|没|别|不去)打扰你|(?:不用|什么都没)说.{0,8}(?:就懂|就知道)|\b(?:your usual|i remember you|my turn to|as we always do)\b/iu;

function mentionsConfession(value: string): boolean {
  // 区分“喜欢你”和“喜欢你的作品”，保留带持续时间的表态。
  return /表白|告白|示爱|倾诉爱意|心意相通|心上人|恋爱关系/u.test(value) ||
    /(?:喜欢|爱上|我爱)你(?:[了啊呀呢哦]|[^\p{L}]|$|(?:已经|有|都)?(?:很久|好久|[一二三四五六七八九十百多半两几\d]+个?[天月年]))/u.test(value) ||
    /(?:跟|和)我交往|想和.{0,8}(?:在一起|交往)|(?:做|当|成为)我的?(?:男朋友|女朋友|恋人|爱人)/u.test(value) ||
    /(?:(?:跟|和)我|我们|咱们)(?:就|正式)?在一起(?:[吗吧了]|[^\p{L}]|$)|在一起吧/u.test(value) ||
    /\b(?:confess(?:ed)? (?:my |his |her |their )?feelings|declare(?:d)? (?:my |his |her |their )?love|i love you|be my (?:boyfriend|girlfriend|partner))\b/iu.test(value);
}

// 按常见动作和对象归并表达。局部命中只负责送审，原义和事件真伪由复核确定。
const relatedTerms = [
  /交(?:还|给|付|出|回|上|到)|递(?:过去|过来|给|出|上|到|了)|呈(?:交|上)|归还|移交|缴回|交接|放进|塞进|投进|投到|推到.{0,12}(?:面前|那边)|送到.{0,12}(?:手里|手上)|\b(?:hand(?:ed)? over|pass(?:ed)?|deliver(?:ed|y)?|return(?:ed)?)\b/iu,
  /信封|封套|信袋|牛皮纸袋|\b(?:envelope|mailer)\b/iu,
  /票(?:据|券|根|码|号)|(?:入场|通行|车|纸|门|凭)票|[两几各双一二三四五六七八九十\d]张票|另一张.{0,12}(?:甲|乙|号)|\b(?:tickets?|vouchers?|stubs?)\b/iu,
  consideration,
  /信任|托付|信赖|交心|敞开.{0,3}心|放心把|心里话|袒露|吐露|秘密只.{0,3}告诉|\b(?:confid(?:e|ed|ence)|trust(?:ed)?|open(?:ed)? up)\b/iu,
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

function evidenceScore(value: string, condition: string, evidence = stageEvidenceTerms(value)): number {
  const text = value.normalize("NFKC").toLowerCase().replaceAll("_", " ");
  const trigger = condition.normalize("NFKC").toLowerCase();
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
  if (mentionsConfession(trigger) && mentionsConfession(text)) score += 3;
  // 只对明确涉及亲昵接触的条件召回邀请或回应。邀请、拒绝、实际接触仍由复核器区分。
  if (affectionateContact.test(trigger) && contactCue.test(text)) score += 3;
  if (rapport.test(trigger) && (consideration.test(text) || mutualCare.test(text))) {
    score += 3;
  } else if (consideration.test(trigger) && mutualCare.test(text)) {
    score += 3;
  }
  return score;
}

export function isRelevantStageEvidence(value: string, rule: StageTransitionRule): boolean {
  return evidenceScore(value, rule.trigger) >= 3;
}

export function isCumulativeRelationship(trigger: string): boolean {
  return (rapport.test(trigger) || consideration.test(trigger) || affectionateContact.test(trigger)) &&
    /持续|相处|逐渐|日常|多次|多日|长期|反复|日久|积累|渐渐|一段时间|\b(?:gradually|repeatedly|over time)\b/iu.test(trigger);
}

export function selectEarlierStageEvidence(
  rounds: StageEvidenceMessage[][],
  rules: readonly StageEvidenceRule[],
  proposalEvidence: string | undefined,
  count: number,
  stageEnteredAfterSequence = 0,
): StageEvidenceMessage[][] {
  const cumulative = rules.some(({ trigger }) => isCumulativeRelationship(trigger));
  const scored = rounds.map((messages, index) => {
    const original = messages.map((message) => message.content).join("\n");
    // 同轮原话只分词一次，供所有正反条件与提名依据共用。
    const terms = stageEvidenceTerms(original);
    const score = (value: string | undefined) => value ? evidenceScore(original, value, terms) : 0;
    const trigger = Math.max(...rules.map((rule) => score(rule.trigger)));
    const exclude = Math.max(...rules.map((rule) => score(rule.exclude)));
    const storyTime = messages.find(({ story_time }) => story_time)?.story_time;
    return {
      index, trigger, exclude,
      score: Math.max(trigger + score(proposalEvidence), exclude),
      current: messages.some(({ sequence, sender }) => sequence > stageEnteredAfterSequence && sender === "user"),
      date: storyTime?.match(/^.*?(?:月.{1,3}日|第.{1,4}天|\d{4}-\d{2}-\d{2})/u)?.[0] ??
        storyTime ?? messages[0]?.created_at.slice(0, 10),
    };
  });
  const ranked = scored
    .filter((round) => round.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index);
  const selected = new Set<number>();
  // 新近连续重复的正向描述不能占满回溯窗口，给单独出现的排除事实留一个位置。
  const exclusion = ranked.filter((item) => item.exclude >= 3 && item.exclude > item.trigger)
    .sort((a, b) => b.exclude - a.exclude || b.index - a.index)[0];
  if (exclusion) selected.add(exclusion.index);
  if (cumulative) {
    // 一段关系的变化要能看到前后差异，避免最近同一天的多段转述挤掉更早的互动。
    const dates = new Set<string>();
    for (const item of ranked) {
      if (!item.current || !item.date || dates.has(item.date)) continue;
      selected.add(item.index);
      dates.add(item.date);
    }
  }
  for (const { index } of ranked) selected.add(index);
  if (cumulative && selected.size < count) {
    // 早期日常相处未必命中抽象条件，用剩余位置补本阶段最早和中段的双向原话。
    const interactions = scored.filter(({ index, current }) => current && rounds[index]!.some(({ sender }) => sender === "assistant"));
    for (const item of [interactions[0], interactions[Math.floor(interactions.length / 2)], interactions.at(-1)]) {
      if (item) selected.add(item.index);
    }
  }
  return [...selected].slice(0, count).sort((a, b) => a - b).map((index) => rounds[index]!);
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
            CASE WHEN json_extract(s.snapshot_json, '$.timeAndScene.clockMode') = 'story'
                 THEN nullif(CAST(json_extract(s.snapshot_json, '$.timeAndScene.storyTime') AS TEXT), '') END AS story_time,
            eligible.sequence, eligible.round_key
       FROM eligible JOIN latest_rounds USING (round_key)
       JOIN messages m ON m.message_id = eligible.message_id
       LEFT JOIN message_scene_snapshots s ON s.message_id = m.message_id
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
