import { createHash } from "node:crypto";
import { isIncompleteCompletion, type ModelPort, type ModelUsage } from "../../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { AutonomyStore } from "../../storage/conversation/autonomy-store.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { AppearanceStore } from "../../storage/media/appearance-store.js";
import { localDateFromIso, localDateTimeLabelFromIso } from "../../storage/memory/evidence.js";
import type { RoleAccess } from "../role/role-access.js";
import { resolveActiveRoleCardProjection } from "../role/role-card-compiler.js";
import type { ModelBindingResolver, ResolvedModelBinding } from "../resources/model-binding-resolver.js";
import type { ModelCallClaim } from "../resources/model-maintenance.js";
import type { OutfitPreparationPort, OutfitPreparationState } from "./conversation-internal-types.js";

export type OutfitWaitClock = (ms: number, elapsed: () => void) => () => void;

const waitForOutfit: OutfitWaitClock = (ms, elapsed) => {
  const timer = setTimeout(elapsed, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

interface OutfitAttempt {
  roleId: string;
  generation: number;
  controller: AbortController;
  localDate: string;
  expectedStateVersion: number;
}

type ActiveOutfit = Pick<OutfitAttempt, "roleId" | "generation" | "controller"> & {
  completion: Promise<void>;
  foreground?: { ready: Promise<void>; release(): void };
};

interface DailyOutfitDeps {
  waitClock?: OutfitWaitClock;
  access: RoleAccess;
  bindings: ModelBindingResolver;
  model: (binding: ResolvedModelBinding) => ModelPort;
  claim: (roleId: string, resourceId: string) => ModelCallClaim;
  candidates: () => string[];
  canStart: (roleId: string) => boolean;
  isChatRunning: (roleId: string) => boolean;
  now: () => Date;
  timeZone: string | undefined;
  changed: (roleId: string) => void;
  idle: (roleId: string) => void;
  onModelCallFinished: (event: TokenUsageCallEvent) => void;
}

export class DailyOutfitCoordinator implements OutfitPreparationPort {
  private readonly active = new Map<string, ActiveOutfit>();
  private nextGeneration = 0;
  private readonly queue = new Set<string>();
  private readonly attempted = new Map<string, string>();
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly deps: DailyOutfitDeps) {}

  start(): void {
    for (const roleId of this.deps.candidates()) this.enqueue(roleId);
    this.drain();
    this.timer = setInterval(() => this.checkMorning(), 60_000);
    this.timer.unref();
  }

  checkMorning(): void {
    const now = this.deps.now();
    const local = new Intl.DateTimeFormat("en-GB", {
      ...(this.deps.timeZone ? { timeZone: this.deps.timeZone } : {}),
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(now);
    const [hour = 0, minute = 0] = local.split(":").map(Number);
    const date = localDateFromIso(now.toISOString(), this.deps.timeZone);
    for (const roleId of this.deps.candidates()) {
      const jitter = createHash("sha256").update(roleId).update(date).digest().readUInt32BE(0) % 16;
      if (hour * 60 + minute >= 420 + jitter) this.enqueue(roleId);
    }
    this.drain();
  }

  request(roleId: string): void {
    this.enqueue(roleId);
    this.drain();
  }

  isBusy(roleId: string): boolean {
    return this.active.has(roleId);
  }

  state(roleId: string): OutfitPreparationState {
    const current = this.active.get(roleId);
    if (current) return current.controller.signal.aborted ? "yielding" : "running";
    return this.queue.has(roleId) ? "queued" : "idle";
  }

  isPreparing(roleId: string): boolean {
    return this.state(roleId) !== "idle";
  }

  yieldToForeground(roleId: string): Promise<void> | void {
    this.queue.delete(roleId);
    const active = this.active.get(roleId);
    if (!active || active.controller.signal.aborted) return;
    if (active.foreground) return active.foreground.ready;
    // 直聊和玩家点名共享一次等待。到期只撤销提交权，真实租约仍归原调用负责。
    let resolve!: () => void;
    const ready = new Promise<void>(done => { resolve = done; });
    const clear = (this.deps.waitClock ?? waitForOutfit)(200, () => {
      if (this.active.get(roleId) === active) active.controller.abort();
      resolve();
    });
    active.foreground = { ready, release: () => { clear(); resolve(); } };
    return ready;
  }

  cancel(roleId: string): Promise<void> {
    this.queue.delete(roleId);
    const active = this.active.get(roleId);
    active?.controller.abort();
    active?.foreground?.release();
    return active?.completion ?? Promise.resolve();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    this.queue.clear();
    await Promise.all([...this.active.keys()].map(roleId => this.cancel(roleId)));
  }

  private enqueue(roleId: string): void {
    if (this.closed || this.active.has(roleId) || this.queue.has(roleId) ||
        !this.deps.canStart(roleId) || this.deps.isChatRunning(roleId)) return;
    const today = localDateFromIso(this.deps.now().toISOString(), this.deps.timeZone);
    if (this.attempted.get(roleId) === today) return;
    try {
      const needsSelection = this.deps.access.withStore(roleId, storage => {
        const role = storage.business.getRole(roleId);
        if (role.state.outfitReviewedOn === today) return false;
        const items = new AppearanceStore(storage.business.db, roleId).listOutfits();
        if (items.length === 1) return role.state.outfitId !== items[0]!.outfitId;
        return items.length >= 2 && this.deps.bindings.hasChatBinding(roleId);
      });
      if (needsSelection) this.queue.add(roleId);
    } catch {
      // 未就绪或正在被移除的角色在下一次周期检查时重新判定。
    }
  }

  private drain(): void {
    if (this.closed) return;
    for (const roleId of this.queue) {
      if (this.active.size >= 2) return;
      if (this.active.has(roleId)) continue;
      this.queue.delete(roleId);
      if (!this.deps.canStart(roleId) || this.deps.isChatRunning(roleId)) continue;
      const ticket = { roleId, generation: ++this.nextGeneration, controller: new AbortController() };
      const completion = Promise.resolve().then(() => this.pick(ticket))
        .catch(() => undefined)
        .finally(() => {
          const current = this.active.get(roleId);
          if (current?.generation !== ticket.generation) return;
          current.foreground?.release();
          this.active.delete(roleId);
          this.deps.idle(roleId);
          this.drain();
        });
      this.active.set(roleId, { ...ticket, completion });
    }
  }

  private current(attempt: OutfitAttempt): boolean {
    return !this.closed && !attempt.controller.signal.aborted &&
      this.active.get(attempt.roleId)?.generation === attempt.generation;
  }

  private async pick(ticket: Pick<OutfitAttempt, "roleId" | "generation" | "controller">): Promise<void> {
    const { roleId, controller: { signal } } = ticket;
    if (signal.aborted || !this.deps.canStart(roleId) || this.deps.isChatRunning(roleId)) return;
    const now = this.deps.now().toISOString();
    const localDate = localDateFromIso(now, this.deps.timeZone);
    const { role, outfits, persona } = this.deps.access.withStore(roleId, storage => {
      const db = storage.business.db;
      const role = storage.business.getRole(roleId);
      const window = storage.business.getDefaultWindow(roleId);
      const { state } = new SceneLedgerStore(db, roleId).getWindowState(window.windowId, window.dialogueMode);
      const projection = resolveActiveRoleCardProjection({
        userCallName: this.deps.access.userProfile(roleId, role.definition.payload.userCallName).userCallName,
        definition: role.definition,
        displayName: role.displayName,
        progression: state.progression,
        ...localDateTimeLabelFromIso(now, this.deps.timeZone),
      });
      return { role, outfits: new AppearanceStore(db, roleId).listOutfits(), persona: projection.persona };
    });
    if (role.state.outfitReviewedOn === localDate || this.attempted.get(roleId) === localDate || !outfits.length) return;
    const attempt: OutfitAttempt = { ...ticket, localDate, expectedStateVersion: role.stateVersion };
    if (outfits.length === 1) {
      if (role.state.outfitId !== outfits[0]!.outfitId) this.commit(attempt, outfits[0]!.outfitId);
      return;
    }
    if (!this.deps.bindings.hasChatBinding(roleId)) return;
    const binding = this.deps.bindings.resolveChat(roleId);
    const model = this.deps.model(binding);
    const lease = this.deps.claim(roleId, binding.resourceId);
    if (!lease.admitted) return;
    try {
      const modelCallId = this.deps.access.withStore(roleId, storage => {
        const db = storage.business.db;
        return db.transaction(() => {
          const budget = new AutonomyStore(db, roleId, this.deps.timeZone).consumePoint({ now });
          if (budget.exhausted) return null;
          return new ConversationStore(db, roleId).startModelCall({
            executionId: null, resourceId: binding.resourceId, modelName: binding.modelName,
            protocol: binding.config.protocol, purpose: "autonomous", counted: budget.counted, now,
          });
        })();
      });
      if (modelCallId === null) return;
      let output = "";
      let usage: ModelUsage | null = null;
      let completed = false;
      let selected: string | undefined;
      try {
        for await (const event of model.stream({
          modelName: binding.modelName,
          resourceId: binding.resourceId,
          system: '为角色选今日衣服。只输出 JSON {"outfitId":"衣柜中的编号"}。',
          messages: [{ role: "user", content: JSON.stringify({
            name: role.displayName, persona: persona.slice(0, 400), date: localDate,
            weekday: new Intl.DateTimeFormat("zh-CN", { weekday: "long", timeZone: this.deps.timeZone }).format(new Date(now)),
            state: role.state,
            outfits: outfits.map(({ outfitId, name, description }) => ({ outfitId, name, description })),
          }) }],
          tools: [], maxOutputTokens: 256, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        })) {
          if (event.type === "text_delta") {
            output += event.text;
            if (output.length > 4096) break;
          }
          if (event.type === "usage") usage = mergeModelUsage(usage, event);
          if (event.type === "completed") completed = !isIncompleteCompletion(event);
        }
        if (completed && !signal.aborted) {
          selected = parseDailyOutfitSelection(output, outfits);
        }
      } catch {
        // 失败仍结算调用；没有有效选择时沿用现有穿搭。
      } finally {
        const succeeded = !signal.aborted && selected !== undefined;
        const status = succeeded ? "succeeded" : "failed";
        const errorCode = succeeded ? null : signal.aborted ? "DAILY_OUTFIT_SELECTION_CANCELLED" : "DAILY_OUTFIT_SELECTION_FAILED";
        const occurredAt = this.deps.now().toISOString();
        this.deps.access.withStore(roleId, storage => new ConversationStore(storage.business.db, roleId).finishModelCall({
          modelCallId, status, errorCode, usage, now: occurredAt,
        }));
        this.deps.onModelCallFinished({
          sourceCallId: `role:${roleId}:${modelCallId}`, roleId, resourceId: binding.resourceId,
          protocol: binding.config.protocol, modelName: binding.modelName, category: "autonomy", status, occurredAt, usage,
        });
      }
      if (this.current(attempt)) {
        // 被停机或取消中止时允许同日恢复后重试；非取消的完成或失败则保持同日去重。
        this.attempted.set(roleId, localDate);
        if (selected) this.commit(attempt, selected);
      }
    } finally {
      lease.release();
    }
  }

  private commit(attempt: OutfitAttempt, outfitId: string): void {
    const { roleId, expectedStateVersion: expectedVersion, localDate } = attempt;
    if (!this.current(attempt) || !this.deps.canStart(roleId) || this.deps.isChatRunning(roleId)) return;
    const now = this.deps.now().toISOString();
    if (localDateFromIso(now, this.deps.timeZone) !== localDate) return;
    const changed = this.deps.access.withStore(roleId, storage => storage.business.db.transaction(() => {
      const db = storage.business.db;
      const role = storage.business.getRole(roleId);
      if (!this.current(attempt) || role.stateVersion !== expectedVersion || role.state.outfitReviewedOn === localDate ||
          !new AppearanceStore(db, roleId).getOutfit(outfitId)) return false;
      storage.business.setState({ roleId, expectedVersion, state: { ...role.state, outfitId, outfitReviewedOn: localDate } });
      const ledger = new SceneLedgerStore(db, roleId);
      const previousOutfitId = typeof role.state.outfitId === "string" ? role.state.outfitId : null;
      for (const window of storage.business.listWindows(roleId)) {
        if (window.source === "nowadays-autonomy") continue;
        const record = ledger.getWindowState(window.windowId, window.dialogueMode);
        const { roleAttire, timeAndScene } = record.state;
        // 当天已演出的窗口保留原锚点，空闲后再选衣也不追改已发生的场景。
        const performed = record.lastMessageId !== null && record.updatedAt !== null &&
          localDateFromIso(record.updatedAt, this.deps.timeZone) === localDate;
        const protectedScene = performed || timeAndScene.clockMode === "story" || (roleAttire && roleAttire.state !== "intact");
        if (protectedScene && (roleAttire?.baseOutfitId || previousOutfitId === null)) continue;
        if (!protectedScene && !roleAttire) continue;
        const nextAttire = roleAttire ?? {
          state: "intact" as const, effectiveClothing: "", occlusionNote: "", hairAndBodyDelta: "",
        };
        ledger.saveWindowState({
          windowId: window.windowId, expectedVersion: record.version, now,
          state: { ...record.state, roleAttire: { ...nextAttire, baseOutfitId: protectedScene ? previousOutfitId : outfitId } },
        });
      }
      return true;
    })());
    if (changed) this.deps.changed(roleId);
  }
}

/** 从模型输出提取选衣 JSON（容忍代码块、前后附言与唯一服饰名回落）。 */
export function parseDailyOutfitSelection(
  raw: string,
  outfits: ReadonlyArray<{ outfitId: string; name: string }>,
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const parsed = tryParseOutfitJson(fenced) ?? tryParseEmbeddedJson(fenced);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const candidate = typeof (parsed as { outfitId?: unknown }).outfitId === "string"
    ? (parsed as { outfitId: string }).outfitId.trim()
    : "";
  if (!candidate) return undefined;
  const byId = outfits.find(item => item.outfitId === candidate);
  if (byId) return byId.outfitId;
  const byName = outfits.filter(item => item.name.trim() === candidate);
  return byName.length === 1 ? byName[0]!.outfitId : undefined;
}

function tryParseOutfitJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function tryParseEmbeddedJson(text: string): unknown {
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === "\"") inString = false;
        continue;
      }
      if (char === "\"") inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const parsed = tryParseOutfitJson(text.slice(start, index + 1));
          if (parsed !== null) return parsed;
          break;
        }
      }
    }
  }
  return null;
}
