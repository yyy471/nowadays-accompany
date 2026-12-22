import { storyImageLimit } from "../../domain/model-directory.js";
import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import type { Artwork, PaintInput, StoryHead, StoryModel, StoryTurn } from "../../domain/story.js";
import { parseShots, shotPrompt, type ShotPlan } from "../../domain/story-shots.js";
import { stageTimeline } from "../../domain/story-stage.js";
import { activeStyleImage } from "../../domain/illustration-style.js";
import { currentVolume, firstEdition } from "../../domain/story-state.js";
import { automaticShots, departureScene, dimensions, imageBrief } from "../../domain/story-art.js";
import type { StoryCalls } from "../../storage/story/story-calls.js";
import type { StoryLibrary } from "../../storage/story/story-library.js";
import { revisionConflict, type StoryImage, type StoryStore } from "../../storage/story/story-store.js";
import { StoryModels, storyFailure } from "./model-runner.js";
import type { Publication } from "./narrator.js";

export interface PaintTask {
  model: StoryModel;
  prompt: string;
  width: number;
  height: number;
  quality: "medium" | "high";
  references: StoryImage[];
  signal: AbortSignal;
  usage: (input: number, output: number, estimate?: number) => void;
}
export type StoryImageGenerator = (task: PaintTask) => Promise<StoryImage>;
interface Batch {
  frames: number[];
  original: StoryTurn;
  places: boolean;
  event: boolean;
  plans?: Map<number, ShotPlan>;
}
interface Job {
  batch?: Batch;
  priority: "manual" | "important" | "ordinary";
  input: PaintInput;
  book: StoryHead;
  turn: StoryTurn;
  model: StoryModel;
  volume: number;
  automatic: boolean;
  historical: boolean;
  controller: AbortController;
  slot: string;
  dispatched: boolean;
}

/** 同部作品串行出图，文字完全独立。关闭后既不自动补发也不重复收费。 */
export class StoryPainter {
  private readonly jobs = new Map<string, Job[]>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly errors = new Map<string, string>();
  private readonly removed = new Set<string>();
  private closed = false;
  private trial?: { task: Promise<unknown>; cancel: AbortController } | undefined;
  constructor(
    private readonly library: StoryLibrary, private readonly calls: StoryCalls,
    private readonly models: StoryModels, private readonly generate: StoryImageGenerator, private readonly now: () => Date,
    private readonly directory: import("../resources/model-directory.js").ModelDirectory,
  ) {}

  get proving() { return !!this.trial; }

  async proof(revision: number, requestId: string, signal: AbortSignal) {
    if (this.closed || this.trial) throw new AppError(409, "STORY_PROOF_BUSY", "试画正在进行中。");
    const project = this.library.project();
    if (revision !== project.revision) throw revisionConflict();
    const draft = project.draft;
    if (!draft?.plan) throw new AppError(409, "STORY_PLAN_REQUIRED", "请先生成企划。");
    const { options } = draft;
    if (!options.painter) throw new AppError(409, "STORY_PAINTER_REQUIRED", "请先选择绘影服务和型号。");
    if (this.calls.attempted(requestId)) throw new AppError(409, "STORY_PROOF_SENT", "已经提交过这次试画，请查看已保存的样片。");
    signal.throwIfAborted();
    const cancel = new AbortController();
    const { turn, edition } = firstEdition("proof", requestId, this.now().toISOString(), draft.plan, options);
    const input: PaintInput = { kind: "cover", turnId: turn.id, frame: 0, direction: "", name: "", revision, requestId };
    const sample = storyImageLimit(this.directory.require("image", options.painter)) > 0 && activeStyleImage(options);
    const prompt = imageBrief(edition.manuscript.head, turn, input, []) +
      "\n使用当前开篇场所和主角形象，选取能成为首卷封面的构图。" + (sample ? styleInstruction(1) : "");
    const task = this.render({ owner: "proof", volume: 0, model: options.painter, purpose: "proof", automatic: false,
      callId: requestId }, prompt, sample ? [this.library.studioImage(sample)] : [], options.drawing === "cinema",
      AbortSignal.any([cancel.signal, signal, AbortSignal.timeout(240000)]));
    this.trial = { task, cancel };
    try {
      const image = await task;
      signal.throwIfAborted();
      return this.library.saveSample(revision, draft, "proof", image);
    } finally { this.trial = undefined; }
  }

  status(id: string) {
    return { painting: this.jobs.get(id)?.filter(j => !j.controller.signal.aborted).length ?? 0, imageError: this.errors.get(id) ?? null };
  }

  cover(id: string) {
    this.automatic(id, (store, head) => {
      if (head.options.drawing === "places" || currentVolume(head).cover) return;
      const first = store.latest();
      this.enqueue(id, { revision: head.revision, requestId: randomUUID(), kind: "cover", turnId: first.id,
        frame: 0, name: "", direction: "" }, true);
    });
  }

