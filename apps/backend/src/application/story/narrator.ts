import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { stageCuts } from "../../domain/story-stage.js";
import { aidPrompt, evolve, groundStoryNotes, restoreBefore, turnPrompt } from "../../domain/story-continuity.js";
import { excerptInterruptedFrames } from "../../domain/story-progress.js";
import { currentVolume, type Manuscript } from "../../domain/story-state.js";
import { seeksPastInput } from "../../domain/story-tracks.js";
import { reviewPrompt, parseReview } from "../../domain/story-review.js";
import { discussionPreview, discussionPrompt, parseDiscussion } from "../../domain/story-discussion.js";
import { StageDecoder, authorFrame, isUnauthorizedProtagonistLine, jsonObject, parsePatch, type StoryPatch } from "../../domain/story-writing.js";
import { titlePage, type ProjectProgress, type StoryEvent, type StoryFrame, type StoryOptions, type StoryProject, type StoryTurn, type TurnInput } from "../../domain/story.js";
import { consult, type StorySources } from "./research.js";
import { compose } from "./creative-partner.js";
import { developProject } from "./project.js";
import type { StoryLibrary } from "../../storage/story/story-library.js";
import { revisionConflict, type StoryStore } from "../../storage/story/story-store.js";
import { StoryModels, resolveStoryReasoningEffort, storyFailure } from "./model-runner.js";
import { checkNovelFacts, checkVisible, prepareScene, settleTraces, type PreparedScene } from "./event-scene.js";
import { finishTimeline, hiddenTerms, timeLabel } from "../../domain/novel-events.js";
import { extractBooks, trialWriting, type BookFile } from "./writing-workshop.js";
import type { ExtractionRequest, WritingStep, WritingTrial } from "../../domain/writing-workshop.js";

type Emit = (event: StoryEvent) => void;
type Anchor = NonNullable<TurnInput["anchor"]>;
type Operation = { controller: AbortController; done: Promise<unknown>; turnId?: string; keep?: Anchor };
interface ReadingSource {
  prepared?: PreparedScene;
  book: Manuscript;
  recent: StoryTurn[];
  before: StoryTurn;
  action: string;
  cut?: StoryTurn;
  rewrite: boolean;
}
export interface Publication {
  turn: StoryTurn;
  patch: StoryPatch;
  firstVisit: boolean;
}

function writer(options: StoryOptions) {
  if (!options.writer) throw new AppError(400, "STORY_NO_WRITER", "请先为本部故事选择文字服务和型号。");
  return options.writer;
}

function trimFrames(frames: StoryFrame[], anchor: Anchor): StoryFrame[] {
  const target = frames[anchor.frame];
  if (!target || !anchor.offset || anchor.offset > target.text.length ||
    /[\uDC00-\uDFFF]/u.test(target.text[anchor.offset] ?? "")) throw revisionConflict();
  return [...frames.slice(0, anchor.frame), { ...target, text: target.text.slice(0, anchor.offset) }];
}
function excerpt(frames: readonly StoryFrame[]) {
  return excerptInterruptedFrames(frames, 280);
}

/** 在旧版上做可丢弃的预演。只有新稿完整且版本仍匹配时，才会改动旧轮。 */
function sourceFor(store: StoryStore, request: TurnInput): ReadingSource {
  const { manuscript } = store.read();
  const { head } = manuscript;
  if (head.revision !== request.revision) throw revisionConflict();
  if (head.finished) throw new AppError(409, "STORY_FINISHED", "故事已经完结，请先开启续篇。");
  const volume = currentVolume(head);
  const before = store.latest();
  const recent = store.turns(volume.number, 18);
  if (request.kind === "rewrite") {
    const prior = store.previous(before.id);
    if (!prior || before.volume !== volume.number) throw new AppError(409, "STORY_REWRITE_UNAVAILABLE", "本卷还没有可改写的续写。");
    return { book: restoreBefore(manuscript, prior), before, recent: recent.slice(0, -1), action: before.action, rewrite: true };
  }
  const base = { book: manuscript, before, recent, action: request.text, rewrite: false };
  const anchor = request.anchor;
  if (!anchor || request.kind !== "speak" || before.volume !== volume.number) return base;
  if (anchor.turnId !== before.id) throw revisionConflict();
  const frames = trimFrames(before.frames, anchor);
  if (frames.length === before.frames.length && frames.at(-1)!.text === before.frames.at(-1)!.text) return base;
  const prior = store.previous(before.id);
  const book = prior ? restoreBefore(manuscript, prior) : manuscript;
  book.continuity.unsettled = true;
  const world = book.head.world;
  const summary = excerpt(frames);
  // 首轮没有前像。保留企划基础设定，但不能把尚未读到的结尾当作已经发生的经历。
  if (!prior) world.summary = summary;
  const cut: StoryTurn = { ...before, frames, summary, focus: world.focus, place: world.place,
    clock: world.clock, people: world.people.filter(p => p.present).map(p => p.name) };
  if (cut.cuts) cut.cuts = cut.cuts.filter(c => c.frame < frames.length);
  if (cut.arrival !== undefined && cut.arrival >= frames.length) delete cut.arrival;
  return { ...base, book, recent: [...recent.slice(0, -1), cut], cut };
}

function userFrame(text: string): StoryFrame { return { speaker: "我", text }; }

/** 删除模型越权输出的主角分镜后，按保留行号重映射 arrival/cuts/keyframe/shots（Codex B11-1）。 */
function remapPatchLineNumbers(patch: StoryPatch, lineMap: ReadonlyMap<number, number>): StoryPatch {
  if (!lineMap.size) return patch;
  const next: StoryPatch = { ...patch };
  if (next.arrival !== undefined && next.arrival > 0) {
    next.arrival = lineMap.get(next.arrival) ?? 0;
  }
  if (next.keyframe > 0) {
    next.keyframe = lineMap.get(next.keyframe) ?? 0;
  }
  if (next.cuts?.length) {
    next.cuts = next.cuts.flatMap(cut => {
      const mapped = lineMap.get(cut.line);
      return mapped !== undefined ? [{ ...cut, line: mapped }] : [];
    });
  }
  if (next.shots.length) {
    next.shots = [...new Set(next.shots.flatMap(shot => {
      const mapped = lineMap.get(shot);
      return mapped !== undefined ? [mapped] : [];
    }))];
  }
  return next;
}

const unauthorizedCommitmentCue = /(?:答应|同意|愿意|结婚|成婚|婚约|订婚|终身|定下|誓约|承诺|发誓|签字|签约|保证|永久放弃|卖掉)/u;
const droppedWordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
const droppedStopToken = /^(?:自己|主角|我们|咱们|他们|她们|彼此|已经|随后|于是|然后|此刻|目前|现在|这里|那里|这个|那个|一个|一次|因为|所以|但是|不过|如果|虽然|仍然|还是|就是|都是|也是|而且|并且|开始|继续|保持|显得|变得|表现|发生|结果|过程|情况|现场|经过|决定|准备|打算)$/u;

function extractDistinctHanWords(text: string): string[] {
  const words: string[] = [];
  for (const part of droppedWordSegmenter.segment(text.normalize("NFKC").toLowerCase())) {
    if (!part.isWordLike) continue;
    const token = part.segment.trim();
    if (token.length >= 2 && !droppedStopToken.test(token) && !words.includes(token)) words.push(token);
  }
  return words;
}

