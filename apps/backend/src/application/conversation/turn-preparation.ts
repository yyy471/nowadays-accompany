import type { MemoryFactVersion } from "../../domain/memory-fact.js";
import type { RecallBrief } from "../../domain/conversation.js";
import { AppError } from "../../domain/errors.js";
import type { ModelImageAttachment } from "../../domain/model.js";
import type { AgentToolCatalog } from "./tool-catalog-types.js";
import { PreparationClock, type TurnPreparationMetrics } from "./turn-preparation-metrics.js";

export interface PreparationContext {
  roleId: string;
  windowId: string;
  executionId: string;
  signal: AbortSignal;
  /** 与 performance.now() 同一时基的绝对上限。 */
  deadline: number;
  inputRevision: string;
}

type RecallResult = { factSearch?: string; facts?: MemoryFactVersion[]; briefs: RecallBrief[]; warning: string | null };
type Attachments = Map<string, ModelImageAttachment[]>;
type Close = () => Promise<void>;
/** 初始化期间即登记，正常结束与异常撤销共用同一个幂等释放操作。 */
export type RegisterPreparationCleanup = (close: Close) => Close;

export interface PreparedTurnResources<T> {
  snapshot: T;
  attachments: Attachments;
  catalog: AgentToolCatalog;
  recall: RecallResult;
  warnings: string[];
  metrics: Readonly<TurnPreparationMetrics>;
  dispose(keepCatalog?: boolean): Promise<void>;
}

export interface PreparationSteps<T> {
  waitForStage(signal: AbortSignal): Promise<void>;
  freeze(): T;
  attachments(signal: AbortSignal): Promise<Attachments>;
  tools(signal: AbortSignal, register: RegisterPreparationCleanup): Promise<AgentToolCatalog>;
  /** 续行借用的目录仍由原任务链负责关闭。 */
  borrowed?: AgentToolCatalog;
  authorize(snapshot: T, catalog: AgentToolCatalog, context: PreparationContext): void;
  recall:
    | { kind: "independent"; run(signal: AbortSignal): Promise<RecallResult> }
    | { kind: "afterFreeze"; run(snapshot: T, signal: AbortSignal): Promise<RecallResult> };
}

export const TURN_PREPARATION_TIMEOUT_MS = 45_000;

/** 即使上游忽略取消，也要停止等待，并接住迟到的拒绝。 */
async function cancellable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** 只在当前执行内并行。先冻结再走有日期依赖的召回，工具授权是发出请求前的最后一道检查。 */
export class TurnPreparation {
  constructor(
    private readonly now: () => number = () => performance.now(),
    // 覆盖现有向量查询和在线补算各 3 秒的预算，单项超时仍先由检索层降级 FTS。
    private readonly recallBudgetMs = 6_500,
  ) {}

  async prepare<T>(ctx: PreparationContext, steps: PreparationSteps<T>): Promise<PreparedTurnResources<T>> {
    ctx.signal.throwIfAborted();
    const clock = new PreparationClock(this.now);
    const stop = new AbortController();
    const signal = AbortSignal.any([ctx.signal, stop.signal]);
    const timeout = () => new AppError(504, "TURN_PREPARATION_TIMEOUT", "本轮对话准备超时");
    const remaining = ctx.deadline - this.now();
    if (remaining <= 0) throw timeout();
    const timer = setTimeout(() => stop.abort(timeout()), Math.ceil(remaining));
    const cleanups = new Set<Close>();
    let closing: Promise<void> | undefined;
    let acquired: AgentToolCatalog | undefined;
    let images: Attachments | undefined;
    const register: RegisterPreparationCleanup = close => {
      let closed: Promise<void> | undefined;
      const once = () => closed ??= Promise.resolve().then(close).finally(() => cleanups.delete(once));
      if (closing) void once().catch(() => {});
      else cleanups.add(once);
      return once;
    };
    const dispose = (keepCatalog = false) => closing ??= (async () => {
      images?.clear();
      const jobs = [...cleanups].map(close => close());
      if (!keepCatalog && acquired) jobs.push(Promise.resolve().then(() => acquired!.close()));
      await Promise.allSettled(jobs);
    })();
    const timed = async <V>(work: () => Promise<V>) => {
      signal.throwIfAborted();
      const value = await work();
      signal.throwIfAborted();
      return { value, at: clock.elapsed() };
    };

    try {
      const stage = timed(async () => {
        await steps.waitForStage(signal);
        signal.throwIfAborted();
        return steps.freeze();
      });
      const attachments = timed(async () => {
        const loaded = await steps.attachments(signal);
        if (closing) loaded.clear();
        else images = loaded;
        return loaded;
      });
      const tools = timed(async () => {
        const catalog = await steps.tools(signal, register);
        if (catalog !== steps.borrowed) {
          if (closing) await catalog.close();
          else acquired = catalog;
        }
        return catalog;
      });
      const recall = timed(async () => {
        const plan = steps.recall;
        if (plan.kind === "independent") return this.recall(signal, plan.run);
        const snapshot = (await stage).value;
        return this.recall(signal, child => plan.run(snapshot, child));
      });
      const [frozen, loaded, directory, candidates] = await cancellable(
        Promise.all([stage, attachments, tools, recall]), signal);
      signal.throwIfAborted();
      if (this.now() >= ctx.deadline) throw timeout();
      steps.authorize(frozen.value, directory.value, ctx);
      signal.throwIfAborted();
      if (this.now() >= ctx.deadline) throw timeout();
      // 成功交接后由执行器根据任务是否续行决定保留或关闭借用的目录。
      acquired = directory.value;
      const metrics = clock.finish({ stageReadyAt: frozen.at, recallReadyAt: candidates.at,
        attachmentsReadyAt: loaded.at, toolsReadyAt: directory.at });
      return { snapshot: frozen.value, attachments: loaded.value, catalog: directory.value,
        recall: candidates.value, warnings: [...directory.value.warnings], metrics, dispose };
    } catch (error) {
      stop.abort(error);
      await dispose();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async recall(parent: AbortSignal, run: (signal: AbortSignal) => Promise<RecallResult>): Promise<RecallResult> {
    parent.throwIfAborted();
    const timeout = new AbortController();
    const signal = AbortSignal.any([parent, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), this.recallBudgetMs);
    try {
      return await cancellable(run(signal), signal);
    } catch (error) {
      parent.throwIfAborted();
      if (!timeout.signal.aborted) throw error;
      return { briefs: [], warning: "MEMORY_RECALL_TIMEOUT" };
    } finally {
      clearTimeout(timer);
    }
  }
}
