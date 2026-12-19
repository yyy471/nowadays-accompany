import { z } from "zod";
import { currentSceneFact, describesExternalOperation, isPreliminaryAction, qualifiesEarlierFact, requiresIndependentEvidence, sharesDetail } from "./dialogue-fact-classifier.js";
import { containsReportedSpeech, segmentMessage } from "./message-segments.js";

// 目标的状态仍兼容 active/completed。step 只记最近一次有出处的变化，不把时间流逝当成事件。
export const goalStepSchema = z.enum(["intent", "proposal", "accepted", "started", "done", "confirmed", "declined", "changed"]);
export const goalEvidenceSchema = z.object({
  step: goalStepSchema,
  source: z.enum(["user", "self", "peer"]),
  sequence: z.number().int().positive(),
});
type Evidence = z.infer<typeof goalEvidenceSchema>;
type Goal = { title: string; progress: string; status: "active" | "completed"; lastStep?: Evidence | undefined };
type Change = {
  title: string; status?: Goal["status"] | undefined; progress?: string | undefined;
  step?: Evidence["step"] | undefined; basis?: string | undefined;
};
type Line = Pick<Evidence, "sequence" | "source"> & { text: string };
export interface GoalEvidenceContext {
  /** 本轮可见的原消息，不含提示、引用附件、旧摘要或模型写入的账本。 */
  lines: readonly Line[];
  checkProgress: boolean;
  /** 独立提取只接受可在当轮原话逐字复核的完整句子。 */
  assisted?: boolean;
}

const names = {
  intent: "仅为打算", proposal: "仅为提议", accepted: "已应允，未履行", started: "开始行动",
  done: "已做", confirmed: "核实结果", declined: "拒绝", changed: "变更",
};

export function describeGoalStep(step: Evidence, direct = false) {
  const source = { user: "用户", self: "本人", peer: "同场发言者" }[step.source];
  const label = direct && step.step === "accepted" ? "已应允，是否履行未知" : names[step.step];
  return label + "，据" + source + "第" + step.sequence + "条";
}

const negativeState = /(?:没有|暂(?:时)?无|还没(?:有)?|尚未|并未|没能|未能)/u;
const uncertain = /[？?]|(?:假如|如果|要是|或许|可能|也许|据说|听说|能否|是否|还得|未必|并没|不曾|等到|打算|准备|再说|不确定|没答应|不答应|没同意|不同意|不愿意|到时再|再看看)/u;
const otherParty = /(?<![给向替让帮对交递送请])(?:用户|玩家|对方|主角|你们?|他人|第三方|双方|两人|大家|彼此|共同|一起|达成一致)/u;
function claimsAgreement(progress: string): boolean {
  // “等待答应”和“答应去询问”含义相反。只用同一分句、动作前面的限定词判断。
  for (const clause of progress.split(/[，,。！？!?；;\n]/u)) {
    for (const m of clause.matchAll(/同意|应允|答应|说好|谈妥|认下|约定|约好|达成|商定|敲定|承诺/gu)) {
      if (!/(?:等待|询问|尚未|没有|还没|未曾|未获|未得|能否|是否|希望|请求|拒绝|不同意|没|不)[^，,。]{0,6}$/u.test(clause.slice(0, m.index))) return true;
    }
  }
  return false;
}
const advanced = /(?:已(?!经?(?:知|答应|应允|同意|拒绝|约好|决定|打算|承诺|提出|计划))|办妥|完成了|送达|收到了|落实|成功|兑现|履行)/u;
const assent = /(?:我(?:答应|同意|来|去|负责|愿意|可以)|说定了|就这么办|交给我|(?:^|[“「『"\s，,。！!])(?:好[呀的吧啊]?|行[啊吧]?|可以|同意|没问题)(?=$|[，,。！!、”」』"]))/u;
// “我将……”也可描述正在进行的处置动作。单靠这个字不改判意向，仍按下方行动依据核验。
const explicitIntention = /(?:打算|准备|计划|想要|我会|我想|等会|待会|回头|明天|以后再|先问问)/u;
const hearsay = /(?:听说|据说|转述|好像|大概|(?:说|写|回复|转发|原话)(?:过|了)?\s*[：:]|[他她人]说|转告|传闻)/u;
const reversal = /(?:作废|撤回|取消|改口|改主意|算了|说错|不算数|改[成到为]|反悔|(?:^|[，,。！!？?我]|还是|决定|再也)不[^，,。！？!?\n]{1,12}了|别当真)/u;
const onlyPlan = /(?:没(?!问题)|未[能做曾完]|并未|不[去做愿敢会想肯再]|拒绝|不会|不打算|要去|答应|约好|同意|愿意|承诺|保证|才会|将要|稍后|有空再|[吧吗么呢][。!?”」』]?$)/u;
const observed = /(?:已经|刚刚|刚才|刚[^,。!?\n]{1,8}完|当面|当场|当着[^,。!?\n]{1,8}的面|亲眼|亲手|完毕|办妥|做完|完工|送达|送到|收到|了|过[。!]|已[^经])/u;