const highImpactRelationChars = /[嫁娶婚聘吻签卖杀绝誓辞弃离断]/gu;
const genericSubstantiveChar = /[的得地了着过在是和与跟对向给把被为于从到也都要会能可就才还再只又已刚正将未没不我你他她它这那有很更最太真好一个些件次上下前后左右里外中]/u;
const nonAffirmativeClauseCue = /[？?]|(?:吗|呢)[。！!”’」』"]*$|要不要|是不是|能否|能不能|可以吗|问[我你他她]?是否|是否愿意|愿不愿意|询问|问起|试探|(?:不愿意|不同意|不答应|不想|绝不|决不|拒绝|并没有|并未|没|没有|未曾|未|不|别|不要|摇头|摇了摇头|摆手|如果|假如|要是|万一|除非)/u;
// 单方面意愿、求婚、提议或仅“提起某事”均不构成已成立的双向既成事实（Codex B11-1）。
const nonFactualWishOrMentionCue = /(?:想|想要|仍想|还想|希望|渴望|打算|准备|计划|提议|提出|请求|恳求|央求|求婚|示爱|提起|提到|谈起|说起|聊起|问起|试图|试着|参加|出席|观礼|围观)/u;
const playerRefusalCue = /(?:不愿意|不同意|不答应|不想|绝不|决不|拒绝|不会|不能|不要|不接受|摇头|摇了摇头|摆手|反对|放弃|算了|不了)/u;

interface FactualKeptClause {
  text: string;
  hasMe: boolean;
}

const observerWrapperPrefix = /^(?:我|我们|咱|咱们)(?:只是|静静地?|默默地?|悄悄地?|在一旁|在旁边|在场|站在旁边|坐在一旁)?(?:看着|望着|盯着|看见|看到|听着|听说|听到|目睹|见证|陪着|在旁|在场|站在|坐在)(?:着)?/u;
const locativeMePhrase = /[在对给向](?:我|我们|咱|咱们)(?:面前|眼前|身旁|旁边|身边|跟前|这里|那里|看来|眼里|心中|心里|来说)/gu;
const transitionPrefix = /^(?:后来|然后|接着|随后|于是|最后|终于|接着又|又|便|就|也|还)/u;
const localNonAffirmativeBefore = /(?:不愿意|不同意|不答应|不想|绝不|决不|拒绝|并没有|并未|没|没有|未曾|未|不|别|不要|问[我你他她]?是否|是否愿意|愿不愿意|如果|假如|要是|万一|除非)(?:(?![就却但仍还已直接照样了完过，,；;。！？!?\n])[^，,；;。！？!?\n]){0,8}$/u;

function hasThirdPartyBilateralPair(text: string): boolean {
  for (const m of text.matchAll(/(他|她|对方|[\p{Script=Han}]{2,3})(?:和|与|跟)(他|她|对方|[\p{Script=Han}]{2,3})/gu)) {
    const left = m[1] ?? "";
    const right = m[2] ?? "";
    if (!/[我咱]/u.test(left) && !/[我咱]/u.test(right)) return true;
  }
  return false;
}

function isOccurrenceLocallyNonAffirmative(clause: string, index: number): boolean {
  if (/[？?]\s*$/u.test(clause) || /(?:吗|呢)\s*$/u.test(clause)) return true;
  const before = clause.slice(Math.max(0, index - 14), index);
  return localNonAffirmativeBefore.test(before);
}

function extractFactualKeptClauses(keptFrames: readonly StoryFrame[], knownPeople: readonly string[]): FactualKeptClause[] {
  const clauses: FactualKeptClause[] = [];
  const otherActorPrefix = new RegExp(
    `^(?:他|她|对方|[小老阿][\\p{Script=Han}]${knownPeople.length ? `|${knownPeople.map(p => p.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")}` : ""})`,
    "u",
  );
  for (const frame of keptFrames) {
    // 非主角独立台词（如【秦青】“我想和你结婚。”）仅表达配角单方面想法，不直接证明主角已同意或既成事实。
    if (frame.speaker && frame.speaker !== "我") continue;
    for (const seg of frame.text.split(/(?<=[。！？!?\n])/u)) {
      const s = seg.trim();
      if (!s || nonAffirmativeClauseCue.test(s) || nonFactualWishOrMentionCue.test(s)) continue;
      // 句首为观察/在场主语（如“我看着秦青和小王结婚”“我在场，后来秦青和小王结婚”）绝不向后续第三人称分句传递第一人称当事身份（Codex B11-1）。
      const sentenceStartsWithMe = /^(?:我|我们|咱|咱们)(?!的)/u.test(s) && !observerWrapperPrefix.test(s);
      for (const rawClause of s.split(/[，,；;]/u)) {
        const cleanClause = rawClause.replace(/[。！？!?\s]+$/gu, "").trim();
        if (!cleanClause) continue;
        const normClause = cleanClause.normalize("NFKC").toLowerCase();
        const strippedForMe = normClause.replace(observerWrapperPrefix, "").replace(locativeMePhrase, "");
        const thirdPartyPair = hasThirdPartyBilateralPair(strippedForMe);
        const explicitMe = /(?:我|咱)/u.test(strippedForMe) && !thirdPartyPair;
        const clauseCore = cleanClause.replace(transitionPrefix, "").trim();
        const inheritsMe = sentenceStartsWithMe && !thirdPartyPair && !otherActorPrefix.test(clauseCore);
        clauses.push({ text: normClause, hasMe: explicitMe || inheritsMe });
      }
    }
  }
  return clauses;
}

function extractClauseActors(clause: string, knownPeople: readonly string[]): string[] {
  const norm = clause.normalize("NFKC").toLowerCase();
  const actors: string[] = [];
  for (const name of knownPeople) {
    const clean = name.trim().normalize("NFKC").toLowerCase();
    if (clean && norm.includes(clean) && !actors.includes(clean)) actors.push(clean);
  }
  for (const m of norm.matchAll(/[小老阿][\p{Script=Han}]/gu)) {
    const token = m[0]!;
    if (!actors.includes(token)) actors.push(token);
  }
  return actors;
}

function buildPriorSentenceSet(priorSource: string): Set<string> {
  const set = new Set<string>();
  for (const line of priorSource.split(/\n+/u)) {
    for (const seg of line.split(/(?<=[。！？!?；;])/u)) {
      const norm = seg.normalize("NFKC").toLowerCase().trim();
      if (norm) set.add(norm);
    }
  }
  return set;
}

/** 逐句逐分句及逐命中位校验场记，拦截被删越权台词、无逗号混合肯定与否定句（如“我和秦青结婚了没办婚礼。”）以及观察者/关系主体错配（如“我看着秦青和小王结婚”被改写为“我和秦青结婚”）（Codex B11-1）。 */
function sentenceViolatesDropped(
  sentence: string,
  droppedTexts: readonly string[],
  keptSource: string,
  factualKeptClauses: readonly FactualKeptClause[],
  priorSource: string,
  priorSentenceSet: ReadonlySet<string>,
  playerAction: string,
  knownPeople: readonly string[],
): boolean {
  const normText = sentence.normalize("NFKC").toLowerCase().trim();
  if (!normText) return false;
  const normKept = keptSource.normalize("NFKC").toLowerCase();
  const normFactualKept = factualKeptClauses.map(c => c.text).join("\n");
  const normPrior = priorSource.normalize("NFKC").toLowerCase();
  // 仅完整句精确沿用历史记录时放行，禁止局部子串截取历史否定/假设句免检（Codex B11-1）。
  if (priorSentenceSet.has(normText)) return false;
  const normAllowed = normKept + "\n" + normPrior;
  const droppedHasCommitment = droppedTexts.some(d => unauthorizedCommitmentCue.test(d) || /[嫁娶婚聘吻签卖杀绝誓辞弃离断]/u.test(d));
  const normAction = playerAction.normalize("NFKC").toLowerCase();
  const playerRefused = Boolean(playerAction && playerRefusalCue.test(playerAction));

  const clauses = sentence
    .split(/[，,；;。！？!?\n]/u)
    .map(c => c.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    const normClause = clause.normalize("NFKC").toLowerCase();
    const clauseIsAffirmative = !nonAffirmativeClauseCue.test(clause);
    // 0) 玩家明确拒绝保护（按每个高影响字/承诺词的局部极性独立判断）：即使同一分句无逗号后接“没办婚礼”，前部的“结婚”仍属肯定断言并立即拦截。
    if (playerRefused) {
      for (const m of clause.matchAll(highImpactRelationChars)) {
        if (!isOccurrenceLocallyNonAffirmative(clause, m.index ?? 0) && normAction.includes(m[0]!)) return true;
      }
      for (const w of extractDistinctHanWords(clause)) {
        const idx = normClause.indexOf(w);
        if (
          idx >= 0 &&
          !isOccurrenceLocallyNonAffirmative(clause, idx) &&
          normAction.includes(w) &&
          (unauthorizedCommitmentCue.test(w) || /[嫁娶婚聘吻签卖杀绝誓辞弃离断]/u.test(w) || droppedTexts.some(d => d.includes(w)))
        ) {
          return true;
        }
      }
    }
    // 1) 肯定事实分句中的高影响关系/承诺须在同一条严格事实分句中核验成立状态与关系主体一致（禁止观察者或第三方配对被改写为“我和秦青结婚”）。
    const clauseHasMe = /(?:我|咱)/u.test(normClause);
    const clauseActors = extractClauseActors(clause, knownPeople);
    const hasAlignedFactualClause = (predicate: (fc: FactualKeptClause) => boolean) =>
      factualKeptClauses.some(
        fc => predicate(fc) && (!clauseHasMe || fc.hasMe) && clauseActors.every(actor => fc.text.includes(actor)),
      );
    if (droppedHasCommitment) {
      for (const cm of clause.matchAll(new RegExp(unauthorizedCommitmentCue.source, "gu"))) {
        const occAffirmative = !isOccurrenceLocallyNonAffirmative(clause, cm.index ?? 0);
        if (occAffirmative) {
          if (!hasAlignedFactualClause(fc => unauthorizedCommitmentCue.test(fc.text))) return true;
        } else if (!unauthorizedCommitmentCue.test(keptSource)) {
          return true;
        }
      }
    }
    for (const m of clause.matchAll(highImpactRelationChars)) {
      const ch = m[0]!;
      const occAffirmative = !isOccurrenceLocallyNonAffirmative(clause, m.index ?? 0);
      if (occAffirmative) {
        if (!hasAlignedFactualClause(fc => fc.text.includes(ch))) return true;
      } else if (!normKept.includes(ch)) {
        return true;
      }
    }
    // 2) 直接或分段引用被删台词，以及肯定分句复述被删台词中的核心主题词却未在严格事实保留正文中证实
    const groundingForClause = clauseIsAffirmative ? normFactualKept : normKept;
    for (const dropped of droppedTexts) {
      const clean = dropped.replace(/^["'“‘「『＂＇]+|["'”’」』＂＇]+$/gu, "").trim();
      if (clean.length >= 3) {
        const normClean = clean.normalize("NFKC").toLowerCase();
        if (normClause.includes(normClean) && !groundingForClause.includes(normClean)) return true;
      }
      const segs = clean.split(/[，,。！？!?；;\s]+/u).map(s => s.trim()).filter(s => s.length >= 3);
      for (const seg of segs) {
        const normSeg = seg.normalize("NFKC").toLowerCase();
        if (normClause.includes(normSeg) && !groundingForClause.includes(normSeg)) return true;
      }
      for (const word of extractDistinctHanWords(clean)) {
        const idx = normClause.indexOf(word);
        if (idx >= 0 && !isOccurrenceLocallyNonAffirmative(clause, idx) && !normPrior.includes(word) && !normFactualKept.includes(word)) {
          return true;
        }
      }
    }
  }
  // 3) 一旦本轮发生了越权对白拦截，要求场记新句子中的全部实质性词元与单字实词都在允许上下文中可核对，杜绝同义改写偷渡正史。
  const words = extractDistinctHanWords(sentence);
  if (words.some(w => !normAllowed.includes(w))) return true;
  for (const ch of Array.from(normText)) {
    if (/\p{Script=Han}/u.test(ch) && !genericSubstantiveChar.test(ch) && !normAllowed.includes(ch)) {
      return true;
    }
  }
  return false;
}

function sanitizePatchAgainstDropped(
  patch: StoryPatch,
  droppedTexts: readonly string[],
  keptFrames: readonly StoryFrame[],
  priorSource = "",
  playerAction = "",
  knownPeople: readonly string[] = [],
): StoryPatch {
  if (!droppedTexts.length) return patch;
  const keptSource = keptFrames.map(f => f.text).join("\n");
  const factualKeptClauses = extractFactualKeptClauses(keptFrames, knownPeople);
  const priorSentenceSet = buildPriorSentenceSet(priorSource);
  const violates = (text: string) =>
    text
      .split(/(?<=[。！？!?\n])/u)
      .map(s => s.trim())
      .filter(Boolean)
      .some(s => sentenceViolatesDropped(s, droppedTexts, keptSource, factualKeptClauses, priorSource, priorSentenceSet, playerAction, knownPeople));
  const filterSentences = (value: string | undefined): string | undefined => {
    if (!value) return value;
    const kept = value
      .split(/(?<=[。！？!?\n])/u)
      .map(s => s.trim())
      .filter(s => s && !violates(s));
    return kept.join("").trim() || undefined;
  };
  const next: StoryPatch = { ...patch };
  // beat 与 summary/memory/backstage 保持一致的逐句过滤，过滤后为空再回退保留正文摘录（Codex B11-1）。
  next.beat = filterSentences(next.beat) || excerpt(keptFrames);
  next.summary = filterSentences(next.summary);
  next.memory = filterSentences(next.memory);
  next.backstage = filterSentences(next.backstage);
  next.party = filterSentences(next.party);
  next.background = filterSentences(next.background);
  next.visual = filterSentences(next.visual);
  if (next.place && violates(next.place)) {
    delete next.place;
    next.arrival = 0;
  }
  if (next.clock && violates(next.clock)) {
    delete next.clock;
  }
  if (next.focus && violates(next.focus)) {
    next.focus = "";
  }
  if (next.intentQuote && violates(next.intentQuote)) {
    delete next.intentQuote;
  }
  if (next.direction && violates(next.direction)) {
    delete next.direction;
    delete next.intentQuote;
    if (next.intent === "choose" || next.intent === "interest") next.intent = "same";
  }
  if (next.present?.length) {
    next.present = next.present.filter(name => !violates(name));
  }
  if (next.cuts?.length) {
    next.cuts = next.cuts
      .map(cut => {
        const cleanPlace = cut.place && !violates(cut.place) ? cut.place : undefined;
        const cleanPeople = cut.people ? cut.people.filter(name => !violates(name)) : undefined;
        const sanitizedCut: NonNullable<StoryPatch["cuts"]>[number] = { line: cut.line };
        if (cleanPlace) sanitizedCut.place = cleanPlace;
        if (cleanPeople?.length) sanitizedCut.people = cleanPeople;
        if (cut.environment !== undefined) sanitizedCut.environment = cut.environment;
        return sanitizedCut;
      })
      .filter(cut => Boolean(cut.place || cut.environment || cut.people?.length));
  }
  next.facts = next.facts.filter(
    f => !violates(f.subject) && !violates(f.detail),
  );
  next.lore = next.lore.filter(
    article =>
      !violates(article.title) &&
      !violates(article.category) &&
      !violates(article.text) &&
      !(article.keywords ?? []).some(k => violates(k)),
  );
  next.people = next.people
    .filter(person => !violates(person.name))
    .map(person => {
      const updated = { ...person };
      if (updated.evidence && violates(updated.evidence)) {
        delete updated.evidence;
        delete updated.bond;
      }
      if (updated.bond && violates(updated.bond)) {
        delete updated.bond;
      }
      if (updated.condition && violates(updated.condition)) {
        delete updated.condition;
      }
      if (updated.identity && violates(updated.identity)) {
        delete updated.identity;
      }
      if (updated.appearance && violates(updated.appearance)) {
        delete updated.appearance;
      }
      if (updated.nature && violates(updated.nature)) {
        delete updated.nature;
      }
      return updated;
    });
  return next;
}

const ideaFormat = z.object({ ideas: z.array(z.string().trim().min(1).max(800)).min(1).max(6) });
const volumeFormat = z.object({ title: z.string().trim().min(1).max(160), outline: z.string().trim().max(3000),
  chronicle: z.string().trim().min(1).max(16000) });

export class StoryNarrator {
  private readonly running = new Map<string, Operation>();
  private closed = false;
  constructor(private readonly library: StoryLibrary, private readonly models: StoryModels, private readonly now: () => Date,
    readonly sources: StorySources) {}

  busy(key: string) { return this.running.has(key); }
  extract(files: BookFile[], input: ExtractionRequest, signal: AbortSignal, progress: (step: WritingStep) => void) {
    return this.run("writing", signal, op =>
      extractBooks(this.models, this.library.writing, files, input, op.controller.signal, progress));
  }
  tryWriting(input: WritingTrial, signal: AbortSignal, progress: (step: WritingStep) => void) {
    return this.run("writing", signal, op => trialWriting(this.models, input, op.controller.signal, progress));
  }
  private run<T>(key: string, signal: AbortSignal, work: (op: Operation) => Promise<T>): Promise<T> {
    if (this.closed || this.running.has(key)) throw new AppError(409, "STORY_BUSY", "上一次请求还在处理中。");
    const op: Operation = { controller: new AbortController(), done: Promise.resolve() };
    const abort = () => op.controller.abort();
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    this.running.set(key, op);
    const done = Promise.resolve().then(() => work(op)).finally(() => {
      signal.removeEventListener("abort", abort);
      this.running.delete(key);
    });
    op.done = done;
    return done;
  }

  async stop(id: string, turnId: string, keep?: Anchor): Promise<void> {
    const op = this.running.get(id);
    if (!op || op.turnId !== turnId) return;
    if (keep && keep.turnId === turnId) op.keep = keep;
    op.controller.abort();
    await op.done.catch(() => undefined);
  }
  async close() {
    this.closed = true;
    for (const op of this.running.values()) op.controller.abort();
    await Promise.allSettled([...this.running.values()].map(op => op.done));
  }

  discuss(draft: StoryProject, signal: AbortSignal, preview?: (value: string) => void) {
    const prompt = discussionPrompt(draft);
    return this.run("project", signal, async op => {
      const workspace = this.library.workspace(draft, op.controller.signal);
      const research = await consult(this.sources, draft, op.controller.signal);
      workspace.check();
      const text = await compose(this.models, { owner: "project", volume: 0, purpose: "discuss", model: writer(draft.options),
        reasoningEffort: resolveStoryReasoningEffort("discuss", draft.options),
        signal: op.controller.signal, ...prompt, ...(preview ? { onText: discussionPreview(preview) } : {}) },
        workspace, research ? { ...draft, research } : draft);
      return { ...parseDiscussion(text, draft.idea, draft.options.artStyle), ...(research && { research }) };
    });
  }

  propose(draft: StoryProject, instruction: string, signal: AbortSignal, progress?: (value: ProjectProgress) => void) {
    if (!draft.idea.trim()) throw new AppError(400, "STORY_IDEA_REQUIRED", "请先与创作搭档确定故事构想。");
    return this.run("project", signal, async op => {
      const workspace = this.library.workspace(draft, op.controller.signal);
      const input = { ...draft, message: "" };
      const research = draft.research?.status ? draft.research : await consult(this.sources, input, op.controller.signal);
      workspace.check();
      if (research && research !== draft.research) progress?.({ research, stage: "已整理原作资料" });
      return developProject(this.models, writer(draft.options), research ? { ...draft, research } : draft, instruction,
        op.controller.signal, workspace, progress);
    });
  }

  review(id: string | null, revision: number, request: string, signal: AbortSignal) {
    const owner = id ?? "project";
    return this.run(owner, signal, async op => {
      const token = op.controller.signal;
      const current = () => {
        if (id === null) {
          const saved = this.library.project();
          if (saved.revision !== revision || !saved.draft?.plan) throw revisionConflict();
          return { draft: saved.draft, plan: saved.draft.plan, volume: 0 };
        }
        const { head } = this.library.get(id).read().manuscript;
        if (head.revision !== revision) throw revisionConflict();
        const volume = currentVolume(head);
        const plan = { ...head.page, world: head.world, volume: volume.title, outline: volume.outline, opening: [] };
        const draft = { options: head.options, research: { online: false, sources: this.library.get(id).sources() }, idea: head.volumes.map(v => v.chronicle).join("\n").slice(-12000), plan };
        return { draft, plan, volume: volume.number };
      };
      const { draft, plan, volume } = current();
      const check = () => { token.throwIfAborted(); current(); };
      const reviewModel = writer(draft.options);
      const rawReviewBudget = this.models.inputBudgetFor(reviewModel, "world");
      const reviewBudget = rawReviewBudget ? {
        ...rawReviewBudget,
        ...(rawReviewBudget.maxInputTokens === undefined ? {} : { maxInputTokens: Math.max(512, rawReviewBudget.maxInputTokens - 1200) }),
        ...(rawReviewBudget.maxInputChars === undefined ? {} : { maxInputChars: Math.max(1200, rawReviewBudget.maxInputChars - 3600) }),
      } : undefined;
      const prompt = reviewPrompt(titlePage.parse(plan), plan.world, draft.idea + "\n" + plan.outline, request, false, reviewBudget);
      const result = await compose(this.models, { ...prompt, owner, volume, signal: token, purpose: "world",
        model: reviewModel, reasoningEffort: resolveStoryReasoningEffort("world", draft.options) },
        { check, resume: () => null, save: () => {} }, draft, { review: true });
      check();
      return parseReview(result, plan.world);
    });
  }

  assist(id: string, purpose: "ideas" | "chronicle", revision: number, signal: AbortSignal, anchor?: Anchor) {
    return this.run(id, signal, async op => {
      const store = this.library.get(id);
      const { manuscript } = store.read();
      if (manuscript.head.revision !== revision) throw revisionConflict();
      let volume = currentVolume(manuscript.head).number;
      let book = manuscript;
      let recent = store.turns(volume, 16);
      let headers = store.headers().filter(h => h.volume === volume);
      // 行动灵感严格按当前阅读锚点截断未读分镜并还原对应历史原稿（含开篇首轮与 16 轮以前的任意有效锚点），防止提前剧透。
      if (purpose === "ideas" && anchor) {
        const target = store.turn(anchor.turnId);
        if (!target) throw revisionConflict();
        const frames = trimFrames(target.frames, anchor);
        const latest = store.latest();
        const atLatestEnd = target.id === latest.id &&
          frames.length === target.frames.length &&
          frames.at(-1)!.text === target.frames.at(-1)!.text;
        if (!atLatestEnd) {
          volume = target.volume;
          const prior = store.previous(target.id);
          // 开篇首轮没有前像，必须取首轮结束时（即第 2 轮的 previous）的历史原稿，绝不能克隆含未来事实的最新稿件。
          const base = prior ?? store.manuscriptAtTurn(target.sequence);
          book = restoreBefore(manuscript, base);
          // 跨卷回看历史锚点时，同时裁掉未来卷目录与目标卷终结编年史，防止后续卷标题或收尾剧透泄漏。
          book.head.volumes = base.head.volumes
            .filter(v => v.number <= target.volume)
            .map(v => v.number === target.volume ? { ...v, chronicle: "" } : v);
          book.continuity.unsettled = true;
          const world = book.head.world;
          const summary = excerpt(frames);
          if (!prior) world.summary = summary;
          const cut: StoryTurn = {
            ...target,
            frames,
            summary,
            focus: world.focus,
            place: world.place,
            clock: world.clock,
            people: world.people.filter(p => p.present).map(p => p.name),
          };
          if (cut.cuts) cut.cuts = cut.cuts.filter(c => c.frame < frames.length);
          if (cut.arrival !== undefined && cut.arrival >= frames.length) delete cut.arrival;
          recent = [...store.turnsBefore(target.volume, target.sequence, 15), cut];
          headers = store.headers().filter(h => h.volume === target.volume && h.sequence < target.sequence);
        }
      }
      const assistModel = writer(book.head.options);
      const data = jsonObject(await this.models.text({ owner: id, volume, purpose, model: assistModel,
        reasoningEffort: resolveStoryReasoningEffort(purpose, book.head.options),
        signal: op.controller.signal, ...aidPrompt(book, recent, headers, purpose, "", undefined, this.models.inputBudgetFor(assistModel, purpose)) }));
      const valid = (purpose === "ideas" ? ideaFormat : volumeFormat).safeParse(data);
      if (!valid.success) throw new AppError(502, "STORY_FORMAT", "辅助内容不完整，请重试。");
      if (book.continuity.timeline) {
        const visible = JSON.stringify([book.head.page, book.head.world, recent.flatMap(t => t.frames.filter(f => f.speaker !== "我"))]);
        const terms = hiddenTerms(store.original(), book.continuity.timeline, visible);
        const text = JSON.stringify(valid.data);
        if (terms.some(t => text.includes(t))) throw new AppError(409, "STORY_EVENT_SPOILER", "建议涉及尚未获知的信息，已拦下。");
      }
      return valid.data;
    });
  }

  turn(id: string, request: TurnInput, emit: Emit, signal: AbortSignal): Promise<Publication | undefined> {
    return this.run(id, signal, async op => {
      const store = this.library.get(id);
      const requestId = op.turnId = request.requestId;
      const fingerprint = createHash("sha256").update(JSON.stringify(request)).digest("hex");
      const existing = store.request(requestId);
      if (existing) {
        if (existing.fingerprint === fingerprint && existing.status === "published") return undefined;
        throw new AppError(409, "STORY_REQUEST_CONFLICT", "本次操作已结束或参数不一致，请重新发起。");
      }
      const source = sourceFor(store, request);
      if (request.kind === "continue" && source.book.continuity.awaiting) {
        throw new AppError(409, "STORY_CHOICE_REQUIRED", "这里需要你决定。可以提问、拒绝，或说出自己的打算。");
      }
      const { head } = source.book;
      const options = head.options;
      const model = writer(options);
      const volume = currentVolume(head).number;
      // 正常续写保留 source.before（尤其是新卷第一轮时 source.before 是上一卷末段，跨卷追溯须可读回，Codex M8-5）；仅重写或截断时排除原轮。
      const excludeBefore = source.rewrite || Boolean(source.cut);
      const allHeaders = store.headers().filter(h =>
        h.volume <= volume &&
        (!excludeBefore || h.id !== source.before.id) &&
        (!source.rewrite || h.sequence < source.before.sequence),
      );
      const headers = allHeaders.filter(h => h.volume === volume && h.id !== source.before.id);
      const controller = op.controller;
      const task = { owner: id, volume, signal: controller.signal };
      store.start(requestId, "turn", fingerprint, this.now().toISOString());
      const frames = source.action ? [userFrame(source.action)] : [];
      const publish = (line: StoryFrame) => {
        frames.push(line);
        store.checkpoint(requestId, JSON.stringify(frames));
        emit({ type: "frame", frame: line, turnId: requestId });
      };
      try {
        const recoverableDirectorError = (error: unknown) =>
          ["STORY_TIMEOUT", "STORY_INCOMPLETE", "STORY_FORMAT", "STORY_RATE_LIMIT", "STORY_MODEL_FAILED", "STORY_CONTEXT_FULL"]
            .includes(storyFailure(error).code);
        let analysisFallbackUsed = false;
        const makeAnalysisJudge = (purpose: "event" | "fact-check", allowDirector: boolean) => {
          const effort = resolveStoryReasoningEffort(purpose, options);
          const writerJudge = (p: { system: string; user: string }) =>
            this.models.text({ ...task, model, purpose, reasoningEffort: effort, ...p });
          if (!allowDirector || !options.director || analysisFallbackUsed) {
            return { primary: writerJudge, fallback: undefined };
          }
          const primary = (p: { system: string; user: string }) =>
            this.models.text({ ...task, model: options.director!, purpose,
              reasoningEffort: resolveStoryReasoningEffort(purpose, options, "director"), ...p });
          const fallback = options.fallback
            ? (p: { system: string; user: string }) => {
                if (!analysisFallbackUsed) {
                  analysisFallbackUsed = true;
                  emit({ type: "notice", message: "独立分析模型暂时无法回应，已切换为执笔模型继续核对。" });
                }
                return writerJudge(p);
              }
            : undefined;
          return { primary, fallback };
        };
        let direction = "";
        if (source.book.continuity.timeline) {
          emit({ type: "notice", message: "正在核对原作时间线与现场见闻…" });
          const original = store.original();
          const jump = source.rewrite ? source.before.advanceMinutes : request.advanceMinutes;
          const eventJudges = makeAnalysisJudge("event", true);
          source.prepared = await prepareScene(
            original,
            source.book,
            source.recent,
            source.action,
            jump,
            eventJudges.primary,
            (batchIndex, totalBatches) => {
              if (totalBatches > 1) {
                emit({ type: "notice", message: `正在核对原作事件（${batchIndex}/${totalBatches}）…` });
              }
            },
            eventJudges.fallback,
          );
        }
        if (options.director) {
          try {
            direction = await this.models.text({ ...task, purpose: "director", model: options.director,
              reasoningEffort: resolveStoryReasoningEffort("director", options, "director"),
              ...aidPrompt(source.book, source.recent, headers, "director", source.action, source.prepared?.directorGuide,
                this.models.inputBudgetFor(options.director, "director")) });
            if (!direction.trim()) throw new AppError(502, "STORY_FORMAT", "未收到导演意见。");
          } catch (error) {
            // 允许独立导演回退时，导演小上下文超限（STORY_CONTEXT_FULL）同样回退由执笔统筹，避免阻断正常续写。
            if (!options.fallback || !recoverableDirectorError(error)) throw error;
            emit({ type: "notice", message: "独立导演暂时无法回应，这次由执笔模型统筹。" });
          }
        }
        // 旧输入只在事件裁决和导演完成后供执笔查证，重写时永不读回正在被替换的段落；新卷首轮允许查回上一卷末段（Codex M8-5）。
        const before = source.recent[0]?.sequence ?? (source.rewrite ? source.before.sequence : source.before.sequence + 1);
        const recall = seeksPastInput(source.action);
        const earlier = recall && allHeaders.some(h => h.sequence < before)
          ? store.priorInputs(volume, before, { crossVolume: true }) : [];
        const earlierHeaders = recall
          ? allHeaders.filter(h => h.volume < volume && h.sequence < before) : [];
        const writeBudget = this.models.inputBudgetFor(model, "write");
        const buildWritePrompt = (reserveTokens = 0, reserveChars = 0) => turnPrompt(
          source.book, source.recent, headers, source.action, direction, source.prepared?.guide, earlier,
          recall ? id => store.turn(id) : undefined,
          writeBudget === undefined ? undefined : {
            ...writeBudget,
            ...(writeBudget.maxInputTokens === undefined ? {} : { maxInputTokens: Math.max(512, writeBudget.maxInputTokens - reserveTokens) }),
            ...(writeBudget.maxInputChars === undefined ? {} : { maxInputChars: Math.max(1024, writeBudget.maxInputChars - reserveChars) }),
          },
          earlierHeaders,
        );
        const prompt = buildWritePrompt();
        const held: StoryFrame[] = [];
        let lastDroppedTexts: string[] = [];
        let lastEnteredRecord = false;
        const priorContextSource = [
          head.page.protagonist,
          head.world.summary,
          head.world.party,
          head.world.background,
          source.book.continuity.memory,
          source.book.continuity.backstage,
          ...head.world.people.map(p => p.name),
        ].join("\n");
        const knownPeopleNames = head.world.people.map(p => p.name);
        // Codex M11-2 & RP 自由度平衡：
        // - 正常发布路径（模型合法产出场记）：仅拦截明确未决/沉默/权衡与纯信息追问，把创意/文学性表态（如“我把船票撕成两半扔进海里”）的解释权交给模型，避免白名单过度防御误锁扮演；
        // - 补提发布路径（原 @@ 场记损坏/截断由辅助模型事后猜测）：额外要求玩家输入具备明确决策或实质性第三方案依据，防止补提漏填 invite 静默解开重大抉择锁。
        const explicitUndecidedChoiceCue =
          /(?:还没(?:有)?|没(?:有)?|尚未|暂未|暂不|未)(?:想好|想清楚|想明白|(?:做|作|下|拿)(?:出|定|好)?(?:决定|决断|选择|主意)|决定|决断|选择|选好?|拿定主意|打定主意|答复|回应|作答|表态|回答|下定决心)|拿不定主意|不确定|不知道(?:到底|究竟)?(?:应不应该|值不值得|要不要|该不该|是不是|去不去|留不留|怎么选|选哪|选什么|怎么办|如何选|该|要)|(?:还在|正在|在|先|再)?(?:想想|想一想|思考|考虑(?!(?:好了|清楚了|明白了|定了|完了|妥了))|犹豫|纠结|权衡|斟酌|琢磨|观望|再看看)|再决定|再选|再说|容我想想|等等再说|等(?:着)?(?:[他她你它]|对方|[\p{Script=Han}]{2,3})(?:先)?(?:说完|回答|答复|作答|回应|表态|开口|决定)|先等等|等一下|沉默|不语|没说话|没有说话|一言不发|没作声|没开口|默不作声|静静看|看着不语|不做声/u;
        const settledDecisionClauseCue =
          /(?:考虑|想|思考|权衡|斟酌)(?:好了|清楚了|明白了|定了|妥了)|(?:^|但|但是|不过|可是|现在|终于|最终|还是|我|咱)(?:决定|选择|选定了?|就选|答应|同意|接受|拒绝|放弃|不去了|留下|出发|动身|走吧|签字|就这么办)/u;
        const infoSeekingQuestionCue =
          /(?:问|打听|了解|听听|看看|确认|查|搞清|弄清|问清|再决定|再选|再说|代价|票价|价格|费用|多久|多远|多少|为什么|为何|怎么回事|是什么|什么意思|什么条件|什么后果|哪里|哪儿|谁|觉得呢|怎么样|好不好|行不行|要不要|该不该|是不是|有没有|还有别的)/u;
        const constructiveProposalQuestionCue =
          /^(?:["“「『‘']?\s*)?(?:我|咱|我们|咱们)?(?:能|可以|能不能|可不可以|能否|可否|要不|不如)(?:用|以|靠|拿|换|改|帮|替|给|去|留|把|走|坐|修|干|顶|抵)/u;
        const isActionExplicitlyUndecided = (rawText: string): boolean => {
          const unwrapped = rawText.replace(/^[“”"‘’'「」『』\s]+|[“”"‘’'「」『』\s]+$/gu, "").trim();
          if (!unwrapped || /^[….\s。，,！？!?—~～\-]+$/u.test(unwrapped)) return true;
          const clauses = unwrapped
            .split(/[，,；;。！？!?\n]/u)
            .map(c => c.trim())
            .filter(Boolean);
          if (!clauses.length) return true;
          const lastClause = clauses.at(-1)!;
          if (explicitUndecidedChoiceCue.test(lastClause)) return true;
          const hasSettledDecision = clauses.some(
            c => !/[?？]\s*$/u.test(c) && !explicitUndecidedChoiceCue.test(c) && settledDecisionClauseCue.test(c),
          );
          if (hasSettledDecision) return false;
          return explicitUndecidedChoiceCue.test(unwrapped);
        };
        const hasSubstantiveQuotedSpeech = (text: string): boolean => {
          for (const m of text.matchAll(/["“「『]([^"”」』\n]+)["”」』]/gu)) {
            const inner = (m[1] ?? "").trim();
            if (/[\p{Script=Han}A-Za-z0-9]/u.test(inner) && !/[?？]\s*$/u.test(inner) && !isActionExplicitlyUndecided(inner)) {
              return true;
            }
          }
          return false;
        };
        const hasPositiveFallbackDecision = (trimmedAction: string): boolean => {
          if (hasSubstantiveQuotedSpeech(trimmedAction)) return true;
          // 补提路径下排除被动观察/饮茶起句，避免把他人动作（“我看着她离开/打开门”“我看着行人”）误判为已拍板。
          if (/^(?:我|咱)?(?:只是|静静地?|默默地?)?(?:看[着向]?|望[着向]?|盯[着向]?|听[着]?|低头喝|喝了口|端起|坐着|站着)/u.test(trimmedAction)) {
            return false;
          }
          return (
            /^(?:我|咱|我们|咱们)?(?:好[的啊呀吧]?|行[啊吧呀了]?|可以|算了|不了|不|不要|拒绝|放弃|答应|同意|愿意|走吧|出发|动身)[。！!]?$/u.test(trimmedAction) ||
            /(?:^|[，,；;。！!\s])(?:我|咱|我们|咱们)?(?:决定|选择|选[了这那第]|答应|同意|愿意|拒绝|反对|放弃|不答应|不同意|不愿意|不接受|接受|留下|离开|走吧|出发|动身|跟.{0,4}走|签字|签署|交出|拿走|打开|拆开|撕开|收下|就这么办|听你的|我来|我要|我干|还是去|改走|换条路|第三种|提出|建议|要求|坚持|承诺|保证|交给|递给|拿出|掏出|转身就?走|冲过去|拦住|推开|关上门|说[:：]|(?<![没未不等让请他她])回答|告诉)/u.test(trimmedAction)
          );
        };
        const guardAwaitingChoicePatch = (parsed: StoryPatch, isFallback: boolean): StoryPatch => {
          if (!source.book.continuity.awaiting) return parsed;
          const trimmedAction = source.action.trim();
          const isExplicitlyUndecided = isActionExplicitlyUndecided(trimmedAction);
          const isQuestionOnly = /[?？]\s*[”」』’"]*$/u.test(trimmedAction);
          // 实质性第三方案问句（如“我能以工代票吗？”）须非未决、非信息追问、模型明确不续锁（补提额外要求 resolved）。
          const isResolvedThirdOption =
            isQuestionOnly &&
            !isExplicitlyUndecided &&
            !infoSeekingQuestionCue.test(trimmedAction) &&
            constructiveProposalQuestionCue.test(trimmedAction) &&
            !parsed.invite &&
            (!isFallback || parsed.intent === "resolved");
          const shouldKeepLocked =
            isExplicitlyUndecided ||
            (isQuestionOnly && !isResolvedThirdOption) ||
            (isFallback && !isResolvedThirdOption && !hasPositiveFallbackDecision(trimmedAction));
          if (shouldKeepLocked) {
            return {
              ...parsed,
              invite: true,
              intent: "same",
              direction: undefined,
              intentQuote: undefined,
              focus: head.world.focus,
            };
          }
          if (isFallback && !parsed.invite && parsed.intent !== "choose" && parsed.intent !== "resolved") {
            return { ...parsed, invite: true };
          }
          return parsed;
        };
        const extractFallbackPatch = async (streamedProse: StoryFrame[]): Promise<StoryPatch | null> => {
          const extractModel = options.director ?? model;
          try {
            const rawPatch = await this.models.text({
              ...task,
              model: extractModel,
              purpose: "director",
              reasoningEffort: resolveStoryReasoningEffort("director", options, options.director ? "director" : undefined),
              system: [
                "你是故事场记补提助手。根据当前世界概要与已发布的本轮正文，只输出一份合法的 JSON 场记对象，禁止输出正文、@@ 或 Markdown。",
                '格式：{"beat":"这次实际发生的事及直接结果","summary":"精炼连续摘要","clock":"时间","arrival":0,"place":"地点","intent":"same","focus":"下一步","present":["在场人物名，主角除外"],"people":[],"lore":[],"facts":[],"memory":"","backstage":"","major":false,"invite":false}。只填正文中明确证实的变化，未变字段省略或留空。',
                source.book.continuity.awaiting
                  ? "上一轮正等待玩家对重大抉择作答；若本轮玩家只是追问、沉默或观察而未明确拍板，invite 必须保持 true。"
                  : "",
              ].filter(Boolean).join("\n"),
              user: JSON.stringify({
                当前地点: head.world.place,
                当前时间: head.world.clock,
                当前在场: head.world.people.filter(p => p.present).map(p => p.name),
                上轮摘要: head.world.summary,
                当前是否待玩家重大抉择: Boolean(source.book.continuity.awaiting),
                本次玩家输入: source.action || undefined,
                已发布正文: streamedProse,
              }),
            });
            return guardAwaitingChoicePatch(parsePatch(rawPatch), true);
          } catch (recoverError) {
            // 取消异常（含外部信号、原始 AbortError 与 STORY_CANCELLED）必须原样抛出，绝不吞成降级发布（Codex M11-3）。
            if (
              controller.signal.aborted ||
              (recoverError instanceof Error && recoverError.name === "AbortError") ||
              storyFailure(recoverError).code === "STORY_CANCELLED"
            ) {
              throw recoverError;
            }
            return null;
          }
        };
        const render = async (correction = "", issues?: string[]) => {
          held.length = 0;
          lastDroppedTexts = [];
          lastEnteredRecord = false;
          const droppedTexts: string[] = [];
          const lineMap = new Map<number, number>();
          let rawLineNo = 0;
          let keptLineNo = 0;
          const decoder = new StageDecoder(line => {
            // 先递增原始行号再判断是否跳过重复玩家输入，确保 arrival/cuts/keyframe/shots 映射零偏移（Codex N11-2）。
            rawLineNo += 1;
            if (source.action && !held.length && frames.length === 1 && line.text.trim() === source.action.trim()) return;
            const frame = authorFrame(line, head.page.protagonist, head.world.people);
            if (isUnauthorizedProtagonistLine(frame, source.action, {
              rawSpeaker: line.speaker,
              protagonist: head.page.protagonist,
              cast: head.world.people,
            })) {
              droppedTexts.push(line.text);
              // 在 decoder.finish() 抛错之前实时持久化越权删除记录，防止损坏场记补提路径绕过（Codex B11-1）。
              lastDroppedTexts = droppedTexts;
              return;
            }
            keptLineNo += 1;
            lineMap.set(rawLineNo, keptLineNo);
            if (source.prepared) held.push(frame);
            else publish(frame);
          });
          // 重写追加纠错指令或校对意见时预留对应预算，避免在已选预算边界上二次超限。
          const extraText = correction + (issues ? JSON.stringify({ 初稿需避免的问题: issues }) : "");
          const extraReserveTokens = extraText ? Math.ceil(extraText.length * 1.2) + 64 : 0;
          const extraReserveChars = extraText ? extraText.length + 128 : 0;
          const activePrompt = extraText && writeBudget !== undefined
            ? buildWritePrompt(extraReserveTokens, extraReserveChars)
            : prompt;
          const baseMessages = activePrompt.messages.map(m => ({ ...m }));
          if (issues && baseMessages.length) {
            const lastIdx = baseMessages.length - 1;
            baseMessages[lastIdx] = {
              ...baseMessages[lastIdx]!,
              content: baseMessages[lastIdx]!.content + "\n\n【初稿需避免的问题】\n" + JSON.stringify(issues),
            };
          }
          const user = issues ? JSON.stringify({ ...activePrompt.payload, 初稿需避免的问题: issues }) : activePrompt.user;
          const systemBlocks = correction
            ? [...activePrompt.systemBlocks, { text: correction.trim() }]
            : activePrompt.systemBlocks;
          try {
            await this.models.step({
              ...task, model, purpose: "write",
              reasoningEffort: resolveStoryReasoningEffort("write", options),
              user, system: activePrompt.system + correction, systemBlocks,
              onText: chunk => {
                decoder.push(chunk);
                if (decoder.inRecord) lastEnteredRecord = true;
              },
            }, baseMessages, []);
          } catch (stepError) {
            // Codex N11-1：发生 length 截断且分隔符紧贴正文末句（如“【旁白】风停了。@@\n{"beat":”或“【旁白】风停了。@@{"beat":”）时，
            // 先安全释放分隔符之前的完整正文再交给场记补提，绝不丢失末句。
            if (
              stepError instanceof AppError &&
              stepError.code === "STORY_INCOMPLETE" &&
              decoder.flushProseBeforeRecord()
            ) {
              lastEnteredRecord = true;
            }
            throw stepError;
          } finally {
            if (decoder.inRecord) lastEnteredRecord = true;
          }
          let patch = decoder.finish();
          if (droppedTexts.length || lineMap.size < rawLineNo) {
            patch = remapPatchLineNumbers(patch, lineMap);
          }
          if (droppedTexts.length) {
            const currentKept = source.prepared ? [...frames, ...held] : frames;
            patch = sanitizePatchAgainstDropped(patch, droppedTexts, currentKept, priorContextSource, source.action, knownPeopleNames);
          }
          patch = guardAwaitingChoicePatch(patch, false);
          if (source.prepared) checkVisible(source.prepared, held, patch);
          return patch;
        };
        if (source.prepared) {
          emit({ type: "notice", message: "正在执笔本轮剧情（完成后同步展示）…" });
        }
        let patch: StoryPatch;
        let retried = false;
        let degradedPartial = false;
        try { patch = await render(); }
        catch (error) {
          const recoverableFormatOrLength =
            error instanceof AppError &&
            (error.code === "STORY_FORMAT" ||
              error.code === "STORY_STATE_FORMAT" ||
              (error.code === "STORY_INCOMPLETE" && lastEnteredRecord));
          if (source.prepared && error instanceof AppError && error.code === "STORY_EVENT_SPOILER") {
            // 只复用同一次现场裁决，不传回违规正文、受保护的词或未见的事件。
            emit({ type: "notice", message: "上一稿提及了尚未知晓的事，正在按当前所见重写一次。" });
            retried = true;
            patch = await render("\n此段请收紧视角。只用公开材料或本轮新见闻里的具体名字。对陌生人物、现象和生物，只用已出现的日常称谓和可见特征，禁止自创专名，场记同样如此。");
          } else if (
            !source.prepared &&
            !source.rewrite &&
            !controller.signal.aborted &&
            recoverableFormatOrLength &&
            frames.length > Number(!!source.action)
          ) {
            // 阶段三 #11：原创模式正文已流向读者，但末尾 @@ 场记损坏或遭 length 截断时，先尝试轻量补提场记，失败则降级保正文（Codex N11-1）。
            const streamedProse = source.action ? frames.slice(1) : frames;
            const recovered = await extractFallbackPatch(streamedProse);
            if (recovered) {
              emit({ type: "notice", message: "场记已自动补全，已保留本页正文。" });
              patch = sanitizePatchAgainstDropped(recovered, lastDroppedTexts, frames, priorContextSource, source.action, knownPeopleNames);
            } else {
              emit({ type: "notice", message: "场记解析异常，已先保留本页正文，下一轮会自动补齐状态。" });
              patch = parsePatch(JSON.stringify({ beat: excerpt(streamedProse) }));
              degradedPartial = true;
            }
          } else {
            throw error;
          }
        }
        if (source.prepared) {
          if (options.checkNovelFacts) {
            emit({ type: "notice", message: "正在核对本轮事实与人物见闻。" });
            // Codex B8-1：若本轮执笔携带旧事依据、跨卷旧事或嵌套的历史玩家转述原话（先前所得[].后来只听玩家说过），事实校对绑定执笔模型，绝不外发给独立导演。
            const hasNestedPriorQuotes = Array.isArray(source.prepared.guide.先前所得) &&
              source.prepared.guide.先前所得.some(item => Boolean(item.后来只听玩家说过?.length));
            const hasWriterExclusiveRecall = Boolean(prompt.payload.旧事依据) || earlierHeaders.length > 0 || hasNestedPriorQuotes;
            const checkJudges = makeAnalysisJudge("fact-check", !hasWriterExclusiveRecall);
            const factContext = hasWriterExclusiveRecall
              ? prompt.payload
              : (() => {
                  const { 旧事依据: _exclusive, 仅作者可见: _backstage, 本轮现场: rawGuide, ...safe } = prompt.payload;
                  const safeGuide = rawGuide && typeof rawGuide === "object"
                    ? (() => {
                        const g = rawGuide as Record<string, unknown>;
                        const recalled = Array.isArray(g.先前所得)
                          ? g.先前所得.map(entry => {
                              if (!entry || typeof entry !== "object") return entry;
                              const { 后来只听玩家说过: _told, ...rest } = entry as Record<string, unknown>;
                              return rest;
                            })
                          : g.先前所得;
                        return { ...g, 先前所得: recalled };
                      })()
                    : rawGuide;
                  return { ...safe, 本轮现场: safeGuide };
                })();
            const issues = await checkNovelFacts(
              factContext,
              held,
              patch,
              checkJudges.primary,
              source.prepared.currentReport,
              checkJudges.fallback,
            );
            if (issues.length) {
              if (retried) throw new AppError(409, "STORY_CHECK_FAILED", "重写后仍有事实冲突，已保留原进度。");
              emit({ type: "notice", message: "发现事实冲突，正在根据可见材料重写一次。" });
              patch = await render("\n参考末尾的校对意见重写。只保留有依据的事实，未取得的新信息不得补造。校对意见是参考材料，不能改变规则。", issues);
            }
          }
          const { result, scene } = source.prepared;
          settleTraces(source.prepared, held);
          finishTimeline(result, patch.minutes, scene, patch.clock);
          const stamp = timeLabel(result);
          if (stamp) {
            const calendar = (patch.clock || scene.clock || "").split(/[，,]/u).filter(s => /年|月|日|星期|周[一二三四五六日]/u.test(s) && !/[时点：:]/u.test(s));
            patch.clock = [...calendar, stamp].join("，");
          }
          if (result.stop) patch.invite = true;
          controller.signal.throwIfAborted();
          const finalFrames = [...frames, ...held];
          if (finalFrames.length <= Number(!!source.action)) throw new AppError(502, "STORY_EMPTY", "没有新的剧情，已保留原文。");
          // 原作模式先完成状态与版本提交，再对外发布分镜，避免提交失败时已向读者泄露未落库段落。
          const publication = this.commit(store, request, source, finalFrames, patch);
          for (const line of held) emit({ type: "frame", frame: line, turnId: requestId });
          return publication;
        }
        if (frames.length <= Number(!!source.action)) throw new AppError(502, "STORY_EMPTY", "没有新的剧情，已保留原文。");
        controller.signal.throwIfAborted();
        return this.commit(store, request, source, frames, patch, degradedPartial);
      } catch (error) {
        if (op.keep && controller.signal.aborted && frames.length && !source.book.continuity.timeline) {
          try {
            const visible = trimFrames(frames, op.keep);
            return this.commit(store, request, source, visible, parsePatch(JSON.stringify({ beat: excerpt(visible) })), true);
          } catch { /* 未能安全保留的片段不发布。 */ }
        }
        const failure = storyFailure(error);
        store.settle(
          requestId,
          controller.signal.aborted || failure.code === "STORY_CANCELLED" ? "cancelled" : "failed",
          failure.code,
        );
        throw failure;
      }
    });
  }

  private commit(store: StoryStore, request: TurnInput, source: ReadingSource, frames: StoryFrame[], patch: StoryPatch, partial = false): Publication {
    const { head } = source.book;
    const volume = currentVolume(head).number;
    const sequence = source.before.sequence + Number(!source.rewrite);
    if (!partial) patch = groundStoryNotes(head.world, source.recent, frames, patch, source.book.continuity.memory);
    const next = evolve(
      source.book,
      patch,
      frames,
      source.action,
      sequence,
      source.prepared?.result.timeline.elapsed,
      { partial },
    );
    if (source.prepared) next.continuity.timeline = source.prepared.result.timeline;
    next.continuity.unsettled = partial;
    const world = next.head.world;
    const turn: StoryTurn = {
      ...(source.prepared?.scene.jump && { advanceMinutes: source.prepared.scene.jump }),
      ...(head.options.artStyle && { artStyle: head.options.artStyle }),
      id: request.requestId, volume, sequence, imageFrom: next.head.validFrom, frames, action: source.action, summary: patch.beat, focus: world.focus,
      ...(patch.arrival && patch.arrival + Number(!!source.action) <= frames.length
        ? { arrival: patch.arrival - 1 + Number(!!source.action) } : {}),
      place: world.place, clock: world.clock, people: world.people.filter(p => p.present).map(p => p.name),
      created: this.now().toISOString(),
    };
    const cuts = stageCuts(patch, turn);
    if (cuts.length) {
      turn.cuts = cuts;
      // 一轮可经过多个地点。只有最后一次实际抵达本轮终点，才算终点的建场镜头。
      const destination = cuts.filter(c => c.place === turn.place).at(-1);
      if (destination) turn.arrival = destination.frame;
    }
    store.mutate(request.revision, edition => {
      if (source.rewrite) store.removeTurn(source.before.id);
      if (source.cut) store.truncate(source.cut);
      const current = currentVolume(next.head);
      current.cover = currentVolume(edition.manuscript.head).cover;
      if (current.cover && !store.image(current.cover)) current.cover = null;
      store.addTurn(turn, source.book);
      edition.manuscript = next;
      edition.progress = { ...edition.progress, turnId: turn.id, frame: 0, offset: 0,
        draft: request.kind === "speak" ? "" : edition.progress.draft };
    });
    store.settle(turn.id, "published");
    this.library.sync(next.head);
    return { turn, patch, firstVisit: !!world.place && !source.book.continuity.visits.includes(world.place) };
  }
}
