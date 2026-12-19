import type { StageTransitionRule } from "../../../../domain/stage-card.js";

export interface StageEvidenceMessage {
  message_id: string;
  sender: "user" | "assistant";
  status?: string;
  channel: "scene" | "phone";
  content: string;
  sequence: number;
  created_at: string;
  story_time?: string | null;
  round_key: string;
  /** 有省略时只允许在实际送审的原文半开区间内定位。 */
  visibleRanges?: readonly (readonly [number, number])[];
}

export interface StageEvidenceRule extends StageTransitionRule {
  ruleId: string;
  targetTitle: string;
  backEdge?: boolean;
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
const ordinaryActions = new Set(["开始", "离开", "回来", "觉得", "知道", "看到", "告诉", "表示", "收到"]);
const connective = /[你我他她它的了着过已未不后再且并与或和在由将把为于一二两三四五六七八九十百千万第]/u;

export function stageEvidenceTerms(value: string, bridgeBoundaries = true): Set<string> {
  const words = new Set<string>();
  const text = value.normalize("NFKC").toLowerCase().replaceAll("_", " ");
  let previousHan = "";
  for (const segment of segmenter.segment(text)) {
    const word = segment.segment;
    const han = segment.isWordLike && /^\p{Script=Han}+$/u.test(word);
    const meaningful = !genericWords.has(word) && !ordinaryActions.has(word);
    // 分词器可能把“签收回执”拆成“签 / 收回 / 执”。只在落单字旁补两字锚，避免所有字串交叉配对。
    if (han && previousHan && (word.length === 1 || previousHan.length === 1)) {
      const pair = previousHan.slice(-1) + word[0];
      if (bridgeBoundaries ? meaningful && !connective.test(pair) && !genericWords.has(pair) :
        word.length === 1 && previousHan.length === 1) words.add(pair);
    }
    previousHan = han && meaningful ? word : "";
    if (segment.isWordLike && word.length >= 2 && meaningful && /\p{Letter}/u.test(word)) words.add(word);
  }
  return words;
}

// 仅用于明确说“刚才”的回指。原句未逐字重现类别时，作者短语的相邻两个
// 独立词须分别落在撤回指称和上一句里。单个重合字、近义词都不能单独推断撤销。
export function referencesEarlierStageTopic(trigger: string, subject: string, prior: string) {
  if (!/^\p{Script=Han}+$/u.test(subject) || [...segmenter.segment(subject)].length !== 1) return false;
  const terms = [...segmenter.segment(trigger)];
  return terms.some(({ segment }, i) => {
    const next = terms[i + 1]?.segment;
    if (!next || !/^\p{Script=Han}$/u.test(segment) || !/^\p{Script=Han}+$/u.test(next)) return false;
    if (connective.test(segment + next)) return false;
    return subject.endsWith(segment) && prior.includes(next);
  });
}

// 只从本卡条件提取可检索的内容。次数、时长、代词不独立证明命中某条边。
const quantity = /^(?:第?[零一二两三四五六七八九十百千万几多\d]+(?:次|遍|回|天|日|周|个月|年|轮)|once|twice|times?|days?|weeks?|one|two|three|four|five|six|seven|eight|nine|ten)$/iu;
const cumulative = /持续|逐渐|多次|多日|长期|反复|连续|累计|积累|渐渐|一段时间|[两二三四五六七八九十百千万\d]+(?:次|遍|回|天|日|周|个月|年|轮)|\b(?:gradually|repeatedly|over time|consecutive|twice|times)\b/iu;
const negation = /并未|没有|尚未|从未|没发生|误会|撤回|撤销|只是|不是|否认|更正|作废|\b(?:not|never|withdrawn|revoked|cancelled)\b/iu;

// 只有条件涉及当事人互动、决策或渐变时，才在无共词的情况下回收面向对方的行为。
// 这里识别表达结构，不猜测具体行为的含义、意愿或是否发生。
const interaction = /双方|彼此|互相|相互|两人|共同|互动|逐渐|渐渐|\b(?:both|each other|mutual|gradually)\b/iu;
const mutual = /两人|二人|双方|彼此|互相|相互|共同|你我|\b(?:both|each other|mutual|together)\b/iu;
const response = /同意|接受|拒绝|答应|回应|\b(?:agrees?|accepts?|refuses?|responds?)\b/iu;
// “分别作答”没有规定回答的方向，不能把拒绝一概视作未作答。明确要求肯定或否定时仍看原条件。
const stance = /表态|答复|作答|回答|回应|意见|看法|\b(?:repl(?:y|ies)|answers?|responds?|responses?)\b/iu;
const directedStance = /同意|接受|拒绝|答应|愿意|肯定|否定|赞成|反对|支持|许可|批准|\b(?:yes|no|positive|negative|agrees?|accepts?|refuses?|declines?|approves?|consents?)\b/iu;
const inPerson = /当面|当场|亲手|\b(?:in person|face to face)\b/iu;
const directed = /我(?!们|的)\p{Script=Han}{1,12}你(?!们|的)|你(?!们|的)\p{Script=Han}{1,12}我(?!们|的)|(?:换|轮到|由)[我你]来|\b(?:i\b.{1,48}\byou|you\b.{1,48}\bme|my turn to)\b/iu;
const invitation = /(?:能否?|可以|可否|愿意)\p{Script=Han}{1,8}[你我](?!的)\p{Script=Han}{0,8}(?:吗|吧|[？?])|\b(?:can|could|may|would) (?:i|you)\b.{1,40}\b(?:me|you)\b/iu;
const asking = /(?:想|要|请)?问[你我]|告诉我|你觉得|什么|怎么|怎样|如何|哪[儿里个]|多少|为什么|\b(?:what|where|when|why|how|ask|tell me)\b/iu;
const followUp = /(?:第?[一二两三四五六七八九十百千万\d]+(?:次|回|遍|轮)|这次|刚才|这件事|那个|上一|同意|答应|拒绝|完成|确认|办好|做完|通过|结束|[好完成]了(?:[。！…]|$))|\b(?:done|finished|agreed|accepted|declined|approved|again|twice|times)\b/iu;

function hasInteraction(value: string, allowInvitation: boolean): boolean {
  // 双人代词可能只出现在问句里。分句后区分询问和邀请，保留引用部分供复核辨别真伪。
  return (value.match(/[^，。；！、,“”"!?？\n]+[?？]?/gu) ?? []).some((clause) =>
    !asking.test(clause) && (invitation.test(clause)
      ? allowInvitation
      : !/[吗呢?？]\s*$/u.test(clause) && directed.test(clause)));
}

/** 仅用于在同阶段的临近累计事项后继续送审。两人均有新的行动叙述时，允许换词。 */
function pairedUpdate(fresh: readonly StageEvidenceMessage[]): boolean {
  const action = /(?:^|[，。！；、\n“「『"*])\s*(?:我|[他她])[^，。！？?；\n]{1,28}(?:了|过|完)|\b(?:i|we|she|he) (?:have |has |just )?[\p{L}]+ed\b/iu;
  const users = new Set(fresh.filter(turn => turn.sender === "user" && turn.channel === "scene" &&
    action.test(turn.content) && !/[吗呢?？]\s*$/u.test(turn.content)).map(turn => turn.round_key));
  return users.size > 0 && fresh.some(turn => turn.sender === "assistant" && users.has(turn.round_key) &&
    turn.channel === "scene" && (!turn.status || turn.status === "completed") && action.test(turn.content));
}

function roleResponses(turn: StageEvidenceMessage) {
  if (turn.sender !== "assistant" || turn.channel !== "scene" || (turn.status && turn.status !== "completed")) return 0;
  return turn.content.split(/[。！？!?；;\n]+/u)
    .filter(clause => response.test(clause) || directedStance.test(clause)).length;
}

function hasInPersonAction(turn: StageEvidenceMessage): boolean {
  return turn.channel === "scene" && /把|将|了|着|过|\b(?:did|have|had)\b/iu.test(turn.content) &&
    hasInteraction(turn.content, false);
}

function anchors(condition: string | undefined): string[] {
  if (!condition) return [];
  const terms = [...stageEvidenceTerms(condition)].filter((term) => !quantity.test(term) && term !== "char");
  if (!terms.length) {
    // 短句可能全由代词和常用动词组成。保留原句与主语，不能仅因分词后为空就屏蔽整条规则。
    const phrase = condition.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    return phrase.length >= 2 && !quantity.test(phrase) && !genericWords.has(phrase) ? [phrase] : [];
  }
  const content = terms.filter((term) => !/^(?:独立|通过|获得|当面|同意|接受|知情|亲自|持续|逐渐|反复|连续|累计|长期|自行|双方|to|in|for|of|by|is|are|an|on|or|at|from|when|only)$/u.test(term));
  return content.length ? content : terms;
}

function compileRule(rule: StageEvidenceRule) {
  const trigger = anchors(rule.trigger);
  const positive = new Set(trigger);
  const exclude = anchors(rule.exclude).filter((term) => !positive.has(term));
  const involvesUser = rule.actorScope ? rule.actorScope !== "role" : /用户|玩家|主角|\b(?:user|player|protagonist)\b/iu.test(rule.trigger);
  const involvesRole = rule.actorScope ? rule.actorScope !== "user" : /角色|\b(?:char|character)\b/iu.test(rule.trigger);
  // 自然语言只作为召回提示；精确计数和身份约束由作者的显式字段及逐条件证词给出。
  const gradual = rule.evidenceMode === "progressive" || (rule.minimumDistinctEvents ?? 1) > 1 ||
    (rule.evidenceMode !== "event" && cumulative.test(rule.trigger));
  const bilateral = rule.actorScope ? rule.actorScope === "mutual" : mutual.test(rule.trigger);
  const requiresResponse = response.test(rule.trigger);
  const stanceRule = stance.test(rule.trigger);
  return {
    rule, trigger, exclude, gradual, bilateral, cumulative: gradual,
    interactive: gradual && (involvesUser || involvesRole) || bilateral || interaction.test(rule.trigger) || (involvesUser && involvesRole) || requiresResponse,
    requiresResponse, stanceRule, specifiesStance: directedStance.test(rule.trigger),
    inPerson: inPerson.test(rule.trigger),
    roleOnly: !bilateral && involvesRole && !involvesUser, involvesUser, involvesRole,
  };
}

/** 群聊只有问答同轮可举证。仅点名角色不表示要求该角色作出决定。 */
export function roomNeedsReply(rule: StageEvidenceRule): boolean {
  if (rule.actorScope) return rule.actorScope !== "user";
  const { bilateral, roleOnly } = compileRule(rule);
  return bilateral || roleOnly ||
    /(?:角色|\{\{char\}\}).{0,12}(?:接受|同意|答应|回应|拒绝|确认|(?:向|对|给)(?:玩家|用户|\{\{user\}\}))|\b(?:character|char)\s+(?:accepts?|agrees?|declines?|responds?)\b/iu.test(rule.trigger);
}

/** 召回按目标保留替代条件，采信时必须回到被裁决的那一条边。共有的动作或物品不能区分分支。 */
export function stageRuleScope(rule: StageEvidenceRule, alternatives: readonly StageEvidenceRule[]) {
  const compiled = compileRule(rule);
  const siblings = alternatives.filter(other => other.ruleId !== rule.ruleId).map(other => {
    const terms = anchors(other.trigger);
    return {
      own: compiled.trigger.filter(term => !terms.includes(term)),
      other: terms.filter(term => !compiled.trigger.includes(term)),
      shared: terms.filter(term => compiled.trigger.includes(term)),
    };
  });
  return {
    ...compiled,
    mentions: (value: string) => source(value).score(compiled.trigger) > 0,
    interaction: (value: string) => hasInteraction(value, false),
    onsite: (turn: StageEvidenceMessage) => compiled.inPerson && hasInPersonAction(turn),
    differentBranch(value: string) {
      const evidence = source(value);
      return siblings.some(({ own, other, shared }) => own.length && other.length &&
        !evidence.score(own) && (evidence.score(other) || evidence.score(shared)));
    },
  };
}

function source(content: string) {
  const text = content.normalize("NFKC").toLowerCase().replaceAll("_", " ");
  // 汉字分词在语序变化后可能不同。按完整卡内词查找，拉丁字母保留单词边界。
  const words = new Set(text.match(/[\p{L}\p{N}]+/gu));
  const compact = text.replace(/[ \t]/gu, "");
  return {
    score(terms: string[]): number {
      let score = 0;
      for (const term of terms) {
        if (/^\p{Script=Han}+$/u.test(term) ? compact.includes(term) : words.has(term)) {
          score += term.length >= 3 ? 3 : 2;
        }
      }
      return score;
    },
  };
}

interface StageCandidateInput {
  rounds: readonly StageEvidenceMessage[][];
  freshAfterSequence: number;
  stageEnteredAfterSequence: number;
  receipts: readonly { tool: string; value: string }[];
  changedLedger: string;
  nominatedTarget: string | null;
  carriedRuleIds: readonly string[];
}

/**
 * 在同阶段最近三轮内查找双方都反复提及的内容词。中文复合词可保留共同词尾，
 * 但本轮仍要有双方一致的完整词。只作召回，不能据此确认事件次数或当事人。
 */
function repeatedSubjects(turns: readonly StageEvidenceMessage[], start: number) {
  const seen = new Map<string, { user: number; assistant: number; currentUser: boolean; currentRole: boolean }>();
  for (const turn of turns) {
    if (turn.channel !== "scene" || (turn.sender === "assistant" && turn.status && turn.status !== "completed")) continue;
    for (const part of turn.content.split(/[。！？!?；;，,\n]+/u)) {
      const terms = new Set<string>();
      for (const term of stageEvidenceTerms(part)) {
        if (quantity.test(term) || (/\p{Script=Latin}/u.test(term) && term.length < 4)) continue;
        terms.add(term);
        if (/^\p{Script=Han}{2,}$/u.test(term) && !connective.test(term.at(-1)!)) terms.add(term.at(-1)!);
      }
      for (const term of terms) {
        const tally = seen.get(term) ?? { user: 0, assistant: 0, currentUser: false, currentRole: false };
        tally[turn.sender]++;
        if (turn.sequence > start) tally[turn.sender === "user" ? "currentUser" : "currentRole"] = true;
        seen.set(term, tally);
      }
    }
  }
  const suffixes = new Set<string>();
  const roleTerms = new Set<string>();
  let shared = false;
  let repeated = false;
  for (const [term, count] of seen) {
    if (count.currentRole && term.length > 1) {
      roleTerms.add(term);
      for (const c of term) {
        if (/\p{Script=Han}/u.test(c) && !connective.test(c)) roleTerms.add(c);
      }
    }
    if (term.length === 1) {
      if (count.currentUser && count.user >= 2 && count.assistant >= 1) suffixes.add(term);
    } else if (count.currentUser && count.currentRole) {
      shared = true;
      if (count.user >= 2 && count.assistant >= 2) repeated = true;
    }
  }
  return { shared, suffixes, repeated, roleTerms };
}

/** 只决定送审核对哪些出边。提名不能遮住别的分支，同目标的各条正反条件始终成对交给复核器。 */
export function selectStageEvidenceRules(
  rules: readonly StageEvidenceRule[],
  input: StageCandidateInput,
): StageEvidenceRule[] {
  const start = Math.max(input.freshAfterSequence, input.stageEnteredAfterSequence);
  const latest = input.rounds.flat().filter((turn) => turn.sequence > start);
  const fresh = latest.filter((turn) => turn.sender === "user");
  const actor = source(latest.filter((turn) => turn.sender === "assistant" && turn.channel === "scene")
    .map((turn) => turn.content).join("\n"));
  const direct = source([
    ...fresh.map((turn) => turn.content),
    ...input.receipts.map(({ tool, value }) => tool + " " + value),
  ].join("\n"));
  const ledger = source(input.changedLedger);
  const interactionCue = fresh.some(({ content }) => hasInteraction(content, false));
  const responseCue = fresh.some(({ content }) => hasInteraction(content, true));
  const actionCue = fresh.some(hasInPersonAction);
  // “这次做完了”只能承接本阶段临近的具体事项，不能从一次省略指代扩展到整段旧史。
  const preceding = ({ sequence }: StageEvidenceMessage) => sequence > input.stageEnteredAfterSequence && sequence <= start;
  const elliptical = fresh.some(({ content }) => followUp.test(content) || negation.test(content));
  const paired = !elliptical && pairedUpdate(latest);
  const continuation = elliptical || paired
    ? source(input.rounds.filter((round) => round.some(preceding)).slice(-2).flat()
      .filter(preceding).map((turn) => turn.content).join("\n"))
    : undefined;
  const recent = input.rounds.slice(-3).flat().filter(turn => turn.sequence > input.stageEnteredAfterSequence);
  let subjects: ReturnType<typeof repeatedSubjects> | undefined;
  const sameSubject = (rule: StageEvidenceRule, terms: string[]) => {
    const { shared, suffixes, repeated, roleTerms } = subjects ??= repeatedSubjects(recent, start);
    if (shared && terms.some(term => suffixes.has(term.at(-1)!))) return true;
    // 仅有一条明确的协作边时，反复出现的双方共词可以补充角色对条件的改述。
    // 没有任何卡内线索时不将反复出现的日常物件当作请求复核的依据。
    return repeated && rules.length === 1 && rule.actorScope === "mutual" &&
      (rule.minimumDistinctEvents ?? 1) > 1 && terms.some(term =>
        roleTerms.has(term) || [...term].some(c => roleTerms.has(c)));
  };
  const targets = new Set<string>();
  if (input.nominatedTarget) targets.add(input.nominatedTarget);
  for (const { rule, trigger, cumulative, interactive, bilateral, requiresResponse, stanceRule, inPerson, roleOnly } of rules.map(compileRule)) {
    if (input.carriedRuleIds.includes(rule.ruleId) ||
        direct.score(trigger) > 0 ||
        (continuation && (elliptical || (cumulative && bilateral)) && continuation.score(trigger) > 0) ||
        (cumulative && bilateral && sameSubject(rule, trigger)) ||
        ((interactive || rule.actorScope === "user") && interactionCue) ||
        (requiresResponse && responseCue) || (inPerson && actionCue) ||
        // 条件显式指向角色本人时，现场行动原文也可送审。不能拿角色自述补玩家的行动。
        (roleOnly && actor.score(trigger) > 0) ||
        // 连续表态按已发布的角色原文补送审。不能用另一方转述，不能穿过阶段入口。
        (roleOnly && cumulative && (requiresResponse || stanceRule) &&
          latest.some(turn => roleResponses(turn) > 0) && recent.reduce((n, turn) => n + roleResponses(turn), 0) >= 2) ||
        // 基调、潜台词等账本改写不能单独证明一批新经历。
        (!cumulative && ledger.score(trigger) > 0)) {
      targets.add(rule.toStageId);
    }
  }
  return rules.filter((rule) => targets.has(rule.toStageId));
}

/** 先按证据价值选轮次，最后再按时间还原原话。缩减预算时不能截掉先前的否定或现场锚。 */
export function planEarlierStageEvidence(
  rounds: StageEvidenceMessage[][],
  rules: readonly StageEvidenceRule[],
  proposalEvidence: string | undefined,
  stageEnteredAfterSequence = 0,
  anchorMessageId?: string,
) {
  const compiled = rules.map(compileRule);
  const proposal = anchors(proposalEvidence);
  const cumulative = compiled.some((item) => item.cumulative);
  const interactive = compiled.some((item) => item.interactive);
  const requiresResponse = compiled.some((item) => item.requiresResponse);
  const inPerson = compiled.some((item) => item.inPerson);
  const scored = rounds.map((messages, index) => {
    const original = messages.map((message) => message.content).join("\n");
    const evidence = source(original);
    const matches = compiled.map(item => ({
      trigger: evidence.score(item.trigger), exclude: evidence.score(item.exclude),
    }));
    const trigger = Math.max(0, ...matches.map(item => item.trigger));
    const exclude = Math.max(0, ...matches.map(item => item.exclude));
    const interactionCue = messages.some((message) => message.sender === "user" &&
      ((interactive && hasInteraction(message.content, requiresResponse)) || (inPerson && hasInPersonAction(message))));
    const storyTime = messages.find(({ story_time }) => story_time)?.story_time;
    return {
      index, matches, negated: trigger > 0 && negation.test(original),
      score: Math.max(trigger + evidence.score(proposal), exclude, interactionCue ? 1 : 0),
      current: messages.some(({ sequence, sender }) => sequence > stageEnteredAfterSequence && sender === "user"),
      date: storyTime?.match(/^.*?(?:月.{1,3}日|第.{1,4}天|\d{4}-\d{2}-\d{2})/u)?.[0] ??
        storyTime ?? messages[0]?.created_at.slice(0, 10),
    };
  });
  const ranked = scored
    .filter((round) => round.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index);
  const selected = new Set<number>();
  if (anchorMessageId) {
    const anchor = rounds.findIndex((round) => round.some(({ message_id }) => message_id === anchorMessageId));
    if (anchor >= 0) selected.add(anchor);
  }
  // 重复的正向叙述不能挤掉独立排除事实、否定或撤回。
  for (const index of compiled.keys()) {
    const exclusion = ranked.filter(item => item.matches[index]!.exclude > 0)
      .sort((a, b) => b.matches[index]!.exclude - a.matches[index]!.exclude || b.index - a.index)[0];
    if (exclusion) selected.add(exclusion.index);
    const correction = ranked.find(item => item.negated && item.matches[index]!.trigger > 0);
    if (correction) selected.add(correction.index);
  }
  const required = selected.size;
  if (cumulative) {
    const dates = new Set<string>();
    for (const item of ranked) {
      if (!item.current || !item.date || dates.has(item.date)) continue;
      selected.add(item.index);
      dates.add(item.date);
    }
  }
  for (const { index } of ranked) selected.add(index);
  if (cumulative) {
    // 抽象渐变没有卡内共词时，补充本阶段开端、最近和中段的双向原话。
    const interactions = scored.filter(({ index, current }) => current && rounds[index]!.some(({ sender }) => sender === "assistant"));
    for (const item of [interactions[0], interactions.at(-1), interactions[Math.floor(interactions.length / 2)], ...interactions.reverse()]) {
      if (item) selected.add(item.index);
    }
  }
  const rankedIndexes = [...selected];
  return {
    required,
    select: (count: number) => rankedIndexes.slice(0, count).sort((a, b) => a - b).map((index) => rounds[index]!),
  };
}

export function selectEarlierStageEvidence(
  rounds: StageEvidenceMessage[][],
  rules: readonly StageEvidenceRule[],
  proposalEvidence: string | undefined,
  count: number,
  stageEnteredAfterSequence = 0,
): StageEvidenceMessage[][] {
  return planEarlierStageEvidence(rounds, rules, proposalEvidence, stageEnteredAfterSequence).select(count);
}
