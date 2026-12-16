import { z } from "zod";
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
const intention = /(?:打算|准备|计划|想要|我会|我想|我将|等会|待会|回头|明天|以后再|先问问)/u;
const hearsay = /(?:听说|据说|转述|好像|大概|(?:说|写|回复|转发|原话)(?:过|了)?\s*[：:]|[他她人]说|转告|传闻)/u;
const reversal = /(?:作废|撤回|取消|改口|改主意|算了|说错|不算数|改[成到为]|反悔|(?:^|[，,。！!？?我]|还是|决定|再也)不[^，,。！？!?\n]{1,12}了|别当真)/u;
const onlyPlan = /(?:没(?!问题)|未[能做曾完]|并未|不[去做愿敢会想肯再]|拒绝|不会|不打算|要去|答应|约好|同意|愿意|承诺|保证|才会|将要|稍后|有空再|[吧吗么呢][。!?”」』]?$)/u;
const observed = /(?:已经|刚刚|刚才|刚[^,。!?\n]{1,8}完|当面|当场|当着[^,。!?\n]{1,8}的面|亲眼|亲手|完毕|办妥|做完|完工|送达|送到|收到|了|过[。!]|已[^经])/u;

/** 只认当前说话人的完整语境，不能在“没有答应”里截出“答应”。 */
function sourceFor(lines: readonly Line[], basis: string) {
  if (basis.length < 2 || basis.length > 96) return;
  let match: { line: Line; sentence: string; offset: number } | undefined;
  const normalized = basis.normalize("NFKC").toLowerCase();
  for (const original of lines) {
    const line = { ...original, text: original.text.normalize("NFKC").toLowerCase() };
    const i = line.text.indexOf(normalized);
    if (i < 0) continue;
    // 同一句被转述或在不同地方出现，无法由引文确定出处。
    if (match || line.text.indexOf(normalized, i + 1) >= 0) return;
    const before = line.text.slice(Math.max(0, i - 250), i).match(/[^。！？!?\n]*$/u)?.[0] ?? "";
    const tail = line.text.slice(i + normalized.length);
    if (reversal.test(tail) || lines.some(other => other.sequence > line.sequence &&
        other.source === line.source && reversal.test(other.text))) return;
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

// 防止模型贴一小段真实但无关的原话，借此把旧事升级。这里仅检查文本关联，不推断语义。
function sharesDetail(basis: string, description: string): boolean {
  for (const m of basis.matchAll(/[\p{L}\d]{2,}/gu)) {
    const token = m[0];
    for (let i = 0; i < token.length - 1; i++) {
      const pair = token.slice(i, i + 2);
      if (!/^(?:已经|我们|你们|他们|大家|说好|答应|同意|可以|知道|这个|那件|事情|刚才|现在)$/u.test(pair) &&
          description.includes(pair)) return true;
    }
  }
  return false;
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

/**
 * 只在模型写入入口核实。旧卡无证据字段仍能记普通进度，跨场、追问结果、代人同意等
 * 高风险更新必须有本轮依据。拒绝某一项不改变同轮其他事项，也不拦下人物此刻的自主选择。
 */
export function groundedGoal(
  previous: Goal | undefined, change: Change, context?: GoalEvidenceContext, replace = false,
): Goal | undefined {
  const progress = change.progress ?? (replace ? "" : previous?.progress ?? "");
  const status = change.status ?? (replace ? "active" : previous?.status ?? "active");
  const next = { title: change.title, progress, status };
  if (previous?.progress === progress && previous.status === status) return previous;
  if (!context) return next;
  const { step, basis } = change;
  const committed = claimsAgreement(progress);
  const result = status === "completed" || advanced.test(progress);
  const other = otherParty.test(progress);
  const sensitive = context.checkProgress || committed || (other && result) || previous?.lastStep !== undefined ||
    advanced.test(progress) || (result && /等|待|商量|打算|询问|准备|计划/u.test(previous?.progress ?? ""));
  // 对没有给出 step 的旧格式，只在正文中能直接找到进度时恢复来源。
  if (!step && !basis && !sensitive) return next;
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
    else if (intention.test(sentence) && !assent.test(sentence)) kind = "intent";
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
      if (intention.test(sentence) || onlyPlan.test(sentence) || !sharesDetail(sentence, progress + change.title)) return previous;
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