/** 只认当前说话人的完整语境，不能在“没有答应”里截出“答应”。 */
function sourceFor(lines: readonly Line[], basis: string, assistedTitle?: string) {
  if (basis.length < 2 || basis.length > 96) return;
  let match: { line: Line; sentence: string; offset: number } | undefined;
  const literal = assistedTitle !== undefined;
  const normalized = literal ? basis : basis.normalize("NFKC").toLowerCase();
  const revised = (tail: string) => {
    if (!literal) return reversal.test(tail);
    return tail.split(/(?<=[。！？.!?；;\n])/u).some(raw => {
      const text = raw.replace(/^[\s“”「」『』"*]+|[\s“”「」『』"*]+$/gu, "");
      return text && qualifiesEarlierFact(text, { sameTopic: sharesDetail(assistedTitle, text), withdrawn: reversal.test(text) });
    });
  };
  for (const original of lines) {
    const line = literal ? original : { ...original, text: original.text.normalize("NFKC").toLowerCase() };
    const i = line.text.indexOf(normalized);
    if (i < 0) continue;
    // 同一句被转述或在不同地方出现，无法由引文确定出处。
    if (match || line.text.indexOf(normalized, i + 1) >= 0) return;
    const tail = line.text.slice(i + normalized.length);
    if (revised(tail) || lines.some(other => other.sequence > line.sequence &&
        other.source === line.source && revised(other.text))) return;
    if (literal) {
      match = { line, sentence: basis, offset: i };
      continue;
    }
    const before = line.text.slice(Math.max(0, i - 250), i).match(/[^。！？!?\n]*$/u)?.[0] ?? "";
    const after = /[。！？!?\n]$/u.test(normalized) ? "" : tail.slice(0,250).match(/^[^。！？!?\n]*[。！？!?]?/u)?.[0] ?? "";
    match = { line, sentence: before + normalized + after, offset: i + (normalized.match(/^[*＊\s]+/u)?.[0].length ?? 0) };
  }
  return match;
}

