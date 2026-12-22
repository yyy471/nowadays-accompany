import { AppError } from "../../domain/errors.js";
import { assemblePlan, blueprintPrompt, expansionPrompt, openingPrompt, parseBlueprint, readEntries,
  type Blueprint } from "../../domain/story-blueprint.js";
import { parsePlan, planPrompt, previewPlan } from "../../domain/story-writing.js";
import type { Character, Article, StoryProject, ProjectProgress, StoryModel } from "../../domain/story.js";
import type { StoryModels } from "./model-runner.js";

type Batch = { kind: "world" | "cast"; names: string[] };
function batches(seed: Blueprint, lore: Map<string, Article>, people: Map<string, Character>) {
  const result: Batch[] = [];
  const split = (kind: Batch["kind"], names: string[], size: number) => {
    for (let i = 0; i < names.length; i += size) result.push({ kind, names: names.slice(i, i + size) });
  };
  split("world", seed.topics.filter(t => !lore.has(t.title)).map(t => t.title), 14);
  split("cast", seed.cast.filter(p => !people.has(p.name)).map(p => p.name), 6);
  return result;
}

/** 分稿只在本次任务内组装。用同一份总纲对齐各批，停止、失败或未采纳均不写回草稿。 */
export async function developProject(models: StoryModels, model: StoryModel, draft: StoryProject, instruction: string,
  signal: AbortSignal, progress?: (p: ProjectProgress) => void) {
  const cancel = new AbortController();
  const context = { owner: "project", model, volume: 0, signal: AbortSignal.any([signal, cancel.signal]) };
  let state: ProjectProgress = {};
  function preview(value: ProjectProgress) {
    if (context.signal.aborted) return;
    state = { ...state, ...value };
    progress?.(state);
  }
  if (draft.plan && instruction.trim()) {
    preview({ stage: "正在修订企划" });
    const text = await models.text({ ...context, purpose: "plan", ...planPrompt(draft, instruction), onText: previewPlan(preview) });
    return parsePlan(text, draft);
  }

  const outline = async (repair: boolean) => {
    preview({ stage: repair ? "正在补足目录" : "正在构思世界与群像" });
    return parseBlueprint(await models.text({ ...context, purpose: "plan", ...blueprintPrompt(draft, repair), onText: previewPlan(preview) }));
  };
  const seed = await outline(false).catch(error => {
    if (error instanceof AppError && error.code === "STORY_OUTLINE_INCOMPLETE") return outline(true);
    throw error;
  });
  const lore = new Map(draft.plan?.world.lore.filter(a => a.locked).map(a => [a.title, a]));
  const people = new Map(draft.plan?.world.people.filter(p => p.locked).map(p => [p.name, p]));
  const queue = batches(seed, lore, people);
  const categories = [...new Set(seed.topics.map(t => t.category))];
  const stage = "正在编写世界书与人物";
  preview({ stage, categories, title: seed.title, volume: seed.volume, premise: seed.premise, protagonist: seed.protagonist,
    articles: lore.size, characters: people.size });
  // 只对已正常收到的分稿定点补漏一次，连接失败、截断、取消均不自动重发。
  async function expand({ kind, names }: Batch) {
    const entries = kind === "world" ? lore : people;
    for (const repair of [false, true]) {
      const missing = names.filter(name => !entries.has(name));
      if (!missing.length) return;
      const text = await models.text({ ...context, purpose: kind, ...expansionPrompt(draft, seed, kind, missing, repair) });
      for (const item of readEntries(text, kind, seed)) {
        if ("name" in item) {
          if (missing.includes(item.name)) people.set(item.name, item);
        } else if (missing.includes(item.title)) lore.set(item.title, item);
      }
      preview({ articles: lore.size, characters: people.size });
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
  // 最多两批并发，异常时回收另一批，不能让下一次点击与上一轮计量交叠。
  const workers = [worker(), worker()];
  try { await Promise.all(workers); }
  catch (error) {
    cancel.abort();
    await Promise.allSettled(workers);
    throw error;
  }
  // 依目录顺序组装，避免网络完成顺序影响档案和模型输入。
  const articles = [...new Set([...seed.topics.map(t => t.title), ...lore.keys()])].map(n => lore.get(n)!);
  const cast = [...new Set([...seed.cast.map(p => p.name), ...people.keys()])].map(n => people.get(n)!);
  preview({ stage: "正在写开篇" });
  const opening = await models.text({ ...context, purpose: "plan", ...openingPrompt(draft, seed, cast, articles) });
  return assemblePlan(opening, draft, seed, cast, articles);
}
