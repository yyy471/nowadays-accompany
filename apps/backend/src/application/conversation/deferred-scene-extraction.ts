import type Database from "better-sqlite3";
import { resolveEffectiveRolePreset } from "../../domain/dialogue-preset.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { SceneExtractionStore, type SceneExtractionJob } from "../../storage/conversation/scene-extraction-store.js";
import { SceneLedgerStore } from "../../storage/conversation/scene-ledger-store.js";
import { SceneFieldStore } from "../../storage/conversation/scene-field-store.js";
import { rejectedExtractionKeys, type SceneFieldCommitResult } from "../../domain/scene-field-overlay.js";
import { RoleDialoguePresetStore } from "../../storage/role/role-dialogue-preset-store.js";
import type { RoleAccess } from "../role/role-access.js";
import {
  canExtractScene, checkedExtraction, type SceneExtractionInput, type SceneExtractionResult,
} from "./roleplay/scene-extraction/index.js";
import { sceneReplyKey, sceneSourceKey } from "./roleplay/scene-source.js";
import { reconcileHeldItems } from "./roleplay/scene-extraction/handoff.js";
import { reconcileScenePlacement } from "./roleplay/scene-extraction/placement.js";

export const SCENE_EXTRACTION_CONCURRENCY = 2;

interface DeferredDeps {
  roleAccess: Pick<RoleAccess, "withStore">;
  signal: AbortSignal;
  now(): Date;
  enabled(roleId: string): boolean;
  bindingKey(roleId: string): string | undefined;
  extract(job: SceneExtractionJob, input: SceneExtractionInput): Promise<SceneExtractionResult>;
  transport(roleId: string): Promise<unknown> | undefined;
  onIdle?(roleId: string, executionId: string | null): void;
  onSettled?(roleId: string, windowId: string): void;
  onSceneUpdated?(roleId: string, windowId: string, version: number, updatedKeys: string[]): void;
}

/** 后续正文可以推进 expectedVersion。原任务身份和领取次数从领取到补写都不能变。 */
export function ownsExtraction(current: SceneExtractionJob | null | undefined,
  job: SceneExtractionJob): current is SceneExtractionJob {
  return current?.status === "running" && current.strategy === job.strategy &&
    (job.strategy !== "assisted_once" || (job.attempt === 1 && current.expectedVersion === job.version)) && current.attempt === job.attempt &&
    current.roleId === job.roleId && current.windowId === job.windowId && current.executionId === job.executionId &&
    current.messageId === job.messageId && current.sequence === job.sequence && current.version === job.version &&
    current.dialogueMode === job.dialogueMode && current.bindingKey === job.bindingKey &&
    current.sourceKey === job.sourceKey && current.replyKey === job.replyKey &&
    current.stageEntryId === job.stageEntryId && current.definitionRevision === job.definitionRevision &&
    current.presetVersion === job.presetVersion && current.resetScene === job.resetScene &&
    current.protectPlace === job.protectPlace;
}

export function matchesPublishedReply(queue: SceneExtractionStore, job: SceneExtractionJob, reply: string) {
  const epoch = queue.outputEpoch(job, reply);
  // V61～63 已封存的旧任务只有正文摘要。只接受仍绑定原消息、没有换代的首代输出。
  return epoch !== null && (sceneReplyKey(reply, epoch) === job.replyKey ||
    (epoch === 1 && sceneReplyKey(reply) === job.replyKey));
}

/** 取材和提交各查一次。只读取本次领取的快照和原话，不能把后续消息带进旧请求。 */
function material(db: Database.Database, queue: SceneExtractionStore, job: SceneExtractionJob, forPrompt = false) {
  const { roleId, windowId, dialogueMode } = job;
  const head = queue.get(job.messageId);
  if (!ownsExtraction(head, job)) return null;
  const chain = queue.amendmentChain(head);
  const ledger = new SceneLedgerStore(db, roleId);
  const latest = ledger.getWindowState(windowId, dialogueMode);
  if (job.strategy === "assisted_once" && (chain.length !== 1 || latest.version !== head.version)) return null;
  if (latest.version < head.expectedVersion || latest.stageEntryId !== head.stageEntryId ||
      chain[0]?.messageId !== head.messageId || latest.lastMessageId !== chain.at(-1)?.messageId) return null;
  const fields = new SceneFieldStore(db, roleId);
  if (fields.anchors(windowId, ["userLocked"]).some(a => a.manualRevision > job.version)) return null;
  const frozen = ledger.getMessageSnapshot(job.messageId);
  if (!frozen || frozen.windowId !== windowId || frozen.sequence !== job.sequence) return null;
  const conversation = new ConversationStore(db, roleId);
  const role = conversation.getRoleContext();
  if (role.isBuiltin || role.definitionRevision !== job.definitionRevision) return null;
  const preset = resolveEffectiveRolePreset(new RoleDialoguePresetStore(db, roleId).getConfig());
  if (!canExtractScene(preset) || preset.version !== job.presetVersion || preset.dialogueMode !== dialogueMode) return null;
  const sources = queue.sources(head);
  if (!sources || !matchesPublishedReply(queue, head, sources.reply.content)) return null;
  const execution = conversation.getExecution(job.executionId);
  if ((execution.dialoguePresetVersion != null && execution.dialoguePresetVersion !== job.presetVersion) ||
      sceneSourceKey(execution, sources.userLines) !== head.sourceKey) return null;
  const input: SceneExtractionInput = {
    // 取材屏蔽旧待办，合入时保留原快照用于比较同值，避免把遮蔽误判成换场。
    roleName: role.displayName, preset, scene: forPrompt ? ledger.projectSnapshot(frozen, job.messageId) : frozen.snapshot,
    userLines: sources.userLines.map(line => line.content), reply: sources.reply.content,
  };
  return { head, chain, conversation, ledger, sources, input, expectedVersion: latest.version };
}