function onStage(line: Line, offset: number): boolean {
  const mode = /[“「『"]/u.test(line.text) ? "story" : "chat";
  return segmentMessage(line.text, mode).some(s =>
    s.kind === "narration" && offset >= s.startOffset && offset < s.endOffset);
}

function preservesLimits(sentence: string, progress: string): boolean {
  const limits = sentence.split(/[,，。!！;；\n]/u)
    .filter(part => /^(?:但|可我|不过|仅|只(?!要)|不负责|不管|不含|不包括|不去|除非)/u.test(part.trim()));
  return limits.every(part => sharesDetail(part, progress) && /只|限|仅|不|但|除非/u.test(progress));
}

// “眼下没有，下周也许有”只确认眼下的障碍。仅保留模型进度中相符的一项，未来的推测不随它落库。
function confirmedObstacle(sentence: string, progress: string): string | undefined {
  const clauses = sentence.split(/[,，。;；!！\n]/u);
  const index = clauses.findIndex(part => negativeState.test(part));
  if (index < 0 || index > 1) return;
  const fact = clauses.slice(0, index + 1).join("，");
  const known = progress.split(/[,，。;；!！\n]/u)[0]!.trim();
  if (!negativeState.test(known) || /[?？]|能不能|是不是|听说|据说|好像|如果|要是|假如/u.test(sentence) ||
      containsReportedSpeech(sentence) || hearsay.test(fact) || reversal.test(sentence)) return;
  const a = fact.replace(negativeState, " ");
  const b = known.replace(negativeState, " ");
  if (negativeState.test(a) || negativeState.test(b) || uncertain.test(a) || uncertain.test(b) || claimsAgreement(a) || claimsAgreement(b) ||
      /不会|一定|肯定|就能|必定|到时|届时|将会|不可能|并非|不是|不代表/u.test(fact + known)) return;
  if (!/刚刚|刚才|当面|当着|当场|亲眼|亲手|目前|眼下|现在|确认|核实|检查过/u.test(fact)) return;
  // 不允许从次句搬来另一个时段，或只因为“合适的”“需要的”等修饰语相同就换了对象。
  for (const when of known.matchAll(/(?:昨|明|后|前)天|[本这上下](?:个)?(?:周|星期|月|季度)|[今明去后]年|[\d一二三四五六七八九十]+[月日号周天]/gu)) {
    if (!fact.includes(when[0])) return;
  }
  const subject = (clause: string) => clause.split(negativeState)[1]!
    .replace(/(?:合适|适合|需要|可用|符合要求|多余|足够|剩余|任何|现成)的?/gu, " ")
    .replace(/(?:这个|那个|同样|该|的)/gu, " ");
  return sharesDetail(subject(clauses[index]!), subject(known)) ? known : undefined;
}

/** 依据紧邻目标的主语和谓语确定范围。若目标实际是新方案、别人的任务或某一分句的宾语，不借用其余部分的动作。 */
function assistedStep(fact: NonNullable<ReturnType<typeof currentSceneFact>>, title: string): Evidence["step"] | undefined {
  const { source } = fact;
  const sentence = source.quote.replace(/[。.!！?？]+$/u, "");
  const index = sentence.indexOf(title);
  if (index < 0 || sentence.indexOf(title, index + 1) >= 0 || /[，,；;、。！？!?]/u.test(sentence)) return;
  const prefix = sentence.slice(0, index).trimEnd();
  const suffix = sentence.slice(index + title.length).trimStart();
  const question = /[？?]|(?:吗|么|呢)[。！!]?$/u.test(source.quote);
  if (source.form !== "performance") {
    if (fact.statement === "revision" && !question && /^(?:这件事)?$/u.test(suffix)) {
      if (fact.commitment === "declined" && /^(?:我(?:还是)?(?:拒绝|不愿意|不同意|不答应)|I (?:refuse|decline)(?: to)?)$/iu.test(prefix)) return "declined";
      if (/^我(?:决定)?(?:撤回|取消)$/u.test(prefix)) return "changed";
    }
    if (fact.negated) return;
    if (!question && fact.statement === "revision" && /^我(?:决定)?把$/u.test(prefix) &&
        /^改[到在成为].+/u.test(suffix)) return "changed";
    const address = prefix.replace(/^(?:要不然?|不如)/u, "");
    const invitation = /^(?:我们|咱们)?(?:一起)?$/u.test(address);
    const request = fact.requestPrefixes.includes(address) || address === "你愿意";
    if (prefix && (invitation || request) && /^(?:吗|吧|如何|好不好)?$/u.test(suffix) &&
        (question || fact.statement === "proposal" || suffix === "吧" || address !== prefix)) return "proposal";
    if (!question && !suffix) {
      const verb = prefix.replace(/(?:今天|明天|后天|现在|稍后|待会儿?|周末|下周)$/u, "");
      if (fact.commitment === "accepted" || /^我已经(?:答应|同意|承诺)$/u.test(verb)) {
        if (/^(?:我(?:已经)?(?:答应|同意|负责|愿意|承诺)|I (?:agree|promise|accept)(?: to)?)$/iu.test(verb)) return "accepted";
        return;
      }
      if (/^(?:我(?:打算|准备|计划|想要?|将|会|要|决定要?)|I (?:(?:plan|intend|want) to|will))$/iu.test(verb)) return "intent";
    }
  }
  // 台词里的自述不能代替在场动作。用户的第一人称现场输入和明确的本人演出可以作证。
  if (source.form === "speech" || fact.negated || question) return;
  const actor = prefix.match(source.speaker === "user" ? /^(?:我|I\b)/iu : /^(?:我|他|她|I\b)/iu);
  if (!actor) return;
  const action = prefix.slice(actor[0].length).trimStart().replace(/^(?:当场|亲手|现在)/u, "");
  if (!suffix && /^(?:正在|开始了?|着手|动手|started|began)$/iu.test(action)) return "started";
  if ((!suffix && /^(?:(?:完成|做好|做完|办妥|收好|结束)了?|finished|completed)$/iu.test(action)) ||
      (action === "把" && /^(?:做完|做好|办妥|收好|完成)了?$/u.test(suffix))) return "done";
  return;
}

function assistedGoal(previous: Goal | undefined, change: Change, context: GoalEvidenceContext): Goal | undefined {
  const { title, progress, status, step, basis } = change;
  if (!basis || progress !== basis || !step || status !== (step === "done" ? "completed" : "active") ||
      title.length < 2 || title.length > 48 || !basis.includes(title) || previous?.status === "completed" ||
      (previous && previous.title !== title)) return previous;
  const proof = sourceFor(context.lines, basis, title);
  if (!proof || proof.line.source === "peer") return previous;
  const { source, text, sequence } = proof.line;
  const fact = currentSceneFact(text, source === "user" ? "user" : "assistant", basis, proof.offset);
  if (!fact || assistedStep(fact, title) !== step) return previous;

  const prior = previous?.lastStep;
  if ((step === "changed" || step === "declined") && !prior) return previous;
  if (prior) {
    // 提议的接收者可以自行应允或拒绝。其他人不能替既有承担者改口、履约或取消。
    if (prior.source !== source && (prior.source === "peer" || prior.step !== "proposal" ||
        (step !== "accepted" && step !== "declined" && step !== "started" && step !== "done"))) return previous;
    if (prior.step === "done" || (prior.step === "started" && (step === "accepted" || step === "intent" || step === "proposal")) ||
        (prior.step === "accepted" && (step === "intent" || step === "proposal"))) return previous;
  }
  return { title, progress, status, lastStep: { step, source, sequence } };
}

/**
 * 只在模型写入入口核实。旧卡无证据字段仍能记普通进度，跨场、追问结果、代人同意等
 * 高风险更新必须有本轮依据。拒绝某一项不改变同轮其他事项，也不拦下人物此刻的自主选择。
 */
export function groundedGoal(
  previous: Goal | undefined, change: Change, context?: GoalEvidenceContext, replace = false,
): Goal | undefined {
  if (context?.assisted) return assistedGoal(previous, change, context);
  const progress = change.progress ?? (replace ? "" : previous?.progress ?? "");
  const status = change.status ?? (replace ? "active" : previous?.status ?? "active");
  const next = { title: change.title, progress, status };
  if (previous?.progress === progress && previous.status === status) return previous;
  if (!context) return next;
  const { step, basis } = change;
  const committed = claimsAgreement(progress);
  const result = status === "completed" || advanced.test(progress);
  const other = otherParty.test(progress);
  // 旧格式的整份快照允许保留普通剧情状态。单项报完、承诺、代人履约及外部操作仍须有依据。
  if (!step && !basis && !context.checkProgress && !committed && !previous?.lastStep && !advanced.test(progress)) {
    if (!result) return next;
    const topic = change.title + " " + progress;
    const prior = previous?.progress ?? "";
    if (replace && !otherParty.test(topic) && !requiresIndependentEvidence(topic) &&
        !/等|待|商量|询问/u.test(prior) && ![prior, progress].some(isPreliminaryAction) &&
        !context.lines.some(line => isPreliminaryAction(line.text))) return next;
  }
  const proof = sourceFor(context.lines, basis || progress);
  if (!proof) return previous;
  const { line, sentence, offset } = proof;
  if (step === "confirmed" && status === "active" && line.source === "user" && !committed && !result) {
    const known = confirmedObstacle(sentence, progress);
    if (known) return { ...next, progress: known, lastStep: { step, source: line.source, sequence: line.sequence } };
  }
  // 追问期间，声称一直没有做也需要根据。不能把未交代的结局塞在一条新提议之前。
  if (context.checkProgress && line.source !== "user" &&
      /(?:一直|仍然|至今|始终|根本|还|尚|并|仍|从来|都)(?:没|未)|毫无进展|一点没动|原地踏步/u.test(progress)) return previous;
  let kind = step ?? (status === "completed" ? "done" : committed ? "accepted" : "started");
  if (status === "completed" && kind !== "done" && kind !== "confirmed") return previous;
  // 有真实的计划却误标了执行或应允时，只留下意向。不能用这个降级放行带有结果的进度。
  if (!committed && !result && (kind === "accepted" || kind === "started")) {
    if (/(?:提议|建议|征询)/u.test(progress) ||
        (/(?:[?？]|[吧吗么呢][。！？”」』]?$)/u.test(sentence) && !assent.test(sentence))) kind = "proposal";
    else if (explicitIntention.test(sentence) && !assent.test(sentence)) kind = "intent";
  }
  if ((kind === "intent" || kind === "proposal") && (committed || result)) return previous;
  if (kind === "accepted" || kind === "started" || kind === "done" || kind === "confirmed" || committed || result) {
    if (negativeState.test(sentence) || uncertain.test(sentence) || containsReportedSpeech(sentence) ||
        hearsay.test(sentence) || reversal.test(sentence)) return previous;
    if (line.source !== "user" && other && (result || committed || kind === "accepted")) return previous;
    if ((kind === "accepted" || committed) && (!assent.test(sentence) ||
        !sharesDetail(sentence, progress + change.title) || !preservesLimits(sentence, progress))) return previous;
    const performed = result || kind === "done" || kind === "confirmed";
    if (performed || kind === "started") {
      if (isPreliminaryAction(sentence) || onlyPlan.test(sentence) || !sharesDetail(sentence, progress + change.title)) return previous;
      // 这里仅有可见的原消息，工具回执与附件由各自的交付路径核验。
      if (line.source !== "user" && describesExternalOperation([change.title, progress, sentence].join(" "))) return previous;
      if (line.source === "user" && !observed.test(sentence) &&
          !(kind === "started" && !performed && /正在|着手|开始/u.test(sentence))) return previous;
    }
    // 台词里“已经办了”只证明说过这句话。不能用自己或其他席的复述回填跳过的经过。
    if (line.source !== "user" && (performed || (kind === "started" && context.checkProgress)) &&
        (!onStage(line, offset) || /先前|昨天|早就|之前|期间|上周/u.test(sentence))) return previous;
  }
  // 原句只参与核验，不把用户私聊、引文或模型自报的来源编号写回账本。
  return { ...next, lastStep: { step: kind, source: line.source, sequence: line.sequence } };
}
