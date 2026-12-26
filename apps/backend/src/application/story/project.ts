import { AppError } from "../../domain/errors.js";
import { assemblePlan, blueprintPrompt, expansionPrompt, openingPrompt, parseBlueprint, projectCheckpoint, readEntries,
  type Blueprint } from "../../domain/story-blueprint.js";
import { alignDraft, enrichWorld, parseReview, reviewPrompt } from "../../domain/story-review.js";
import { parsePlan, planPrompt, previewPlan } from "../../domain/story-writing.js";
import { hasCharacterProtection, storyWorld, titlePage, type Character, type Article, type StoryProject, type ProjectProgress, type StoryModel, type WorldReview } from "../../domain/story.js";
import { compose, type Workspace } from "./creative-partner.js";
import { resolveStoryReasoningEffort, type StoryModels } from "./model-runner.js";

type Batch = { kind: "world" | "cast"; names: string[] };
function batches(seed: Blueprint, lore: Map<string, Article>, people: Map<string, Character>) {
  const result: Batch[] = [];
  const split = (kind: Batch["kind"], names: string[], size: number) => {
    for (let i = 0; i < names.length; i += size) result.push({ kind, names: names.slice(i, i + size) });
  };
  split("world", seed.topics.filter(t => !lore.has(t.title)).map(t => t.title), 14);
  split("cast", seed.cast.filter(p => !people.has(p.name)).map(p => p.name), 6);
  // 人物档案通常比单条设定长，优先安排一批，避免长篇最后只剩群像串行等待。
  const cast = result.findIndex(item => item.kind === "cast");
  if (cast > 1) result.splice(1, 0, result.splice(cast, 1)[0]!);
  return result;
}

