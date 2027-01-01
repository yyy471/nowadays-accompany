import { directPlayerClauses, storyChoiceSource } from "./direct-player-clauses.js";
import { segmentMessage } from "./message-segments.js";

export interface StoryProgressProjection {
  windowId: string;
  sourceSequence: number;
  sceneGeneration: number;
  recentChanges: readonly string[];
  /** 前几项为原话，按相同下标标明出处。后附的场景变化不属于消息摘录。 */
  recentMessageIds?: readonly (string | undefined)[];
  activeThreadIds: readonly string[];
  pendingPlayerChoices: readonly string[];
  choiceBoundaries?: readonly (readonly (string | null)[])[];
  lastMeaningfulChangeAt?: string;
}

export interface StoryLine {
  messageId?: string;
  sender: "user" | "assistant";
  roleName?: string;
  sequence: number;
  content: string;
  createdAt: string;
  status: string;
}

const stanceCue = /不同意|不答应|不愿意|不行|拒绝|取消|撤回|作废|(?<![特告区分送离辞个派级类])别(?![人处样致扭墅名号称说有用心])|不要|未答应|未同意|没有答应|没有同意|没答应|没同意|算了|反悔|改主意/u;

/** 统一带立场保护的节选算法：超限时扫描全部句子定位最新否定/表态句（或分句/硬切片段）再拼尾句，绝不丢掉拒绝立场。 */
export function excerptWithStance(content: string, limit: number): { text: string; truncated: boolean } {
  if (content.length <= limit) return { text: content, truncated: false };
  const sentences = content.split(/(?<=[。！？!?\n])/u).filter(Boolean);
  let stanceSentIdx = -1;
  for (let i = sentences.length - 1; i >= 0; i--) {
    if (stanceCue.test(sentences[i]!)) {
      stanceSentIdx = i;
      break;
    }
  }
  let stanceHead = "";
  if (stanceSentIdx >= 0) {
    const stanceSent = sentences[stanceSentIdx]!;
    if (stanceSent.length + 2 <= limit) {
      stanceHead = stanceSent;
    } else {
      // 该表态句本身超长（如“我不同意，”后接 300 字，或无逗号超长宾语）时，先保住带立场的分句，否则以立场词为锚点硬切。
      const clauses = stanceSent.split(/(?<=[，,；;])/u).filter(Boolean);
      let stanceClause = "";
      for (let i = clauses.length - 1; i >= 0; i--) {
        if (stanceCue.test(clauses[i]!)) {
          stanceClause = clauses[i]!;
          break;
        }
      }
      if (stanceClause && stanceClause.length + 2 <= limit) {
        stanceHead = stanceClause;
      } else {
        const match = stanceCue.exec(stanceSent);
        const start = match ? Math.max(0, match.index - 16) : 0;
        const maxLen = Math.max(16, limit - 2);
        stanceHead = stanceSent.slice(start, start + maxLen).replace(/[\uD800-\uDBFF]$/u, "");
      }
    }
  }
  if (stanceHead) {
    const restSentences = sentences.slice(stanceSentIdx + 1);
    const tail: string[] = [];
    let rem = limit - stanceHead.length - 1;
    for (let i = restSentences.length - 1; i >= 0; i--) {
      const s = restSentences[i]!;
      if (s.length <= rem) {
        tail.unshift(s);
        rem -= s.length;
      } else break;
    }
    return { text: tail.length ? `${stanceHead}…${tail.join("")}` : `${stanceHead}…`, truncated: true };
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = sentences.length - 1; i >= 0; i--) {
    const s = sentences[i]!;
    if (used + s.length <= limit) {
      kept.unshift(s);
      used += s.length;
    } else break;
  }
  if (kept.length) return { text: kept.join(""), truncated: true };
  // 单句本身超过上限时保留句首（包含主语和否定词）而非截尾，绝不颠倒原意。
  return { text: content.slice(0, Math.max(1, limit - 1)).replace(/[\uD800-\uDBFF]$/u, "") + "…", truncated: true };
}

export function hasStanceCue(text: string): boolean {
  return stanceCue.test(text);
}

