import type { AgentSceneOutputContext, ClaimedMessage, RpOutputMode } from "../../../domain/conversation.js";
import type { ExecutionRecord, MessageChannel } from "../../../domain/conversation-records.js";
import type { ResolvedDialoguePreset } from "../../../domain/dialogue-preset.js";
import type { CapturedTagBlock } from "../../../domain/inline-capture-tags.js";
import type { SceneLedgerPatch, WindowSceneState } from "../../../domain/scene-ledger.js";
import type { TurnPresentation } from "../turn-engine.js";
import type { RoleSceneExtraction } from "../scene-extraction-service.js";
import type { OutfitBrief } from "./prompt-input.js";
import { canExtractScene, checkedExtraction, type SceneExtractionInput } from "./scene-extraction/index.js";
import { sceneSourceKey } from "./scene-source.js";

export { sceneSourceKey };

interface OutputPlan {
  readonly checkpoint?: AgentSceneOutputContext;
  readonly extractor?: RoleSceneExtraction;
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

  get mode(): Exclude<RpOutputMode, "prose_experiment"> { return this.plan.checkpoint?.mode ?? "inline"; }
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
    // 始终剥离场景频道与手机频道中可能残留的 [[nd:scene]] 协议标签，无写权限时仅剥离不落账，防止旧习惯模型漏出原始 JSON。
    if (channel === "phone" || channel === "scene") {
      hooks.inlineSceneTags = {
        onPatches: patches => {
          if (channel !== "scene" || !preset) return;
          for (const patch of patches) {
            if (staged && patch.stageProposal) this.proposal = patch.stageProposal;
            if (this.external || !preset.hasAnyWritableSceneOutput) continue;
            const base = patch.roleAttire?.baseOutfitId;
            if (base && !outfit?.items.some(item => item.outfitId === base)) {
              const { baseOutfitId: _invalidOutfit, ...roleAttire } = patch.roleAttire!;
              this.patches.push({ ...patch, roleAttire });
            } else this.patches.push(patch);
          }
        },
        onInvalidPatch: () => {
          if (channel === "scene" && !this.external && preset?.hasAnyWritableSceneOutput) this.invalid = true;
        },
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
      const parsed = checkedExtraction(materials, result);
      if (parsed && Object.values(parsed).some(value => value !== undefined)) this.patches.push(parsed);
      else this.invalid = true;
    } catch {
      // 辅助失败不能触发重新生成已发布的正文。取消归执行宿主处理。
      if (this.mode === "assisted") this.invalid = true;
    }
  }
}
