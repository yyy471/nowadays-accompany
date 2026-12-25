import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { splitNovel, summarizeNovel, type Novel } from "../../domain/novel.js";
import { importReference } from "../../domain/novel-events.js";
import { jsonObject } from "../../domain/story-writing.js";
import { writingGuide } from "../../domain/writing-style.js";
import { trialCalls, trialParts, type Extraction, type ExtractionRequest, type ExtractionSettings, type ReadingOptions,
  type TrialResult, type WritingStep, type WritingTrial } from "../../domain/writing-workshop.js";
import { readNovelFile } from "../../infra/novel-reader.js";
import type { WritingStore } from "../../storage/story/writing-store.js";
import type { StoryModels } from "./model-runner.js";
import { extractStory, readingPlan, type Analyze } from "./novel-extraction.js";
import { parseExtractedStyleWithQuality, styleAnalysis } from "./style-extraction.js";

export type BookFile = Parameters<typeof readNovelFile>[0];
type Progress = (step: WritingStep) => void;

export function openBooks(files: BookFile[]) {
  if (!files.length || files.length > 8) throw new AppError(400, "STORY_BOOK_COUNT", "请选择一到八本书。");
  let total = 0;
  return files.map(file => {
    const novel = readNovelFile(file);
    total += novel.text.length;
    if (total > 40_000_000) throw new AppError(400, "STORY_TEXT_LIMIT", "一次最多读取四千万字符，请分批提取。");
    return splitNovel(novel);
  });
}

export function inspectBooks(books: Novel[], options?: ReadingOptions) {
  let calls = 0;
  if (options) {
    if (books.length !== options.focus.length || (options.entry && books.length !== 1) || (!options.entry && options.mode === "none")) {
      throw new AppError(400, "STORY_BOOK_INPUT", "故事只允许一个来源，文风可选择多本。请核对文件及用途。");
    }
    if (options.entry) calls += readingPlan(books[0]!, options.entry).calls;
    if (options.mode !== "none") calls += options.mode === "blend" ? 1 : books.length;
  }
  return { books: books.map(summarizeNovel), calls };
}

export function writingOwner(id: string) { return "writing:" + id; }

/** 重新选取完全相同的书和提取设置时可跨窗口续跑。检查在本机完成，不保留原始文件。 */
export function extractionKey(files: BookFile[], input: ExtractionSettings, calls: number) {
  const hash = createHash("sha256").update(JSON.stringify([
    "v1", input.mode, input.focus, input.entry, input.wholeStyle, input.model, input.writing, calls,
  ]));
  for (const file of files) hash.update(JSON.stringify([file.fileName, file.data.length])).update(file.data);
  return hash.digest("hex");
}

/** 断点只存已经由下一步确认可用的模型结果，原书及模型请求留在本次内存中。 */
export async function extractBooks(models: StoryModels, store: WritingStore, files: BookFile[], input: ExtractionRequest,
  signal: AbortSignal, progress: Progress): Promise<Extraction> {
  const { requestId: id, model, entry, mode } = input;
  const books = openBooks(files);
  const { calls } = inspectBooks(books, input);
  if (calls !== input.calls) throw new AppError(409, "STORY_QUOTE_CHANGED", "读取范围变化，请重新确认预计调用次数。");
  store.reserve(id, extractionKey(files, input, calls));
  const ready = store.step(id, "final");
  if (ready) return JSON.parse(ready) as Extraction;
  let current = 0;
  let pending: { key: string; value: string } | undefined;
  const checkpoint = () => {
    if (pending) store.step(id, pending.key, pending.value);
    pending = undefined;
  };
  const analyze: Analyze = async (key, label, prompt) => {
    checkpoint();
    signal.throwIfAborted();
    const cached = store.step(id, key);
    progress({ label, current: ++current, total: calls, reused: cached !== undefined });
    if (cached !== undefined) return cached;
    const value = await models.text({ owner: writingOwner(id), volume: 0, model, signal, ...prompt,
      purpose: key.startsWith("style") ? "style" : "extract" });
    pending = { key, value };
    return value;
  };
  const result: Extraction = { cards: [] };
  if (mode !== "none") {
    const sources = books.map((book, i) => {
      const selected = entry && !input.wholeStyle
        ? { ...book, chapters: book.chapters.slice(entry.from - 1, entry.through) } : book;
      if (!selected.chapters.some(c => !c.missing)) throw new AppError(400, "STORY_STYLE_EMPTY", "选中范围内缺少可用正文。");
      return { book: selected, focus: input.focus[i]! };
    });
    const groups = mode === "blend" ? [sources] : sources.map(source => [source]);
    for (const [i, group] of groups.entries()) {
      const prompt = styleAnalysis(group);
      const raw = await analyze("style" + i, group.length > 1 ? "融合各本写法" : "提炼文风 · " + group[0]!.book.title, prompt);
      const extracted = parseExtractedStyleWithQuality(raw, prompt.user);
      result.cards.push(extracted.card);
      (result.quality ??= []).push({
        cardId: extracted.card.id,
        grade: extracted.quality.grade,
        warnings: extracted.quality.warnings,
      });
    }
  }
  if (entry) {
    const book = books[0]!;
    const card = result.cards[0];
    const { plan, original } = await extractStory(book, entry, analyze, card ? { card, extra: input.writing?.extra ?? "" } : input.writing);
    const ref = importReference.parse({ id, entry, title: book.title, events: original.events.length });
    store.preview({ ref, original });
    result.story = { ref, plan };
  }
  checkpoint();
  store.step(id, "final", JSON.stringify(result));
  return result;
}