/** 中断分镜统一节选：扫描全部分镜寻找最新否定/表态线索，避免四镜及以上中断丢失首镜拒绝。 */
export function excerptInterruptedFrames(frames: readonly { text: string }[], limit = 280): string {
  const all = frames.map(f => f.text.trim()).filter(Boolean);
  if (!all.length) return "本段中断见原文";
  const tail = all.slice(-3);
  const tailStart = all.length - tail.length;
  let stanceIdx = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (hasStanceCue(all[i]!)) {
      stanceIdx = i;
      break;
    }
  }
  const joinStanceWithLast = (idx: number) => {
    const lastText = all.at(-1)!;
    const headBudget = Math.max(48, limit - Math.min(lastText.length, 100) - 2);
    const headPart = excerptWithStance(all[idx]!, headBudget).text;
    const tailPart = excerptWithStance(lastText, Math.max(24, limit - headPart.length - 1)).text;
    return `${headPart} ${tailPart}`;
  };
  if (stanceIdx >= 0 && stanceIdx < tailStart) {
    return joinStanceWithLast(stanceIdx);
  }
  const joined = tail.join(" ");
  if (joined.length <= limit) return joined;
  if (stanceIdx >= tailStart && stanceIdx < all.length - 1) {
    return joinStanceWithLast(stanceIdx);
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const text = tail[i]!;
    const sep = kept.length ? 1 : 0;
    if (used + text.length + sep <= limit) {
      kept.unshift(text);
      used += text.length + sep;
      continue;
    }
    if (!kept.length) {
      kept.unshift(excerptWithStance(text, limit).text);
    }
    break;
  }
  return kept.join(" ") || "本段中断见原文";
}

const safeProgressExcerpt = excerptWithStance;

const choiceHesitationCue = /(?:还没(?:有)?|没(?:有)?|尚未|未)(?:想好|想清楚|想明白|考虑好|考虑清楚|下定决心|(?:做|作|下|拿)(?:出|定|好)?(?:决定|决断|选择|主意)|决定|选好?|拿定主意|打定主意|确定)|(?:不知道|不知|不确定|不清楚|拿不准|说不准|说不好|搞不清|分不清)(?:到底|究竟)?(?:应不应该|值不值得|答不答应|愿不愿意|可不可以|该不该|要不要|是不是|能不能|行不行|好不好|去不去|留不留|拆不拆|开不开|买不买|拿不拿|收不收|签不签|该|要|是|选|怎么|如何)|(?:拿不定主意|不确定|再想想|再考虑|(?:在|正|正在|还在)(?:想|思考|考虑|犹豫|纠结|琢磨|权衡)|考虑一下|想想看|斟酌|权衡|犹豫|纠结|等等再说|先看看)|(?:是|该|要|选)[^。！？!?\n]{1,18}[，,]?\s*还是(?!.*(?:决定选|选定|就选))/u;
const choiceConditionalCue = /(?:如果|假如|要是|万一|除非|等[^。！？!?\n]{1,20}(?:再|才|就|后))/u;
const choiceSceneShiftCue = /(?:(?<![不没未别先])(?:离开这里|回家|换个地方)|第二天|次日|转眼|不聊这个了|换个话题|先说到这|到此为止)/u;
const negatedSceneShiftCue = /(?:暂时|先|还)?(?:不想|不愿|不打算|不准备|不去|不走|不离开|不回|没走|没离开|没回|先不走|先不回|别走|别回)(?:这里|家)?/u;
// 独立短应允/决策（严格锚定分句边界，避免把“好冷啊/我好饿”里的程度副词“好”误判为答应，Codex M10-1）。
const standaloneAffirmation = /^(?:(?:我|咱|我们|咱们|那就|先|还是|现在|直接|一起|马上|立刻)?(?:好[的啊呀吧]?|行[啊吧]?|可以|愿意|答应|同意|成[了啊]?|没问题|就这么办|听你的|走吧|出发|动身|回去|进去|出去|来吧|跟[你他她]?走))$/u;
const standaloneConciseRefusal = /^(?:(?:我|咱|我们|咱们)?(?:不|不行|不要|不用|算了|不了|拒绝|别|免了|不去|不走|不进|不回|不出|不[拆开看要拿接留说问做买吃喝玩学写读][了啦吧]?))$/u;
const explicitDecisionVerb = /(?:^|[我咱我们咱们])(?:决定|选择|选[了这那第]|同意|答应|愿意|放弃|拒绝|算了|不了|走吧|就这么办|听你的)/u;
// 过滤 ICU 分词在问句结构中产生的伪客体（如“你要要不要”被切为“你要”“不要”，Codex M10-1）。
const choiceStopToken = /^(?:你|您|我|我们|咱们|他|她|它|这|那|这个|那个|这里|那里|现在|刚才|一下|一点|什么|怎么|为什么|你要|不要|要不|要不要|是否|是不是|能否|能不能|可不可以|可以吗|好吗|愿意|觉得|打算|准备|已经|还是|或者|但是|不过|如果|因为|所以|然后|就|都|也|再|先|吧|吗|呢|啊|呀|哦|了|的|地|得|打开|拆开|撕开|收下|接下|接过|拿起|拿走|留下|交出|回去|进去|出去|出发|蓝色|红色|白色|黑色|绿色|黄色|金色|银色|灰色|紫色|棕色|漂亮|好看|精致|旧的|新的|大的|小的|需要|必须|决定|选择|选好|同意|答应|拒绝|放弃|知道|不知道)$/u;
const choiceModifierPrefix = /^(?:蓝色|红色|白色|黑色|绿色|黄色|金色|银色|灰色|紫色|棕色|蓝|红|白|黑|绿|黄|金|银|灰|紫|棕|大|小|旧|新|那封|这封|那个|这个|那把|这把)/u;
const progressWordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