type Settlement = ({ status: "stale" | "failed" | "empty" } |
  { status: "applied" | "failed"; version: number; updatedKeys: string[] }) & { fields?: SceneFieldCommitResult };

function amend(queue: SceneExtractionStore, current: NonNullable<ReturnType<typeof material>>,
  result: SceneExtractionResult, now: string): Settlement {
  const { head, chain, ledger, conversation, sources, input, expectedVersion } = current;
  const { messageId, windowId, dialogueMode, stageEntryId, executionId } = head;
  const wasInvalid = chain.length === 1 && ledger.hasInvalidPatch(windowId, messageId);
  // 提取期间可能已有后继补写。先以最终正文及当前旧约复验，再由字段锚点裁决写权。
  const currentScene = ledger.getWindowState(windowId, dialogueMode).state;
  const checked = checkedExtraction({ ...input, scene: currentScene }, result);
  const patch = checked && Object.values(checked).some(value => value !== undefined) ? checked : null;
  // 先前任务可在本轮发布后改写本轮快照。空结果也复核本人已交出的物品，不借未通过的补丁写入。
  const empty = !result.patch && !result.rejected.length;
  const patches = patch ? [patch] : [];
  const grounded = !head.resetScene && (patch || empty) ? reconcileHeldItems(input, patches) : patches;
  if (empty && !grounded.length) return { status: "empty" };
  const placement = reconcileScenePlacement(input, grounded);
  const confirmed = placement.patches[0];
  if (!queue.relocate(head, expectedVersion, now)) return { status: "stale" };
  const fields = ledger.commitExtractedFields({
    windowId, dialogueMode, stageEntryId, expectedVersion, chain, patch: confirmed ?? null,
    movedActors: confirmed && placement.movements.get(confirmed), invalid: !confirmed, now,
    relationshipEvidence: confirmed?.relationshipAndTone?.relationshipDynamics !== undefined
      ? { verified: confirmed.relationshipAndTone.relationshipDynamics } : {},
    allowedBuiltinGroups: input.preset.enabledBuiltinGroups,
    goalEvidence: {
      assisted: true, checkProgress: true,
      lines: [
        ...sources.userLines.map(m => ({ source: "user" as const, sequence: m.sequence, text: m.content })),
        { source: "self", sequence: sources.reply.sequence, text: sources.reply.content },
      ],
    },
  }, head);
  if (fields.stale) return { status: "stale", fields };
  const version = fields.resultingVersion;
  const updated = ledger.getWindowState(windowId, dialogueMode);
  const applied = version !== expectedVersion;
  if (!applied) {
    if (!ledger.hasInvalidPatch(windowId, messageId)) return { status: "empty", fields };
    // 只有末轮标记首次变为无效才影响当前账本视图。通知刷新时保持原版本，不推进后续任务。
    if (updated.lastMessageId !== messageId || wasInvalid) return { status: "failed" };
  }
  const updatedKeys = applied ? updated.sectionMeta.updatedKeys : [];
  conversation.appendStreamEvent({
    executionId, windowId, type: "scene_state_updated", now,
    payload: { executionId, replyMessageId: messageId, windowId, version, updatedKeys },
  });
  return { status: applied ? "applied" : "failed", version, updatedKeys, fields };
}

/** 领取、原文与阶段均在最新视图上复查。补写、字段结算、流事件和 V60 版本等式共用一次提交。 */
export function settleSceneExtraction(db: Database.Database, job: SceneExtractionJob,
  result: SceneExtractionResult | "failed" | "stale", now: string) {
  const queue = new SceneExtractionStore(db, job.roleId);
  return db.transaction(() => {
    const current = queue.get(job.messageId);
    if (current?.status !== "running" || current.attempt !== job.attempt) return null;
    const source = typeof result === "string" ? null : material(db, queue, job);
    const rejected = source && typeof result !== "string" && result.rejectedFields
      ? rejectedExtractionKeys(source.input.scene, source.input.preset.enabledBuiltinGroups, new Set(result.rejectedFields))
      : undefined;
    if (rejected?.size) new SceneFieldStore(db, job.roleId).register(job,
      [...rejected].map(key => ({ key, operation: "verify" })), now);
    const settled: Settlement = typeof result === "string" ? { status: result } :
      source ? amend(queue, source, result, now) : { status: "stale" };
    const version = settled.status === "applied" ? settled.version : undefined;
    if (!queue.finish(job.messageId, settled.status, now, version, job.attempt, rejected)) {
      throw new Error("SCENE_EXTRACTION_CLAIM_LOST");
    }
    return { settled, more: queue.hasOpen(), last: !queue.hasOpen(job.windowId) };
  })();
}

