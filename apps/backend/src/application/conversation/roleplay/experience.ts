import type { ClaimedMessage, ConversationMessageView } from "../../../domain/conversation.js";
import { classifyDialogueFact } from "../../../domain/dialogue-fact-classifier.js";
import type { DialogueFactState } from "../../../domain/dialogue-facts.js";
import {
  agreementHint, asksAboutOutcome, lastReplyProposed, mentionsAgreement, possibleRevision, recentPlayerEvidence, type HistoryQuoteProjection,
} from "../dialogue-continuity.js";
import { adjacentInput, dialogueContinuity, userReplyEvidence, type DialogueContinuity } from "./continuity.js";
import { dialogueFactState, hasFactUpdate } from "./fact-state.js";
import { asksAboutGap, dialogueTimeScope, introducesExample, mentionsInterval, type DialogueTimeScope } from "./time-scope.js";

type Message = ConversationMessageView;
type Account = "hearsay" | "relayed" | "report" | "revision" | "account";

export interface ExperienceInterval {
  readonly time: DialogueTimeScope;
  /** 仅表示对方有过相关陈述，不据此自动更新世界状态。没有引文也不代表事件没有发生。 */
  readonly accounts: readonly { sequence: number; kind: Account; quote: string }[];
  readonly partial: boolean;
}

function accountKind(m: ClaimedMessage): Account | undefined {
  const quote = m.content.trim();
  const channel = m.channel ?? "scene";
  const classify = (text: string) => classifyDialogueFact({
    speaker: "user", form: "input", channel, quote: text,
  }, false).statement;
  // 只为定位信息来源而拆句。引文保留整条消息，绝不把带条件的后半句单列成确证。
  const whole = classify(quote);
  if (whole === "hypothesis") return;
  const sentences = quote.split(/(?<=[。！？!?])\s*/u)
    .filter(s => s && !/[?？]|(?:吗|呢|么|了没有)[。！!]?$|^(?:我说的是|我指的是)/u.test(s));
  if (!sentences.length) return;
  if (whole === "revision" || whole === "hearsay" || whole === "relayed") return whole;
  if (whole === "report") {
    // “有人回复说…。”后另有追问时只标注第一句。不能越过引述的开头或后文的撤回。
    const first = quote.split(/(?<=[。！？!?])/u, 1)[0]!;
    return sentences.length === 1 && sentences[0] === first && classify(first) === "relayed" ? "relayed" : "report";
  }
  // 日期标记和眼下所见不指向中间发生过的事。只定位可能补叙的片段，仍由上下文决定说的是哪段时间。
  if (sentences.some(s => mentionsInterval(s) ||
      /[那昨前][天晚夜]|前[一二两三四五六七八九十几\d]+[天日周]|上[周月]|中途|后来|当时|曾经|已经|过[一二两三四五六七八九十几\d]+[次回趟面]|during|yesterday|last (?:week|night)/iu.test(s))) {
    return "account";
  }
  return;
}

/** 合并输入中，受前条引语约束、后来被更正的答复只能回读原文。 */
function accountKinds(messages: readonly ClaimedMessage[]): Map<number, Account> {
  const kinds = new Map<number, Account>();
  let corrected = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const previous = messages[i - 1];
    const framed = previous && previous.sequence + 1 === m.sequence && introducesExample(previous.content);
    const kind = accountKind(m);
    if (kind && !m.references?.length && !m.attachments?.length) {
      kinds.set(m.sequence, framed || corrected ? "report" : kind);
    }
    if (kind === "revision" || /更正|撤回|说错|作废|台词|当我没说/u.test(m.content)) corrected = true;
  }
  return kinds;
}

/** 按发言顺序定位补叙。角色发言可以证明当时说了什么，不能用后来生成的回忆为上一段留白作证。 */
function intervalAccounts(time: DialogueTimeScope, sources: readonly ClaimedMessage[],
  kinds: ReadonlyMap<number, Account>): ExperienceInterval {
  const accounts: ExperienceInterval["accounts"][number][] = [];
  let remaining = 360;
  // 后一句可能是对前一句的更正，不能裁掉后句，也不能越过过长的材料单列旧话。
  for (let i = sources.length - 1; i >= 0; i--) {
    const source = sources[i]!;
    if (source.sequence < time.resumedSequence) break;
    if (source.content.length > remaining) return { time, accounts, partial: true };
    const kind = kinds.get(source.sequence);
    if (!kind) continue;
    accounts.unshift({ sequence: source.sequence, kind, quote: source.content });
    remaining -= source.content.length;
  }
  return { time, accounts, partial: false };
}

interface ExperienceInput {
  recent: readonly Message[];
  pending: readonly ClaimedMessage[];
  channel: "scene" | "phone";
  direct: boolean;
  checkFacts: boolean;
  dateChanged: boolean;
  previousSceneTime?: string;
  localDate?: (iso: string) => string | undefined;
  stageEntry: boolean;
  coveredUntil: number;
  readHistory(): readonly Message[];
  earlierExchange(query: string, project: (projection: HistoryQuoteProjection) => void): string | undefined;
}