export function choiceCoreObjects(text: string): string[] {
  const norm = text.normalize("NFKC").toLowerCase();
  const tokens: string[] = [];
  for (const part of progressWordSegmenter.segment(norm)) {
    if (!part.isWordLike) continue;
    const raw = part.segment.trim();
    if (raw.length < 2 || choiceStopToken.test(raw)) continue;
    const stripped = raw.replace(choiceModifierPrefix, "").trim();
    const core = stripped.length >= 1 ? stripped : raw;
    if (!choiceStopToken.test(core) && !tokens.includes(core)) tokens.push(core);
  }
  // 兼容分词被拆为单字的核心宾语（如“那封蓝信”->“信”、“杯热茶”->“茶”），排除颜色与泛用虚字避免单色误命中。
  for (const match of norm.matchAll(/(?:[封把个件张条只杯碗瓶盒蓝红白黑绿黄金银热冷新旧大小])([\p{Script=Han}])(?=[？?。！!，,；;\s]|$)/gu)) {
    const ch = match[1]!;
    if (!/[色子的得地了着过吗呢啊呀哦吧要不是否一二三四五六七八九十]/u.test(ch) && !tokens.includes(ch)) {
      tokens.push(ch);
    }
  }
  return tokens;
}

/** 词边界匹配核心客体：单字客体（如“信”）须前面紧邻动作（含“拆开了”）/颜色/量词/指代且不落入“微信/短信/信息/信心”等无关复合词（Codex M10-1）。 */
function actionMatchesCoreObject(normAction: string, obj: string): boolean {
  if (obj.length >= 2) return normAction.includes(obj);
  const escaped = obj.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const lead = "(?:^|[\\s，,；;]|这|那|一|封|把|个|件|张|条|只|杯|碗|盒|蓝|红|白|黑|绿|黄|金|银|热|冷|新|旧|大|小|(?:拆开|打开|撕开|收下|拿走|接过|拆|撕|开|喝|吃)[了过]?|的)";
  const trail = "(?=$|[？?。！!，,；;\\s的了着过看看封件纸杯水袋子])";
  return new RegExp(`${lead}${escaped}${trail}`, "u").test(normAction);
}

const concreteVerbTargetCue = /(?:打开|拆开|撕开|收下|拿走|接过|拿起|喝|吃|关上|关掉)(?:了|一下|一点|一[个把封杯碗张件条只])?([\p{Script=Han}]{1,6})/u;
const choiceActionCue = /(?:打开|拆开|撕开|拆了|收下|接下|接过|拿起|拿走|留下|交出|回去|进去|出去|出发|走吧|喝|吃|签|选|(?<![需必重主])要(?![求紧点])|决定|同意|答应|拒绝|放弃|不拆|不开|不收|不要|不喝|不去)/u;
const pureObservationCue = /^(?:我|咱|我们|咱们)?(?:先)?(?:看[一]?看|瞧[一]?瞧|盯着|看着|望[着向]|打量|端详|摸[了摸]?|感受|觉得|感觉)|(?:真|好|挺|很|太)(?:漂亮|好看|精致|特别|奇怪|有趣|可爱|吓人|旧|新|冷|热|重|轻)/u;

