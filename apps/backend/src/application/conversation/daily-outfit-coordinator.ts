import { createHash } from "node:crypto";
import { isIncompleteCompletion, type ModelPort, type ModelUsage } from "../../domain/model.js";
import { mergeModelUsage, type TokenUsageCallEvent } from "../../domain/token-usage.js";
import { AutonomyQueue } from "./autonomy-queue.js";
import { DailyOutfitStore } from "../../storage/conversation/daily-outfit-store.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import { resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { localDateHourMs } from "../../domain/autonomy-clock.js";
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
  autonomyQueue?: AutonomyQueue;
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
  private readonly resources: AutonomyQueue;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly deps: DailyOutfitDeps) {
    this.resources = deps.autonomyQueue ?? new AutonomyQueue(() => deps.now().getTime());
  }

  start(): void {
    const now = this.deps.now().toISOString();
    for (const roleId of this.deps.candidates()) {
      try {
        this.deps.access.withStore(roleId, ({business}) =>
          new DailyOutfitStore(business.db,roleId,localDateFromIso(now,this.deps.timeZone)).recover(now));
      } catch { continue; }
      this.enqueue(roleId);
    }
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
    this.resources.cancel("outfit:"+roleId);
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
    this.resources.cancel("outfit:"+roleId);
    const active = this.active.get(roleId);
    active?.controller.abort();
    active?.foreground?.release();
    return active?.completion ?? Promise.resolve();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    for (const id of this.queue) this.resources.cancel("outfit:"+id);
    this.queue.clear();
    await Promise.all([...this.active.keys()].map(roleId => this.cancel(roleId)));
  }

  private enqueue(roleId: string): void {
    if (this.closed || this.active.has(roleId) || this.queue.has(roleId) ||
        !this.deps.canStart(roleId) || this.deps.isChatRunning(roleId)) return;
    const today = localDateFromIso(this.deps.now().toISOString(), this.deps.timeZone);
    try {
      const needsSelection = this.deps.access.withStore(roleId, storage => {
        const role = storage.business.getRole(roleId);
        const reviews = new DailyOutfitStore(storage.business.db,roleId,today);
        const review = reviews.review();
        if (review?.status === "selected") {
          if (role.state.outfitReviewedOn !== today && role.stateVersion === review.expected_state_version) return true;
          reviews.settle("stale",this.deps.now().toISOString());
          return false;
        }
        if (role.state.outfitReviewedOn === today || review && review.status !== "pending") return false;
        const items = new AppearanceStore(storage.business.db, roleId).listOutfits();
        if (items.length === 1) return role.state.outfitId !== items[0]!.outfitId;
        if (items.length < 2 || !this.deps.bindings.hasChatBinding(roleId)) return false;
        // 已到期的明确提醒先交给正常调度，日审等下一次空闲检查。
        return !reviews.reminderDue(this.deps.now().toISOString());
      });
      if (needsSelection) this.queue.add(roleId);
    } catch {
      // 未就绪或正在被移除的角色在下一次周期检查时重新判定。
    }
  }

  private reminderDue(roleId: string) {
    const now = this.deps.now().toISOString();
    return this.deps.access.withStore(roleId,({business}) =>
      new DailyOutfitStore(business.db,roleId,localDateFromIso(now,this.deps.timeZone)).reminderDue(now));
  }

  private drain(readyRole?: string): void {
    if (this.closed) return;
    for (const roleId of readyRole ? [readyRole] : this.queue) {
      if (!this.queue.has(roleId)) continue;
      if (this.active.has(roleId)) continue;
      if (!this.deps.canStart(roleId) || this.deps.isChatRunning(roleId)) {
        this.queue.delete(roleId);
        this.resources.cancel("outfit:"+roleId);
        continue;
      }
      // 等待共享资源时提醒可能已经到期，撤销未领取的预约并交回调度器。
      if (this.reminderDue(roleId)) {
        this.queue.delete(roleId);
        this.resources.cancel("outfit:"+roleId);
        this.deps.idle(roleId);
        continue;
      }
      const resourceId = this.deps.bindings.chatResourceId(roleId) ?? roleId;
      const release = this.resources.acquire("outfit:"+roleId,roleId,resourceId,() => this.drain(roleId));
      if (!release) continue;
      this.queue.delete(roleId);
      const ticket = { roleId, generation: ++this.nextGeneration, controller: new AbortController() };
      const completion = Promise.resolve().then(() => this.pick(ticket))
        .catch(() => undefined)
        .finally(() => {
          const current = this.active.get(roleId);
          if (current?.generation !== ticket.generation) return;
          current.foreground?.release();
          this.active.delete(roleId);
          release();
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
    const { role, outfits, persona, review, context } = this.deps.access.withStore(roleId, storage => {
      const db = storage.business.db;
      const role = storage.business.getRole(roleId);
      const window = storage.business.getDefaultWindow(roleId);
      const { state, updatedAt } = new SceneLedgerStore(db, roleId).getWindowState(window.windowId, window.dialogueMode);
      const projection = resolveActiveRoleCardProjection({
        userCallName: this.deps.access.userProfile(roleId, role.definition.payload.userCallName).userCallName,
        definition: role.definition,
        displayName: role.displayName,
        progression: state.progression,
        ...localDateTimeLabelFromIso(now, this.deps.timeZone),
      });
      const outfits = new AppearanceStore(db, roleId).listOutfits();
      const groups = resolveEffectiveRolePreset(new RoleDialoguePresetStore(db,roleId).getVersionConfig(null)).enabledBuiltinGroups;
      const realtime = state.timeAndScene.clockMode === "realtime" && updatedAt &&
        localDateFromIso(updatedAt,this.deps.timeZone) === localDate;
      // 仅投影类别。委托只保留来源分类，任何人的日程正文、主题、自由文本状态都不出库。
      const since = new Date(localDateHourMs(localDate,0,this.deps.timeZone)).toISOString();
      const until = new Date(localDateHourMs(localDate,24,this.deps.timeZone)).toISOString();
      const scheduleCategories = db.prepare(`SELECT DISTINCT CASE
          WHEN origin IN ('desktop_user','direct_user') THEN '提醒'
          WHEN intent LIKE '%运动%' OR intent LIKE '%跑步%' THEN '运动'
          WHEN intent LIKE '%出门%' OR intent LIKE '%旅行%' THEN '外出'
          WHEN intent LIKE '%工作%' OR intent LIKE '%会议%' THEN '工作'
          ELSE '日常' END AS category FROM autonomy_schedules
        WHERE role_id=? AND due_at>=? AND due_at<? AND status IN ('pending','executing','candidate_pending')
        GROUP BY category ORDER BY min(due_at),category LIMIT 2`).pluck().all(roleId,since,until);
      const mood = groups.has("present_and_spatial")
        ? (realtime && state.present.find(p => p.kind === "role")?.mood) ||
          (typeof role.state.mood === "string" ? role.state.mood : "") : "";
      const weather = realtime && groups.has("time_and_scene") ? state.timeAndScene.weather : "";
      const current = outfits.find(item => item.outfitId === role.state.outfitId)?.outfitId;
      const recent = db.prepare(`SELECT r.outfit_id FROM daily_outfit_reviews r JOIN outfits o ON o.outfit_id=r.outfit_id
        WHERE r.role_id=? AND o.role_id=r.role_id AND r.status='applied' AND o.deleted_at IS NULL AND r.local_date<?
        ORDER BY r.local_date DESC LIMIT 3`).pluck().all(roleId,localDate);
      const context = { scheduleCategories, currentOutfitId:current, recentOutfitIds:recent,
        mood: mood.match(/开心|愉快|平静|疲惫|放松|低落|紧张|兴奋|轻松/u)?.[0],
        weather: weather.match(/晴|多云|阴|小雨|大雨|雨|雪|高温|寒冷|大风|炎热/u)?.[0] };
      return { role, outfits, persona: projection.persona, context,
        review: new DailyOutfitStore(db,roleId,localDate).review() };
    });
    if (role.state.outfitReviewedOn === localDate) return;
    if (review?.status === "selected" && review.outfit_id) {
      this.commit({ ...ticket, localDate, expectedStateVersion:review.expected_state_version }, review.outfit_id);
      return;
    }
    if (!outfits.length || review && review.status !== "pending") return;
    const attempt: OutfitAttempt = { ...ticket, localDate, expectedStateVersion: role.stateVersion };
    if (outfits.length === 1) {
      const id = outfits[0]!.outfitId;
      if (this.deps.access.withStore(roleId, ({business}) =>
        new DailyOutfitStore(business.db,roleId,localDate).single(role.stateVersion,now,id))) this.commit(attempt,id);
      return;
    }
    if (!this.deps.bindings.hasChatBinding(roleId)) return;
    const binding = this.deps.bindings.resolveChat(roleId);
    const model = this.deps.model(binding);
    if (this.reminderDue(roleId)) return;
    const lease = this.deps.claim(roleId, binding.resourceId);
    if (!lease.admitted) return;
    try {
      const modelCallId = this.deps.access.withStore(roleId, ({business}) =>
        new DailyOutfitStore(business.db,roleId,localDate).charge(role.stateVersion,this.deps.now().toISOString(),this.deps.timeZone,{
          resourceId:binding.resourceId, modelName:binding.modelName, protocol:binding.config.protocol,
        }));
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
            ...context,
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
        this.deps.access.withStore(roleId, ({business:{db}}) => db.transaction(() => {
          new ConversationStore(db,roleId).finishModelCall({modelCallId,status,errorCode,usage,now:occurredAt});
          const reviews = new DailyOutfitStore(db,roleId,localDate);
          if (succeeded && selected) reviews.select(modelCallId,selected,occurredAt);
          else reviews.settle(signal.aborted ? "interrupted" : "failed",occurredAt);
        })());
        this.deps.onModelCallFinished({
          sourceCallId: `role:${roleId}:${modelCallId}`, roleId, resourceId: binding.resourceId,
          protocol: binding.config.protocol, modelName: binding.modelName, category: "autonomy", status, occurredAt, usage,
        });
      }
      if (this.current(attempt)) {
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
    const changed = this.deps.access.withStore(roleId, storage => storage.business.db.transaction(() => {
      const db = storage.business.db;
      const role = storage.business.getRole(roleId);
      const reviews = new DailyOutfitStore(db,roleId,localDate);
      const review = reviews.review();
      if (review?.status !== "selected" || review.outfit_id !== outfitId || !this.current(attempt)) return false;
      if (localDateFromIso(now,this.deps.timeZone) !== localDate || role.stateVersion !== expectedVersion ||
          role.state.outfitReviewedOn === localDate || !new AppearanceStore(db, roleId).getOutfit(outfitId)) {
        reviews.settle("stale",now);
        return false;
      }
      if (!reviews.settle("applied",now)) return false;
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
        const protectedScene = performed || timeAndScene.clockMode === "story" || (roleAttire &&
          (roleAttire.state !== "intact" || roleAttire.baseOutfitId && roleAttire.baseOutfitId !== previousOutfitId ||
            roleAttire.effectiveClothing || roleAttire.hairAndBodyDelta || roleAttire.occlusionNote));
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
    }).immediate());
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