export interface ExperienceContext {
  speakerEvidence?: (ReturnType<typeof userReplyEvidence>[number] & { questionSequence?: number })[];
  previousProposal?: boolean;
  continuity?: DialogueContinuity;
  facts?: DialogueFactState & { readonly completeMessageIds?: readonly string[] };
  agreement?: string;
  quoteProjection?: HistoryQuoteProjection;
  interval?: ExperienceInterval;
  accountSources?: readonly ("hearsay" | "relayed")[];
  /** 只为连续往来、可核对归属的直聊开放临时事实区。额度由实际请求裁决。 */
  allowContinuityRecord?: boolean;
}

/** 同窗原话只取一次。场景重置只认本次现场的明确跳时，回问旧时段和跨午夜只影响取证。 */
export function prepareDialogueExperience(input: ExperienceInput) {
  const { recent, pending, channel, checkFacts, stageEntry, dateChanged } = input;
  const adjacent = adjacentInput(recent, pending);
  const previousProposal = input.direct && adjacent && lastReplyProposed(recent);
  const lines = pending.map(m => m.content);
  const query = lines.join(" ");
  let history: readonly Message[] | undefined;
  const read = () => history ??= input.readHistory();
  // 压缩后也能找回紧邻的场记。普通闲聊不为此单独查库。
  const checkingInterval = checkFacts && asksAboutGap(lines.join("\n"));
  const time = input.direct && pending.length
    ? dialogueTimeScope(checkingInterval ? read() : recent, pending, {
        dateChanged, asking: checkingInterval, ...(input.localDate && { localDate: input.localDate }),
        ...(input.previousSceneTime && { previousSceneTime: input.previousSceneTime }),
      })
    : undefined;
  const laterScene = channel === "scene" && time?.kind === "scene" && time.current;
  const checkingOutcome = lines.some(asksAboutOutcome);
  const checkProgress = laterScene || checkingOutcome || !!(checkFacts && (dateChanged || time)) || checkingInterval;
  const context: ExperienceContext = { previousProposal, allowContinuityRecord: checkFacts && adjacent };
  if (!checkFacts || !pending.length) return { adjacent, laterScene, checkProgress, context };
  const prior = time && !time.current
    ? (history ?? recent).filter(m => m.sender === "user" && m.sequence >= time.resumedSequence) : [];
  const statements = prior.length ? [...prior, ...pending] : pending;
  const kinds = accountKinds(statements);
  const sources = new Set(pending.map(m => kinds.get(m.sequence)).filter(k => k === "hearsay" || k === "relayed"));
  if (sources.size) context.accountSources = [...sources];

  const project = (projection: HistoryQuoteProjection) => { context.quoteProjection = projection; };
  const agreement = adjacent ? agreementHint(recent, lines, project) : "";
  const interval = time && (time.kind === "scene" || time.asksAboutGap || checkingOutcome)
    ? intervalAccounts(time, statements, kinds) : undefined;
  // 追问中间一段时，较早的一问一答很可能是人物自己的猜测。优先采用可定位的用户补叙。
  const useExchange = !interval?.time.asksAboutGap || mentionsAgreement(query);
  const priorExchange = !agreement && useExchange &&
    (adjacent || (!recent.length && pending[0]?.sequence === input.coveredUntil + 1))
    ? input.earlierExchange(query, project) : undefined;
  const state = !agreement && !priorExchange &&
    (checkProgress || stageEntry || previousProposal || recent.at(-1)?.channel !== channel ||
      lines.some(line => /[？?]/u.test(line) || mentionsAgreement(line) || possibleRevision(line)))
    ? dialogueFactState(read(), pending, {
        progress: checkProgress, stageEntry, previousProposal, gap: !interval && (laterScene || dateChanged),
      })
    : undefined;
  const continuity = dialogueContinuity(recent, pending, {
    checkingProgress: checkProgress, previousProposal, hasAgreement: !!(agreement || priorExchange),
  });
  if (input.direct && !stageEntry && !agreement && !priorExchange && !interval) {
    const evidence = userReplyEvidence(recent, pending);
    if (evidence.length) context.speakerEvidence = evidence.map(row => {
      // 手机问句就是整条消息。现场可能混有未说出口的动作或想法，仍需标明哪部分是台词。
      const original = recent.find(m => m.messageId === row.id);
      return original?.channel === "phone" ? { ...row, questionSequence: original.sequence } : row;
    });
  }
  if (interval) context.interval = interval;
  if (state && hasFactUpdate(state)) {
    // 事实分类可能只摘出一句台词。原件里的其他动作、条件不能因此被视作已投递。
    const originals = new Map(read().map(m => [m.messageId, m.content]));
    const completeMessageIds = state.records.flatMap(({ source }) =>
      originals.get(source.messageId) === source.quote ? [source.messageId] : []);
    context.facts = { ...state, completeMessageIds };
  }
  if (continuity) context.continuity = continuity;
  if (agreement) context.agreement = agreement;
  else if (adjacent && checkProgress && !priorExchange && !continuity && !context.facts) {
    const evidence = recentPlayerEvidence(recent, query, project);
    if (evidence) context.agreement = evidence;
  }
  return { adjacent, laterScene, checkProgress, context, priorExchange };
}