function declarativeClauses(userText: string): string[] {
  // 按整句优先拦截条件假设与犹豫未决，避免“如果雨停了，我就拆开蓝信。”把后半句单独误判为已执行（Codex M10-1）。
  const out: string[] = [];
  for (const sent of userText.split(/(?<=[。！？!?\n])/u)) {
    const trimmedSent = sent.trim();
    if (!trimmedSent) continue;
    if (choiceConditionalCue.test(trimmedSent) || choiceHesitationCue.test(trimmedSent)) continue;
    const isWholeQuestion = /[？?]\s*[”」』’"]*$/u.test(trimmedSent);
    const subClauses = trimmedSent.split(/[，,；;]/u).map(c => c.replace(/[。！？!?\s”」』’"“「『‘]+$/gu, "").replace(/^[“「『‘"\s]+/gu, "").trim()).filter(Boolean);
    if (!isWholeQuestion) {
      out.push(...subClauses);
    } else if (subClauses.length > 1) {
      // 句尾是问句时，仅保留前面本身不带疑问词的陈述子句（如“我决定拆开，钥匙在哪？”中的“我决定拆开”）。
      for (const clause of subClauses.slice(0, -1)) {
        if (!/[？?]|吗$|呢$|是不是|要不要|能不能|谁|哪[里儿个]|什么|怎么|为什么/u.test(clause)) {
          out.push(clause);
        }
      }
    }
  }
  return out;
}

export type ChoiceStatus = "open" | "resolved" | "declined" | "deferred" | "skipped" | "invalidated";
export interface ChoiceTarget { text: string; status?: ChoiceStatus; sequence?: number }
export interface ChoiceResolution { index: number; target: string; status: ChoiceStatus; evidence: string }

function exactProposal(choices: readonly ChoiceTarget[], decision: string) {
  const matches = choices.flatMap(({ text }, i) => {
    const proposal = text.match(/(?:^|[：:“「『"])(?:你|您)(?:要不要|要|想|愿意|同意|打算|准备)(.+?)吗?[？?]$/u)?.[1];
    return proposal === decision ? [i] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** 只有玩家本人重新说出完整决定，才收起对应的旧拒绝。重问、点头、提及同一件东西都不够。 */
export function revisedChoice(choices: readonly ChoiceTarget[], userText: string): ChoiceResolution | undefined {
  if (!choices.some(c => c.status === "declined")) return;
  const evidence = directPlayerClauses(userText).clauses.at(-1);
  const decision = evidence?.match(/^我(?:现在)?(?:同意|答应|决定|愿意)(.+)$/u)?.[1];
  if (!decision || !evidence || choiceConditionalCue.test(userText) || choiceHesitationCue.test(userText)) return;
  const index = exactProposal(choices, decision);
  if (index === undefined || choices[index]!.status !== "declined") return;
  return { index, target: choices[index]!.text, status: "resolved", evidence };
}

export function playerQuestions(content: string, roleName?: string): string[] {
  if (!/[？?]/u.test(content)) return [];
  // 用演出时的署名规则定位问号。配角间的对白仍是正文，不据此要求玩家替他们决定。
  const others = /[：:]/u.test(content)
    ? segmentMessage(content, "story", [], roleName).filter(part => part.otherSpeaker) : [];
  const result = new Set<string>();
  for (const match of content.matchAll(/[^。！？!?\n]{1,140}[？?]/gu)) {
    const mark = match.index + match[0].length - 1;
    if (others.some(part => part.startOffset <= mark && mark < part.endOffset)) continue;
    const q = match[0].replace(/^[\s“「『"]+/u, "");
    if (/难道|岂|何必|何尝|谁不|怎么可能|不是.*吗|你好|早安|吃了吗|最近怎么样|还好吗|记得吗|知道吗|说过|转述|(?:路人|NPC|玩家|用户)[：:]/iu.test(q)) continue;
    if (/(?:你要|你会|你想)(?:睡了|睡觉|休息|吃饭|吃点什么|喝点什么|说什么|知道|觉得|记得|来了吗|回来了)吗[？?]$/u.test(q)) continue;
    // 问能力、感受、近况不代表把下一步交给玩家。反过来，请玩家授权也是真实选择。
    if (/^(?:你|您|他|她|我)?(?:现在)?还是|(?:你|您)(?:想我|想家|想起|会不会觉得|会不会想|会不会冷|会不会累)/u.test(q)) continue;
    if (/(?:你|您)(?:要|想|愿|肯|会(?:选择|怎么选|同意|接受|答应|拒绝|留下|离开|拆|签|跟我)|打算|准备|选|决定|同意|允许|接受|答应|去不去|跟不跟|留不留)|(?:我|我们)(?:能否|可以|能不能).{1,35}(?:吗|么|嘛|呢|吧)?[？?]$|要不要|愿不愿意|选哪|选谁|还是.{1,24}[？?]|是否(?:同意|接受|愿意)|(?:拆|签|开|去|收|进|留)不(?:拆|签|开|去|收|进|留)|(?:可以|能不能)让(?:我|他|她)|(?:我|我们).{1,28}(?:可以吗|好吗|行吗)/u.test(q)) result.add(q);
  }
  return [...result];
}

const refusal = /(?:别|不要|不许|不想|不愿|拒绝|不行|不拆|不开|不去|不同意|算了|^不$)/u;
const postponement = /(?:先别|暂时|稍后|待会|改天|以后再|先不|缓一缓|晚点|下次再)/u;

export function classifyUserChoiceResolution(choices: readonly ChoiceTarget[], userText: string,
  sequence?: number): ChoiceResolution[] {
  if (!choices.length) return [];
  // 在切分句子和匹配宾语之前厘清引语归属。否则配角的长答、嵌套转述会替玩家作决定。
  const clauses = declarativeClauses(storyChoiceSource(userText));
  if (!clauses.length) return [];
  const result = new Map<number, ChoiceResolution>();
  const joined = clauses.join("，");
  let spoken: Set<string> | undefined;
  const decide = (index: number, status: ChoiceStatus, evidence: string) =>
    result.set(index, { index, target: choices[index]!.text, status, evidence });
  for (const clause of clauses) {
    // 无引号的短答仍要核对是否为本人台词。本人拒绝同行也不等于切走场景。
    // 用来定位待选事项的动作也要保留否定。动词命中本身不表示同意。
    const action = clause.normalize("NFKC").toLowerCase();
    const ending = /(先别|别|不|决定|就|先)?(拆|撕|签|收|喝|吃|拿|开|去|进|留)(?:开|下|了|吧|啊|呀)?$/u.exec(action);
    const verb = ending?.[2];
    const shortRefusal = standaloneConciseRefusal.test(clause) || ending?.[1] === "不";
    const staying = negatedSceneShiftCue.test(clause);
    const refusalAction = clause.match(/^(?:我)?不(?:想|愿意|打算)?(.+)$/u)?.[1];
    if (shortRefusal || standaloneAffirmation.test(clause) || staying || refusalAction) {
      spoken ??= new Set(directPlayerClauses(userText).clauses);
      if (!spoken.has(clause)) continue;
    }
    const refused = refusalAction ? exactProposal(choices, refusalAction) : undefined;
    if (refused !== undefined) {
      decide(refused, "declined", clause);
      continue;
    }
    if (staying && !shortRefusal) continue;
    if (choiceSceneShiftCue.test(clause) || pureObservationCue.test(clause) ||
        /^(?:他|她|别人|听说|据说|你说)|(?:说过|问过)[：:]/u.test(clause)) continue;
    if (/(?:没有|还没|还未|仍未|仍没|暂未|暂没|尚未|并未|未曾|没把|没将|未把|未将|没能|没来得及|从未|没(?:拆|撕|签|收|喝|吃|拿|开|去|进|留))/u.test(clause)) continue;
    const hits = choices.flatMap((choice, i) => choiceCoreObjects(choice.text).some(o => actionMatchesCoreObject(action, o))
      ? [i] : []);
    // 同一动作可能对应不同对象。只有对象及其限定词能唯一定位时才处理。
    if (hits.length > 1) {
      const exact = hits.filter(i => [...choices[i]!.text.matchAll(/(?:蓝|红|白|黑|绿|黄|金|银|灰|紫|棕|大|小|旧|新)(?:色的?|的)?[\p{Script=Han}]{1,2}/gu)]
        .some(m => action.includes(m[0].replace(/[吗呢吧]$/u, ""))));
      if (exact.length === 1) hits.splice(0, hits.length, exact[0]!);
    }
    const byVerb = verb && action.length <= 6 ? choices.flatMap((c, i) => c.text.includes(verb) ? [i] : []) : [];
    const skip = /跳过|略过|不选了|放弃这/u.test(clause);
    const negative = refusal.test(clause) || shortRefusal;
    const defer = postponement.test(clause);
    const decision = negative || defer || skip || !!byVerb.length || standaloneAffirmation.test(clause) || explicitDecisionVerb.test(clause) ||
      choiceActionCue.test(clause) || /^(?:选|就选|我选)?(?:第[一二三四五六七八九十]+个|[A-D]|左边|右边|前者|后者)$/iu.test(clause);
    if (!decision) {
      if (hits.length === 1 && choices[hits[0]!]!.status === "deferred" && /再谈|再说|继续|回到|重新|现在/u.test(clause))
        decide(hits[0]!, "open", clause);
      continue;
    }
    let index = hits.length === 1 ? hits[0] : byVerb.length === 1 ? byVerb[0] : undefined;
    if (hits.length > 1 && index === undefined) continue;
    if (index === undefined && !hits.length) {
      const last = choices.length - 1;
      if (choices.length > 1 ||
          choices[last]?.status === "deferred" || (sequence && choices[last]?.sequence && sequence !== choices[last]!.sequence! + 1)) continue;
      const bare = standaloneAffirmation.test(clause) || shortRefusal || /^我决定了$/u.test(clause) ||
        /^(?:我选|就选|选)?(?:第[一二三四五六七八九十]+个|[A-D]|左边|右边|前者|后者)$/iu.test(clause);
      if (!bare && !skip && !defer && !/^(?:我)?(?:同意|答应|愿意|拒绝)$/u.test(clause)) continue;
      if ((clauses.length > 1 || !bare) && concreteVerbTargetCue.test(joined)) continue;
      if (verb && !choices[last]!.text.includes(verb) && !standaloneAffirmation.test(clause)) continue;
      index = last;
    }
    if (index === undefined) continue;
    decide(index, skip ? "skipped" : defer ? "deferred" : negative ? "declined" : "resolved", clause);
  }
  return [...result.values()];
}

// 只引用原话，不从问句推断行动结果、承诺或卡片阶段。
export function projectStoryProgress(windowId: string, lines: StoryLine[], sceneGeneration: number,
  changes: readonly { text: string; at: string }[], activeThreadIds: readonly string[]): StoryProgressProjection {
  const recent: { text: string; messageId: string | undefined }[] = [];
  const choices: ChoiceTarget[] = [];
  let last = changes.map(c => c.at).sort().at(-1);
  for (const line of lines) {
    const content = (line.status === "interrupted"
      ? line.content.match(/^[\s\S]*[。！？!?…][”」』’"]*/u)?.[0] : line.content)?.trim();
    if (!content) continue;
    if (line.sender === "user") {
      for (const hit of classifyUserChoiceResolution(choices, content).sort((a, b) => b.index - a.index)) {
        if (hit.status === "open" || hit.status === "deferred") choices[hit.index]!.status = hit.status;
        else choices.splice(hit.index, 1);
      }
    } else {
      for (const question of playerQuestions(content, line.roleName)) {
        const existing = choices.findIndex(c => c.text === question);
        if (existing >= 0) choices.splice(existing, 1);
        choices.push({ text: question });
      }
    }
    const excerpt = safeProgressExcerpt(content, 150);
    const label = line.sender === "user"
      ? (excerpt.truncated ? "玩家节选 " : "玩家原话 ")
      : (excerpt.truncated ? "已发表节选 " : "已发表 ");
    recent.push({ text: label + excerpt.text, messageId: line.messageId });
    if (!last || last < line.createdAt) last = line.createdAt;
  }
  const tail = recent.slice(-4);
  return {
    windowId, sourceSequence: lines.at(-1)?.sequence ?? 0, sceneGeneration,
    recentChanges: [...tail, ...changes.slice(0, 4)].map(c => c.text),
    recentMessageIds: tail.map(c => c.messageId),
    activeThreadIds, pendingPlayerChoices: choices.filter(c => c.status !== "deferred").map(c => c.text).slice(-2),
    ...(last && {lastMeaningfulChangeAt: last}),
  };
}