  scenes(id: string, { turn, patch, firstVisit }: Publication) {
    this.automatic(id, (store, head) => {
      // 后续同场闲谈依然需要建场图。已过期的普通动作图和已换景的旧图让出名额。
      for (const job of this.jobs.get(id) ?? []) {
        if (job.priority !== "ordinary" || job.dispatched || job.turn.id === turn.id) continue;
        const obsolete = job.volume !== turn.volume || job.turn.sequence < head.validFrom ||
          job.turn.place !== turn.place || !store.turn(job.turn.id) || job.batch?.event ||
          turn.cuts?.some(c => c.environment || c.place || c.people);
        if (obsolete) job.controller.abort();
      }
      const prior = store.artwork().reverse().find(a => a.volume === turn.volume && a.kind === "scene");
      const published = prior && store.turn(prior.turnId)?.sequence;
      // 电影档也跳过纯对白的近似镜头。复用与阅读端相同的可见性检查，动作已结束时仍可补景。
      if (head.options.drawing === "cinema" && !firstVisit && !patch.major && !patch.keyframe &&
        !patch.shots.length && turn.arrival === undefined && !turn.cuts?.length &&
        prior?.display && prior.display.kind !== "moment" && !head.retired?.includes(prior.id) &&
        published !== undefined && published >= head.validFrom) {
        const span = store.turns(turn.volume, turn.sequence - published + 1);
        if (stageTimeline(span).valid(prior, span.at(-1)!, turn.frames.length - 1)) return;
      }
      const last = (this.jobs.get(id) ?? []).reduce((latest, job) => {
        if (job.volume !== turn.volume || job.input.kind !== "scene" || job.controller.signal.aborted) return latest;
        return Math.max(latest, job.turn.sequence);
      }, published ?? 0) || undefined;
      const batch: Batch = { original: turn, places: head.options.drawing === "places", frames: [],
        event: patch.keyframe > 0 || patch.major };
      for (const frame of automaticShots(head, turn, patch, firstVisit, last)) {
        this.enqueue(id, { revision: head.revision, requestId: randomUUID(), kind: "scene",
          turnId: turn.id, frame, name: "", direction: "" }, true, batch,
          patch.major || head.options.drawing === "cinema" || batch.places);
      }
    });
  }

  private automatic(id: string, work: (store: StoryStore, head: StoryHead) => void) {
    // 画面队列故障不得将已落库的正文误报为失败。
    try {
      const store = this.library.get(id);
      const { head, continuity } = store.read().manuscript;
      if (!head.options.painter || head.options.drawing === "manual" || continuity.unsettled) return;
      work(store, head);
    } catch (error) { this.errors.set(id, storyFailure(error).message); }
  }

  enqueue(id: string, input: PaintInput, automatic = false, batch?: Batch, important = false) {
    if (this.closed || this.removed.has(id)) throw revisionConflict();
    const store = this.library.get(id);
    const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const previous = store.request(input.requestId);
    if (previous) {
      if (previous.kind === "paint" && previous.fingerprint === fingerprint) return;
      throw new AppError(409, "STORY_PAINT_CONFLICT", "这次绘影的内容已经改变，请重新发起。");
    }
    const { manuscript: { head } } = store.read();
    const { options } = head;
    const turn = store.turn(input.turnId);
    if (!turn?.frames[input.frame] || head.revision !== input.revision) throw revisionConflict();
    if (!options.painter) throw new AppError(409, "STORY_PAINTER_REQUIRED", "请先在本部故事设置中选择绘影服务。");
    const volume = input.kind === "scene" ? turn.volume : currentVolume(head).number;
    const queue = this.jobs.get(id) ?? [];
    if (automatic && options.imageLimit !== null) {
      const pending = queue.filter(j => j.automatic && j.volume === volume && !j.dispatched && !j.controller.signal.aborted).length;
      if (pending + this.calls.costs(id, volume).automatic >= options.imageLimit) return;
    }
    const slot = [input.kind, volume, input.kind === "scene" ? input.turnId + "/" + input.frame : input.name].join("/");
    if (queue.some(j => j.slot === slot && !j.controller.signal.aborted)) {
      throw new AppError(409, "STORY_PAINT_BUSY", "这张画面正在绘制中。");
    }
    if (input.kind === "portrait" && !head.world.people.some(p => p.name === input.name)) {
      throw new AppError(404, "STORY_PERSON_MISSING", "请选择已有的人物。");
    }
    if (input.base && (input.kind !== "portrait" || !store.artwork().some(art =>
      art.id === input.base && art.name === input.name && art.kind === "portrait" &&
      (art.sequence ?? 0) >= head.validFrom && !head.retired?.includes(art.id)))) {
      throw new AppError(409, "STORY_REFERENCE_INVALID", "请从此人的有效定妆图中选择参考。");
    }
    const historical = input.kind === "scene" && turn.id !== store.latest().id;
    const book = historical ? store.atTurn(turn.sequence) : head;
    if (historical) {
      // 下一轮的前像可能已经包含玩家改过的新设置，重画改用正文当时的画法。
      if (turn.artStyle) book.options.artStyle = turn.artStyle;
      else delete book.options.artStyle;
    }
    store.start(input.requestId, "paint", fingerprint, this.now().toISOString());
    let scene = turn;
    if (input.kind === "scene") {
      const before = departureScene(turn, store.previous(turn.id)?.head);
      if (input.frame < (turn.arrival ?? 0)) scene = before;
      if (turn.cuts?.length) {
        const previous = { ...before, id: "", sequence: turn.sequence - 1, cuts: [], arrival: 0 };
        const at = stageTimeline([previous, turn]).at(turn.id, input.frame);
        if (at) scene = { ...scene, people: at.people, place: at.place, clock: at.clock };
      }
    }
    const priority = !automatic ? "manual" : important || !batch ? "important" : "ordinary";
    const job: Job = { input, book, turn: scene, volume, automatic, model: options.painter, historical,
      slot, dispatched: false, controller: new AbortController(), priority, ...(batch && { batch }) };
    batch?.frames.push(input.frame);
    // 正在处理的队首保持不动。其余按手动、重要、普通排队，同一组电影镜头保留原顺序。
    const rank = { manual: 0, important: 1, ordinary: 2 };
    const next = queue.findIndex((j, i) => i > 0 && rank[j.priority] > rank[priority]);
    queue.splice(next < 0 ? queue.length : next, 0, job);
    this.errors.delete(id);
    this.jobs.set(id, queue);
    if (!this.running.has(id)) this.launch(id, store, queue);
  }

