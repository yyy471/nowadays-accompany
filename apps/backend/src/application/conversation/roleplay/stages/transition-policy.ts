import { renderDialoguePresetText } from "../../../../domain/dialogue-preset.js";
import type { StageTransitionRule } from "../../../../domain/stage-card.js";
import { minimumStageEvents } from "../../../../domain/stage-evidence-contract.js";
import type { ChannelKind } from "../runtime-types.js";

export interface StageTransitionPolicy {
  canReview(channel: ChannelKind, locked: boolean): boolean;
  accepts(target: string): boolean;
  project(input: TransitionPrompt): StagePerformance | null;
}

/** 承接当前设定和提名下一次变更相互独立。手机、锁定与终局仍可承接，不能取得提名材料。 */
export interface StagePerformance {
  readonly currentTitle: string;
  readonly entering: boolean;
  readonly locked: boolean;
  readonly review: { readonly instructions: string; readonly rules: string } | null;
}

interface TransitionPrompt {
  channel: ChannelKind;
  locked: boolean;
  entering: boolean;
  writableSceneOutput: boolean;
  displayName: string;
  userName: string | undefined;
  localDate: string;
  localTime: string;
  weekday: string;
}

export class NoStageTransitionPolicy implements StageTransitionPolicy {
  canReview() { return false; }
  accepts() { return false; }
  project() { return null; }
}

// 仅投影作者明示的约束，不给自然语言旧卡追加默认次数或指定主体。
function authoredLimits(rule: StageTransitionRule) {
  const fields: string[] = [];
  if (rule.actorScope) fields.push({ role: "角色本人", user: "用户本人", mutual: "双方各自参与" }[rule.actorScope]);
  if (rule.evidenceMode === "progressive") fields.push("渐进变化");
  if (rule.minimumDistinctEvents !== undefined || rule.evidenceMode === "progressive") {
    fields.push("至少 " + minimumStageEvents(rule) + " 件独立事件");
  }
  return fields.length ? " | 证据要求=" + fields.join("，") : "";
}

/** 提名只提供线索。是否换卡必须由独立复核确认，且落库前再核对阶段、版本、锁和证据。 */
export class VerifiedStageTransitionPolicy implements StageTransitionPolicy {
  constructor(
    private readonly stageId: string,
    private readonly title: string,
    private readonly transitions: readonly StageTransitionRule[],
  ) {}

  canReview(channel: ChannelKind, locked: boolean) {
    return channel === "scene" && !locked && this.transitions.length > 0;
  }

  accepts(target: string) {
    return this.transitions.some(rule => rule.toStageId === target);
  }

  project(input: TransitionPrompt): StagePerformance | null {
    const { channel, entering, locked, writableSceneOutput } = input;
    // 群聊仅在席位换卡首棒复用当前权限提醒。提名和出边只归直聊现场。
    if (channel !== "scene" && channel !== "phone" && !(channel === "group" && entering)) return null;
    return {
      entering, locked, currentTitle: this.title,
      review: this.canReview(channel, locked) ? {
        instructions: this.instructions(writableSceneOutput),
        rules: this.reference(input),
      } : null,
    };
  }

  private instructions(writableSceneOutput: boolean) {
    const proposal = '"stageProposal":{"to":"目标stageId","evidence":"本轮已发生的明确事实"}';
    const format = writableSceneOutput
      ? `在 [[nd:scene]] 补丁内附加 ${proposal}。否则省略此字段。`
      : `在回复末行单独附上 [[nd:scene]]{${proposal}}[[/nd:scene]]，勿附其他字段。否则省略整个标签。`;
    return `仅在本轮新事实满足某条可达条件且未命中其排除项时，才${format}正文不提阶段与编号。`;
  }

  private reference({ displayName, userName, localDate, localTime, weekday }: TransitionPrompt) {
    // 逐条引用，规则内的换行和引号不能把排除项拆成另一项指令。
    const render = (value: string) => JSON.stringify(renderDialoguePresetText(value, displayName, {
      localDate, localTime, weekday, userName: userName?.trim() || "用户",
    }));
    // 不持有下一阶段标题、正文或示例，避免把目标人格提前交给演员。
    return [
      `【${this.stageId}（${JSON.stringify(this.title)}）可达条件，仅供核对提名】`,
      ...this.transitions.map(rule =>
        `- 目标 ${rule.toStageId} | 触发条件=${render(rule.trigger)}${rule.exclude ? ` | 排除=${render(rule.exclude)}` : ""}${authoredLimits(rule)}`),
      "按实际发生的事逐条核对。命中排除项的情形不计。假设、转述、演练和时间流逝都不能代替履行。",
    ].join("\n");
  }
}
