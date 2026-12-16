import type { AgentSceneOutputContext, ClaimedMessage } from "../../../domain/conversation.js";
import type { ExecutionRecord, MessageChannel } from "../../../domain/conversation-records.js";
import type { ResolvedDialoguePreset } from "../../../domain/dialogue-preset.js";
import type { CapturedTagBlock } from "../../../domain/inline-capture-tags.js";
import { createEmptyWindowSceneState, type SceneLedgerPatch, type WindowSceneState } from "../../../domain/scene-ledger.js";
import type { TurnPresentation } from "../turn-engine.js";
import type { RoleSceneExtraction } from "../scene-extraction-service.js";
import type { OutfitBrief } from "./prompt-input.js";
import { canExtractScene, extractedPatch, type SceneExtractionInput } from "./scene-extraction/index.js";
import { sceneSourceKey } from "./scene-source.js";

export { sceneSourceKey };

interface OutputPlan {
  readonly checkpoint?: AgentSceneOutputContext;
  readonly extractor?: RoleSceneExtraction;
}

/** 待补期间只把宿主确定的事实当作现状。对话仍从正常历史通道送入，避免重复引用或把旧值当成最新值。 */
export function confirmedSceneView(state: WindowSceneState, protectPlace: boolean): WindowSceneState {
  const { clockMode, location, subLocation, backgroundCategory } = state.timeAndScene;
  const view = createEmptyWindowSceneState(clockMode === "story" ? "story" : "chat");
  if (protectPlace) Object.assign(view.timeAndScene, { location, subLocation, backgroundCategory });
  view.userLocked = state.userLocked;
  view.custom = state.custom;
  view.capturedBlocks = state.capturedBlocks;
  if (state.progression) view.progression = state.progression;
  if (state.roleAttire) view.roleAttire = state.roleAttire;
  return view;
}

export function planSceneOutput(input: {
  execution: ExecutionRecord;
  replyChannel: MessageChannel;
  adminSeat: boolean;
  preset: ResolvedDialoguePreset | null;
  scene: { version: number; stageEntryId: string } | null;
  definitionRevision: number;
  pendingMessages: readonly ClaimedMessage[];
  nowIso: string;
  resume: boolean;
  saved: AgentSceneOutputContext | undefined;
  resolve: () => RoleSceneExtraction | null;
}): OutputPlan {
  const { execution, preset, scene, pendingMessages, saved } = input;
  // 原内联执行与旧检查点均不带此字段。不能因为重启后启用了辅助模型就转发原对话。
  if ((input.resume && !saved) || !preset || !scene || input.adminSeat || input.replyChannel !== "scene" ||
      execution.triggerType !== "user_message" || !canExtractScene(preset)) return {};
  let extractor: RoleSceneExtraction | null;
  try {
    extractor = input.resolve();
  } catch {
    extractor = null;
  }
  if (saved) {
    if (!extractor || saved.bindingKey !== extractor.bindingKey || saved.mode !== extractor.mode) return { checkpoint: saved };
    return { checkpoint: saved, extractor };
  }
  if (!extractor) return {};
  return {
    checkpoint: {
      mode: extractor.mode, bindingKey: extractor.bindingKey,
      sourceKey: sceneSourceKey(execution, pendingMessages),
      version: scene.version, stageEntryId: scene.stageEntryId,
      definitionRevision: input.definitionRevision, presetVersion: preset.version, nowIso: input.nowIso,
    },
    extractor,
  };
}

/** 每次执行独享一份未提交草稿。演出与工具仍走原链路；提名只能交独立复核。 */
export class SceneOutputDraft {
  readonly patches: SceneLedgerPatch[] = [];
  readonly captures: CapturedTagBlock[] = [];
  proposal: NonNullable<SceneLedgerPatch["stageProposal"]> | null = null;
  invalid = false;
  stale = false;
  deferReady = false;

  constructor(readonly plan: OutputPlan) {}

  get mode() { return this.plan.checkpoint?.mode ?? "inline"; }
  get external() { return this.mode === "assisted" || this.mode === "deferred"; }

  reset(): void {
    this.patches.length = 0;
    this.captures.length = 0;
    this.proposal = null;
    this.invalid = false;
    this.deferReady = false;
  }

  handlers(channel: MessageChannel, preset: ResolvedDialoguePreset | null, staged: boolean,
    outfit: OutfitBrief | null): Pick<TurnPresentation, "inlineSceneTags" | "inlineCaptureTags"> {
    const hooks: Pick<TurnPresentation, "inlineSceneTags" | "inlineCaptureTags"> = {};
    if (channel === "phone" || (preset && (preset.hasAnyWritableSceneOutput || staged))) {
      hooks.inlineSceneTags = {
        onPatches: patches => {
          if (channel !== "scene" || !preset) return;
          for (const patch of patches) {
            if (patch.stageProposal) this.proposal = patch.stageProposal;
            if (this.external || !preset.hasAnyWritableSceneOutput) continue;
            const base = patch.roleAttire?.baseOutfitId;
            if (base && !outfit?.items.some(item => item.outfitId === base)) {
              const { baseOutfitId: _invalidOutfit, ...roleAttire } = patch.roleAttire!;
              this.patches.push({ ...patch, roleAttire });
            } else this.patches.push(patch);
          }
        },
        onInvalidPatch: () => { if (channel === "scene" && !this.external) this.invalid = true; },
      };
    }
    if (preset?.captureSpecs.length) {
      hooks.inlineCaptureTags = {
        specs: preset.captureSpecs,
        onCaptures: captures => { if (channel === "scene") this.captures.push(...captures); },
      };
    }
    return hooks;
  }

  /** 在主模型收尾之后、进入提交事务之前等待。无变化、失败及影子对照分别处理。 */
  async extract(input: SceneExtractionInput & {
    executionId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const { extractor } = this.plan;
    const { executionId, signal, ...materials } = input;
    if (!extractor || signal.aborted) {
      if (this.external) this.invalid = true;
      return;
    }
    if (this.mode === "deferred") {
      // 只标记当前稿件可入队。正文和消息编号以随后同一笔提交事务为准。
      this.deferReady = true;
      return;
    }
    try {
      const result = await extractor.extract(executionId, materials, signal);
      if (this.mode !== "assisted" || signal.aborted) return;
      // 局部拒绝只计入模型诊断。无变化是有效结果，全部拒绝或宿主复查失败才标记本轮无效。
      if (!result.patch) {
        if (result.rejected.length) this.invalid = true;
        return;
      }
      const parsed = extractedPatch.safeParse(result.patch);
      if (parsed.success && Object.values(parsed.data).some(value => value !== undefined)) this.patches.push(parsed.data);
      else this.invalid = true;
    } catch {
      // 辅助失败不能触发重新生成已发布的正文。取消归执行宿主处理。
      if (this.mode === "assisted") this.invalid = true;
    }
  }
}