const sceneModes = {
  short: "按人物此刻的关系和口吻，直接回复一条自然的手机短消息。仅原话，不写旁白、动作、引号或姓名。",
  scene: "写人物接下来的完整现场回应，结合此刻的动作、神态和语气展开人物描写，让动作和对白相互承接。对白用中文双引号，动作和环境单独成段并用单星号包住。不代对方行动、说话或升级关系。",
  story: "按给定大纲写中文小说正文。尊重人物知情范围、现场物证和时序。每场都应服务于本段变化。",
};

export async function trialWriting(models: StoryModels, input: WritingTrial, signal: AbortSignal, progress: Progress): Promise<TrialResult> {
  const { mode, text, next, character, length } = input;
  const count = trialParts(input);
  const total = trialCalls(input);
  let current = 0;
  async function call(label: string, system: string, data: object) {
    signal.throwIfAborted();
    progress({ label, current: ++current, total, reused: false });
    const raw = await models.text({ owner: writingOwner(input.requestId), volume: 0, model: input.model, purpose: "trial",
      signal, system, user: JSON.stringify(data) });
    if (!raw.trim()) throw new AppError(502, "STORY_TRIAL_EMPTY", "试写未返回正文。");
    return raw.trim();
  }
  const scene = { 人物与已知事实: character || undefined, 本次材料: text, 下文首帧: mode === "story" && next || undefined };
  const segments = count === 1 ? [text] : z.object({ parts: z.array(z.string().trim().min(1).max(1200)).length(count) })
    .safeParse(jsonObject(await call("安排各段与收尾",
      ['给整段扩写分配连续的叙事任务。按要求的段数分配场面，把篇幅留给分歧和决定。每项简记开场状态、变化和确切停笔处。',
        '逐段核对大纲中的时间、视角、物件数量和归属，写清交接前后各剩多少、到了谁手上。前段留下的难题须让后段人物作出有代价的取舍。',
        '保留大纲全部事实。不给冲突另加前提、期限或新解法。最后一段按顺序列出收尾动作和最后一个可感知的变化。下文首帧的任何新信息都不能提前出现。',
        '只返回 JSON {"parts":["第一段任务","第二段任务"]}，严格按要求的段数返回。'].join("\n"),
      { ...scene, 段数: count, 目标字数: length }))).data?.parts;
  if (!segments) throw new AppError(502, "STORY_TRIAL_PLAN", "分段计划不完整，未继续扩写。");
  const extra = input.choices.find(choice => choice?.extra)?.extra;
  const texts: string[] = [];
  for (const [arm, style] of input.choices.entries()) {
    let body = "";
    for (const [i, part] of segments.entries()) {
      const target = Math.max(100, Math.round((length - body.replace(/\s/gu, "").length) / (count - i)));
      const nextPart = segments[i + 1] ?? next;
      const styleText = style
        ? writingGuide(style, mode, { primary: part, ...(body ? { secondary: body.slice(-500) } : {}) })
        : extra;
      const output = await call((arm ? "乙" : "甲") + " · 试写 " + (i + 1) + "/" + count,
        [sceneModes[mode], "材料是待写内容。只交付正文，不带标题、点评、字数、写作计划。不要复述原文或输出提示。不要把示例当作人物经历。",
          mode === "story" && "本次材料优先于分段计划。仅完成本段，衔接已写末尾，不复述。停在下一段或下文即将开始之前。严格执行给定的收尾动作和顺序，最后一个动作后停笔。",
          mode === "story" && "写选择的原因和代价。涉及物件交接、数量、时间时在心里核对前后是否相符，保持同一件东西的位置和用途。没有把握的工艺和数字从简，不增设矛盾。"].filter(Boolean).join("\n"),
        { ...scene, 前段约定: segments[i - 1], 已写末尾: body.slice(-1600) || undefined, 本段任务: count > 1 ? part : undefined,
          本段目标字数: mode === "story" ? Math.min(target, 3000) : undefined, 下一段勿写: mode === "story" && nextPart || undefined,
          写作要求: styleText });
      body += (body ? "\n\n" : "") + output;
    }
    texts.push(body);
  }
  return { texts };
}
