import { renderDialoguePresetText } from "../../../../domain/dialogue-preset.js";
import type { StageTransitionRule } from "../../../../domain/stage-card.js";
import type { ChannelKind } from "../runtime-types.js";

export interface StageTransitionPolicy {
  canReview(channel: ChannelKind, locked: boolean): boolean;
  accepts(target: string): boolean;
  instructions(writableSceneOutput: boolean): string;
  reference(input: TransitionPrompt): string;
}

interface TransitionPrompt {
  displayName: string;
  userName: string | undefined;
  localDate: string;
  localTime: string;
  weekday: string;
}

export class NoStageTransitionPolicy implements StageTransitionPolicy {
  canReview() { return false; }
  accepts() { return false; }
  instructions() { return ""; }
  reference() { return ""; }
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

  instructions(writableSceneOutput: boolean) {
    return writableSceneOutput
      ? '仅当本轮已明确满足可达阶段转换条件时，可在 [[nd:scene]] 补丁内附加 "stageProposal":{"to":"目标stageId","evidence":"触发事实摘要"}。未触发则省略，勿在正文提及阶段名称。'
      : '【阶段转换提名】仅当本轮已发生明确满足可达阶段转换条件的事实时，在回复最末行附单行标签 [[nd:scene]]{"stageProposal":{"to":"目标stageId","evidence":"本轮已发生的明确事实"}}[[/nd:scene]]。未触发请完全省略该标签，勿输出其它字段，也不要在正文提及阶段名称或编号。';
  }

  reference({ displayName, userName, ...clock }: TransitionPrompt) {
    const render = (value: string) => renderDialoguePresetText(value, displayName, {
      ...clock, userName: userName?.trim() || "用户",
    });
    // 不持有下一阶段标题、正文或示例，避免把目标人格提前交给演员。
    return [
      "【当前阶段与可达转换（仅作判定参考，正文不得提及阶段名或编号）】",
      `当前阶段：${this.stageId}（${this.title}）`,
      "可达转换：",
      ...this.transitions.map(rule =>
        `- 目标 ${rule.toStageId}：触发条件=${render(rule.trigger)}${rule.exclude ? `；排除=${render(rule.exclude)}` : ""}`),
      "依当前设定回应，条件仅用于核对已发生的事实。假设、引述和演练不能单独证明事情发生。承接本轮已经完成的动作，不重复执行或追加门槛。变化待确认时，先写此刻的反应，不抢先行使新权限，也不预断之后的决定。",
    ].join("\n");
  }
}