/** 已校验分稿以独立检查点恢复，未采纳的分稿不写入工作稿。 */
export async function developProject(models: StoryModels, model: StoryModel, draft: StoryProject, instruction: string,
  signal: AbortSignal, workspace: Workspace, progress?: (p: ProjectProgress) => void) {
  const cancel = new AbortController();
  const context = { owner: "project", model, volume: 0, signal: AbortSignal.any([signal, cancel.signal]) };
  let state: ProjectProgress = {};
  function preview(value: ProjectProgress) {
    if (context.signal.aborted) return;
    state = { ...state, ...value };
    progress?.(state);
  }
  const composeBudget = (purpose: "plan" | "world" | "write") => {
    const base = models.inputBudgetFor(context.model, purpose);
    if (!base) return undefined;
    // compose() 会附加研究上下文与只读工具定义，预先扣除工具开销避免进入发送阶段触发 STORY_CONTEXT_FULL。
    return {
      ...base,
      ...(base.maxInputTokens === undefined ? {} : { maxInputTokens: Math.max(512, base.maxInputTokens - 1200) }),
      ...(base.maxInputChars === undefined ? {} : { maxInputChars: Math.max(1200, base.maxInputChars - 3600) }),
    };
  };
  if (draft.plan && instruction.trim()) {
    preview({ stage: "正在修订企划" });
    const text = await compose(models, { ...context, purpose: "plan",
      reasoningEffort: resolveStoryReasoningEffort("plan", draft.options), ...planPrompt(draft, instruction),
      onText: previewPlan(preview) }, workspace, draft, { review: true });
    return parsePlan(text, draft);
  }

  const outline = async (repair: boolean) => {
    preview({ stage: repair ? "正在补足目录" : "正在构思世界与群像" });
    return parseBlueprint(await compose(models, { ...context, purpose: "plan",
      reasoningEffort: resolveStoryReasoningEffort("plan", draft.options), ...blueprintPrompt(draft, repair),
      onText: previewPlan(preview) }, workspace, draft), draft.idea);
  };
  const saved = projectCheckpoint.safeParse(workspace.resume()).data;
  const seed = saved?.seed ?? await outline(false).catch(error => {
    if (error instanceof AppError && error.code === "STORY_OUTLINE_INCOMPLETE") return outline(true);
    throw error;
  });
  const lore = new Map(draft.plan?.world.lore.filter(a => a.locked).map(a => [a.title, a]));
  const people = new Map(draft.plan?.world.people.filter(p => hasCharacterProtection(p)).map(p => [p.name, p]));
  if (saved) {
    for (const item of saved.lore) if (!lore.has(item.title)) lore.set(item.title, item);
    for (const item of saved.people) if (!people.has(item.name)) people.set(item.name, item);
  }
  let review: WorldReview | undefined = saved?.review;
  const checkpoint = () => {
    context.signal.throwIfAborted();
    workspace.save({ version: 1, seed, review, lore: [...lore.values()], people: [...people.values()] });
  };
  checkpoint();
  const drafts = { seed, lore, people };
  const queue = batches(seed, lore, people);
  const categories = [...new Set(seed.topics.map(t => t.category))];
  // 只展示公开目录和通过校验的正文摘录，不流出工具结果、原始指令或审读草稿。
  const samples = (articles: Iterable<Article> = lore.values(), cast: Iterable<Character> = people.values()) => {
    // 锁定项和审读新加的条目追加到最后，避免阅读中的条目突然换到别处。
    const items = new Map<string, NonNullable<ProjectProgress["samples"]>[number]>();
    for (const { title, category, rule } of seed.topics) {
      items.set("world:" + title, { kind: "world", title, group: category, excerpt: rule });
    }
    for (const { name, role } of seed.cast) {
      items.set("cast:" + name, { kind: "cast", title: name, group: "人物", excerpt: role });
    }
    for (const { title, category, text } of articles) {
      items.set("world:" + title, { kind: "world", title, group: category || "设定", excerpt: text });
    }
    for (const person of cast) {
      items.set("cast:" + person.name, { kind: "cast", title: person.name, group: "人物",
        excerpt: person.identity || person.nature || person.appearance });
    }
    return Array.from(items.values(), item => ({ ...item, excerpt: Array.from(item.excerpt).slice(0, 350).join("") }));
  };
  const stage = saved ? "接续已保存的世界书与人物" : "正在编写世界书与人物";
  preview({ stage, categories, samples: samples(), title: seed.title, volume: seed.volume, premise: seed.premise, protagonist: seed.protagonist,
    articles: lore.size, characters: people.size });
  // 只对已正常收到的分稿定点补漏一次，连接失败、截断、取消均不自动重发。
  async function expand({ kind, names }: Batch) {
    const entries = kind === "world" ? lore : people;
    for (const repair of [false, true]) {
      const missing = names.filter(name => !entries.has(name));
      if (!missing.length) return;
      const text = await compose(models, { ...context, purpose: kind,
        reasoningEffort: resolveStoryReasoningEffort(kind, draft.options),
        ...expansionPrompt(draft, seed, kind, missing, repair) },
        workspace, draft, { drafts });
      for (const item of readEntries(text, kind, seed, draft.research?.sources)) {
        if ("name" in item) {
          if (missing.includes(item.name)) people.set(item.name, item);
        } else if (missing.includes(item.title)) lore.set(item.title, item);
      }
      checkpoint();
      preview({ articles: lore.size, characters: people.size, samples: samples() });
    }
    if (names.some(name => !entries.has(name))) {
      throw new AppError(502, "STORY_PROFILE_INCOMPLETE",
        (kind === "world" ? "世界书" : "人物档案") + "还有缺项。已保留原稿，请重试。");
    }
  }
  const worker = async () => {
    while (queue.length) {
      context.signal.throwIfAborted();
      await expand(queue.shift()!);
    }
  };
  // 同时最多三个独立批次，异常时回收全部已启动的请求，防止下一次点击与上一轮计量交叠。
  const workers = Array.from({ length: Math.min(queue.length, 3) }, worker);
  try { await Promise.all(workers); }
  catch (error) {
    cancel.abort();
    await Promise.allSettled(workers);
    throw error;
  }
  // 依目录顺序组装，避免网络完成顺序影响档案和模型输入。
  const articles = [...new Set([...seed.topics.map(t => t.title), ...lore.keys()])].map(n => lore.get(n)!);
  const cast = [...new Set([...seed.cast.map(p => p.name), ...people.keys()])].map(n => people.get(n)!);
  let records = storyWorld.parse({ people: cast, lore: articles, facts: seed.initialFacts });
  const align = !draft.plan && records.facts.length > 0;
  if (!review && (seed.scope !== "small" || align)) {
    preview({ stage: "正在核对世界规则与人物关系" });
    const audit = reviewPrompt(titlePage.parse(seed), records, draft.idea + "\n" + seed.outline,
      seed.scope === "small" ? "只校对永久变化，勿扩充小规模作品的设定和人物。" : "", align,
      composeBudget("world"));
    const result = await compose(models, { ...context, purpose: "world",
      reasoningEffort: resolveStoryReasoningEffort("world", draft.options), ...audit }, workspace, draft, { drafts });
    try {
      review = parseReview(result, records);
      if (seed.scope === "small") review = { findings: review.findings, people: [], lore: [] };
      if (align) {
        const before = records.people;
        records = alignDraft(result, records);
        const revised = records.people.filter((p, i) => p !== before[i]);
        if (revised.length) {
          for (const p of revised) people.set(p.name, p);
          review.findings = ["已按开篇事实校正分稿，建议核对" + revised.map(p => p.name).join("、").slice(0, 300) + "的档案。", ...review.findings].slice(0, 12);
        }
      }
    } catch (error) {
      if (!(error instanceof AppError) || !["STORY_FORMAT", "STORY_REVIEW_FORMAT"].includes(error.code)) throw error;
      review = { findings: ["自动审读的回包不完整，已保留分稿。可在人物与世界中重新检查。"], people: [], lore: [] };
    }
    checkpoint();
  }
  const full = review ? enrichWorld(records, review, true) : records;
  preview({ stage: "正在写开篇", samples: samples(full.lore, full.people), articles: full.lore.length, characters: full.people.length });
  const opening = await compose(models, { ...context, purpose: "write",
    reasoningEffort: resolveStoryReasoningEffort("write", draft.options),
    ...openingPrompt(draft, seed, full.people, full.lore, composeBudget("write")) },
    workspace, draft, { drafts });
  const plan = assemblePlan(opening, seed, full.people, full.lore);
  if (review) plan.review = review.findings;
  if (draft.research?.status || draft.research?.sources.length) {
    for (const item of plan.world.lore) if (!item.locked) item.citation ??= null;
  }
  workspace.save(null);
  return plan;
}