/** 仅在内存维护可调度角色。每次只领一个任务，完成后排到队尾，慢角色不占用其他角色的名额。 */
export class DeferredSceneExtraction {
  private readonly ready = new Set<string>();
  private readonly running = new Map<string, Promise<void>>();
  private scheduled: NodeJS.Immediate | undefined;

  constructor(private readonly deps: DeferredDeps) {}

  private withQueue<T>(roleId: string, run: (queue: SceneExtractionStore, db: Database.Database) => T): T {
    return this.deps.roleAccess.withStore(roleId, ({ business: { db } }) =>
      run(new SceneExtractionStore(db, roleId), db));
  }

  isBusy(roleId: string): boolean {
    return this.ready.has(roleId) || this.running.has(roleId);
  }

  recoverRole(roleId: string): void {
    if (this.deps.signal.aborted || this.isBusy(roleId)) return;
    if (!this.deps.enabled(roleId)) {
      this.cancelRole(roleId);
      return;
    }
    const { open, settled } = this.withQueue(roleId, queue => {
      const expired = queue.recover(this.deps.now().toISOString());
      return { open: queue.hasOpen(), settled: expired.filter(id => !queue.hasOpen(id)) };
    });
    for (const id of settled) this.deps.onSettled?.(roleId, id);
    if (open) this.schedule(roleId);
  }

  cancelRole(roleId: string): void {
    const waiting = this.ready.delete(roleId);
    try {
      const windows = this.withQueue(roleId, queue => queue.discardOpen(this.deps.now().toISOString()));
      for (const windowId of windows) this.deps.onSettled?.(roleId, windowId);
    } finally {
      if (waiting && !this.running.has(roleId)) this.deps.onIdle?.(roleId, null);
    }
  }

  schedule(roleId: string): void {
    if (this.deps.signal.aborted || !this.deps.enabled(roleId)) return;
    this.ready.add(roleId);
    this.wake();
  }

  private wake(): void {
    if (this.scheduled || !this.ready.size || this.deps.signal.aborted) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      for (const roleId of this.ready) {
        if (this.running.size >= SCENE_EXTRACTION_CONCURRENCY) break;
        if (this.running.has(roleId)) continue;
        this.ready.delete(roleId);
        const work = Promise.resolve().then(() => this.run(roleId)).catch(() => {
          // 角色库关闭或不可用时保留持久任务供恢复，不能循环领取或影响正文。
        });
        this.running.set(roleId, work);
      }
    });
  }

  private async run(roleId: string): Promise<void> {
    let job: SceneExtractionJob | null = null;
    try {
      if (this.deps.signal.aborted) return;
      job = this.withQueue(roleId, queue => queue.claim(this.deps.now().toISOString(), true));
      if (job) await this.process(job);
    } finally {
      // 超时任务可以先结算；未响应取消的真实流仍占用并发和角色，直至计量收尾。
      await this.deps.transport(roleId)?.catch(() => undefined);
      this.running.delete(roleId);
      if (this.ready.delete(roleId)) this.ready.add(roleId);
      this.wake();
      if (!this.ready.has(roleId)) this.deps.onIdle?.(roleId, job?.executionId ?? null);
    }
  }

  private async process(job: SceneExtractionJob): Promise<void> {
    const { roleId, windowId } = job;
    let outcome;
    try {
      const input = this.withQueue(roleId, (queue, db) => db.transaction(() => material(db, queue, job, true)?.input)());
      const result = input ? await this.deps.extract(job, input) : null;
      if (this.deps.signal.aborted) return;
      outcome = this.finish(job, result && this.deps.bindingKey(roleId) === job.bindingKey ? result : "stale");
    } catch {
      // 事件、账本和结算任一步写入失败，先回滚整个补写事务，再单独终结领取。
      if (this.deps.signal.aborted) return;
      outcome = this.finish(job, "failed");
    }
    if (!outcome) return;
    const { settled, more, last } = outcome;
    if (more) this.schedule(roleId);
    else this.ready.delete(roleId);
    try {
      if ("version" in settled) {
        this.deps.onSceneUpdated?.(roleId, windowId, settled.version, settled.updatedKeys);
      }
    } finally {
      if (last) this.deps.onSettled?.(roleId, windowId);
    }
  }

  private finish(job: SceneExtractionJob, result: SceneExtractionResult | "failed" | "stale") {
    return this.withQueue(job.roleId, (_, db) => settleSceneExtraction(db, job, result, this.deps.now().toISOString()));
  }

  async close(): Promise<void> {
    if (this.scheduled) clearImmediate(this.scheduled);
    this.ready.clear();
    await Promise.allSettled(this.running.values());
  }
}