  private launch(id: string, store: StoryStore, queue: Job[]) {
    const work = Promise.resolve().then(() => this.drain(id, store, queue)).catch(error => {
      queue.length = 0;
      if (!this.removed.has(id)) this.errors.set(id, storyFailure(error).message);
    }).finally(() => {
      this.running.delete(id);
      const removed = this.removed.delete(id);
      if (!removed && queue.length) this.launch(id, store, queue);
      else this.jobs.delete(id);
    });
    this.running.set(id, work);
  }

  private async drain(id: string, store: StoryStore, queue: Job[]) {
    while (queue.length && !this.removed.has(id)) {
      const job = queue[0]!;
      const key = job.input.requestId;
      try {
        const accepted = await this.draw(store, job);
        if (this.removed.has(id)) return;
        store.settle(key, accepted ? "published" : "cancelled");
        if (accepted && job.input.kind === "cover") this.library.sync(store.read().manuscript.head);
      } catch (error) {
        if (this.removed.has(id)) return;
        const failure = storyFailure(error);
        const cancelled = job.controller.signal.aborted;
        store.settle(key, cancelled ? "cancelled" : "failed", failure.code);
        if (!cancelled) this.errors.set(id, failure.code === "STORY_TIMEOUT"
          ? "绘影等待超时，已保留旧画面。可稍后手动重绘。"
          : failure.code === "STORY_MODEL_FAILED" ? "绘影未能完成，已保留原画。请检查绘影服务。" : failure.message);
      } finally { queue.shift(); }
    }
  }

  private async plan(job: Job, signal: AbortSignal): Promise<ShotPlan | undefined> {
    const { book, batch, input, volume } = job;
    if (input.kind !== "scene") return;
    const fallback: ShotPlan = { display: batch?.places
      ? { kind: "environment" } : batch && !batch.event && book.options.drawing === "keyframes"
        ? { kind: "tableau" } : { kind: "moment", through: input.frame }, composition: "" };
    if (!batch) return fallback;
    const model = (book.options.useVisualDirector && this.directory.director()) || book.options.writer;
    if (!batch.plans && model) {
      // 同一部书串行消费，首个获准发出的镜头负责规划。格式异常时保留已定分镜，不二次请求。
      batch.plans = new Map();
      try {
        const text = await this.models.text({ owner: book.id, volume, model, purpose: "visual-plan", signal,
          ...shotPrompt(book, batch.original, batch.frames, batch.places) });
        batch.plans = parseShots(text, batch.frames, batch.original, batch.places);
      } catch {
        signal.throwIfAborted();
        this.errors.set(book.id, "画面规划不可用，本组按原分镜绘制。");
      }
    }
    return batch.plans?.get(input.frame) ?? fallback;
  }

