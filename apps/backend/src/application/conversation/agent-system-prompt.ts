import type { MemoryDelivery, ModelToolCall } from "../../domain/model.js";
import type { WorldbookMatch, WorldbookRuntimeSnapshot } from "../../domain/worldbook.js";
import type { DialogueRecall } from "./dialogue-recall-projection.js";
import type { ContextBlock } from "./roleplay/context/context-block.js";

export interface SessionReduction {
  layer?: "sessionStable" | "turnRequired" | "requiredFooter";
  blockId?: string;
  variant?: string;
  pressure?: "L1" | "L2" | "L3" | "Never";
  priority?: number;
  minimumContent?: string;
  full: string;
  compact: string;
}

export interface AgentSystemPrompt {
  /** 仅供本地诊断和召回分组，保留编排后的层内顺序。 */
  contextBlocks?: readonly ContextBlock[];
  mergedRules?: readonly { id: string; sourceKey: string }[];
  /** 兼容旧调用方；若同时提供 stablePrefix，则按 DL-202 分层拼装。 */
  required: string;
  /** DL-239 Layer 1：跨会话长期稳定前缀（固定指令、完整核心设定、工具规则与技能清单，BP1 与 tools 共享）。 */
  stablePrefix?: string;
  /** DL-239 Layer 2：会话稳定态（渠道 × 模式 × 预设，BP2）。 */
  sessionStable?: string;
  /** 只在预算紧张时替换完整的重复提醒、示例或格式说明，不裁角色设定。 */
  sessionReductions?: readonly SessionReduction[];
  /** DL-239 Layer 3：周期稳定态（仅窗口滚动摘要，BP3，空时省略）。 */
  cycleStable?: string;
  /** DL-239 Layer 4：本轮必选可变材料（当前状态、业务精度时间、场景最新账本、任务/自主/穿搭、尾锚提醒）。 */
  turnRequired?: string;
  optional: readonly (string | { text: string; recall: MemoryDelivery })[];
  worldbook?: readonly WorldbookMatch[];
  worldbookAccess?: {
    executionId: string;
    snapshot: WorldbookRuntimeSnapshot;
    deliveredKeys: ReadonlySet<string>;
    deliveredChars: number;
    isCurrent(): boolean;
  };
  dialogueRecall?: {
    executionId: string;
    project(call: ModelToolCall, result: Record<string, unknown>): DialogueRecall | undefined;
  };
  requiredFooter?: string;
  /** 仅在直聊启用反全知时，由预算后的世界书准入结果决定是否提醒。 */
  remindWhenWorldbookAbsent?: boolean;
  worldbookQuestion?: boolean;
  dialogueClock?: { today: string; timeZone: string | undefined };
  /** 是否在流式输出与 continuation 清理中剥离模型思考标签（DL-240 / B-11）。 */
  stripThinkingTags?: boolean;
  /** 场记失败后的补答仍须隔离意外重复的协议内容。 */
  stripContinuityTags?: boolean;
}