  private async draw(store: StoryStore, job: Job) {
    const { turn, book, input, volume, historical, model, automatic, controller } = job;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240000)]);
    const valid = (received = false) => {
      if (signal.aborted) return false;
      const current = store.turn(turn.id);
      const state = store.read().manuscript.head;
      if (!current || current.frames[input.frame]?.text !== turn.frames[input.frame]!.text) return false;
      // 发出后才发生的变化只阻止旧图复用到现在。旧场景和封面留在画册，定妆候选失效。
      if (!historical && turn.sequence < state.validFrom &&
        !(received && input.kind !== "portrait") && !(input.kind === "scene" && job.priority !== "ordinary")) return false;
      if (input.kind === "cover" && (currentVolume(state).number !== volume || currentVolume(state).cover !== currentVolume(book).cover)) return false;
      return true;
    };
    if (!valid()) return false;
    const shot = await this.plan(job, signal);
    if (!valid()) return false;
    const high = book.options.drawing === "cinema" && input.kind !== "portrait";
    if (shot?.display.subjects !== undefined) {
      // 明确的空名单代表无人需要定妆参考。只有缺少标注时才按当时的在场名单回退。
      shot.display.subjects = shot.display.subjects.filter(name => turn.people.includes(name));
    }
    const limit = storyImageLimit(this.directory.require("image", model));
    const refs = shot?.display.kind !== "environment" && limit > 0 ? store.artwork().filter(a => {
      if (a.kind !== "portrait" || book.retired?.includes(a.id)) return false;
      const seq = store.turn(a.turnId)?.sequence;
      if (!seq || seq > turn.sequence || seq < book.validFrom) return false;
      if (input.kind === "portrait") return input.base ? input.base === a.id : a.selected && a.name === input.name;
      return a.selected && (shot?.display.subjects ?? turn.people).includes(a.name);
    }).slice(-limit) : [];
    let prompt = imageBrief(book, turn, input, refs, store.turns(turn.volume, 6), shot);
    const references = refs.map(a => store.image(a.id)!).filter(Boolean);
    // 优先为出镜人物保留定妆名额。仅在明确授权的模型和当前作品内取样，纯背景不带人像。
    const selected = activeStyleImage({ ...book.options, painter: model });
    const current = store.read().manuscript.head;
    if (selected && selected === activeStyleImage(current.options) && references.length < limit &&
        shot?.display.kind !== "environment" && (current.validFrom === book.validFrom)) {
      const sample = store.image(selected);
      if (sample) prompt += styleInstruction(references.push(sample));
    }
    job.dispatched = true;
    const image = await this.render({ owner: book.id, volume, purpose: input.kind, model, automatic },
      prompt, references, high, signal);
    if (!valid(true)) return false;
    const item: Artwork = { id: input.requestId, kind: input.kind, turnId: turn.id, frame: input.frame,
      volume, name: input.name, selected: false, created: this.now().toISOString(), ...(shot && { display: shot.display }) };
    return store.publishImage(item, image, state => {
      if (turn.sequence < state.head.validFrom) return false;
      currentVolume(state.head).cover = item.id;
      return true;
    }, input.kind !== "portrait");
  }

  private render(context: Parameters<StoryModels["run"]>[0], prompt: string, references: StoryImage[],
    high: boolean, signal: AbortSignal) {
    const model = context.model;
    const local = this.directory.require("image", model).protocol === "comfyui";
    const portrait = context.purpose === "portrait";
    const size = local ? { width: portrait ? 720 : 1280, height: portrait ? 1280 : 720 } :
      dimensions(model.modelName, portrait, high);
    return this.models.run(context, async report => {
      const image = await this.generate({ model, prompt, signal, references, ...size, quality: high ? "high" : "medium",
        usage(inputTokens, outputTokens, estimate) {
          report.usage({ inputTokens, outputTokens });
          if (estimate !== undefined) report.estimate(estimate);
        } }).catch(error => {
        if (signal.aborted) throw signal.reason;
        throw error;
      });
      signal.throwIfAborted();
      report.first();
      return image;
    });
  }

  cancel(id: string, remove = false, coverOnly = false) {
    for (const job of this.jobs.get(id) ?? []) {
      if (!coverOnly || job.input.kind === "cover") job.controller.abort();
    }
    if (remove) {
      if (this.running.has(id)) this.removed.add(id);
      this.jobs.delete(id);
    }
    this.errors.delete(id);
  }
  async close() {
    this.closed = true;
    for (const id of this.jobs.keys()) this.cancel(id);
    this.trial?.cancel.abort();
    await Promise.allSettled([...this.running.values(), this.trial?.task]);
  }
}

function styleInstruction(index: number) {
  return "\n第 " + index + " 张是画风参考图，仅参考线条、比例、笔触、材质和上色。不要复制图中人物、服饰、动作、场景或光照。当前分镜和永久事实优先。";
}
