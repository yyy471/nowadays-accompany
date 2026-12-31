import { ConcernSignalStore } from "../../storage/memory/concern-signal-store.js";
import { concernTopics, isConcernQuestion, isConcernTopic, type ConcernSignal } from "../../domain/concern-signal.js";
import { classifyDialogueFact } from "../../domain/dialogue-fact-classifier.js";
import type { ClaimedMessage } from "../../domain/conversation.js";
import { AutonomyQuietPolicy } from "../../domain/autonomy-quiet-policy.js";
import { scanPlayerInput } from "../../domain/player-input.js";
import { localDateFromIso } from "../../storage/memory/evidence.js";
import { isOpenEndedDirectGreeting } from "../../domain/direct-greeting.js";

/** 这里只判断能否额外递上一件旧事。玩家主动说到的内容仍按原话、历史和记忆处理。 */
export function concernOpening(pending: readonly ClaimedMessage[], reunion: boolean) {
  if (!pending.length) return;
  let opening: "greeting" | "reunion" = "greeting";
  for (const message of pending) {
    if (message.sourcePlatform !== "nowadays" || message.attachments?.length || message.references?.length) return;
    const parts = scanPlayerInput(message.content);
    if (reunion && message.channel === "scene" && parts.some(p => p.kind === "action")) {
      // 动作不能盖过同一句的新近况、请求或拒谈。保留玩家台词原有的主体和条件。
      if (concernTopics(message.content).length) return;
      for (const part of parts) {
        if (part.kind === "action") continue;
        if (part.kind !== "speech") return;
        const { statement } = classifyDialogueFact({ quote: part.text, channel: message.channel, speaker: "user", form: "input" }, false);
        if (statement !== "statement" && statement !== "question" || /帮我|替我|麻烦|请你|不想|别再|先别/u.test(part.text)) return;
      }
      opening = "reunion";
      continue;
    }
    if (parts.length !== 1 || parts[0]!.kind !== "speech") return;
    const text = parts[0]!.text;
    // 告别、确认对方在不在和询问对方近况都已有接话对象。
    if (!isOpenEndedDirectGreeting(text) || /晚安|[?？]|吗|嘛呢|忙不忙|在不在|在干嘛|怎么样/u.test(text)) return;
  }
  return opening;
}

/** 原件提交与信号登记在同一事务。读取时再判断本轮原话、范围及静默时段。 */
export class ConcernCaptureService extends ConcernSignalStore {
  private offered?: ConcernSignal;
  private retained = false;

  forTurn(now: string, windowId: string, reflection: boolean, zone: string | undefined,
      answered: (signals: readonly ConcernSignal[]) => ReadonlySet<string> | undefined, wakeSignalId?: string,
      opening?: "greeting" | "reunion") {
    const policy = new AutonomyQuietPolicy(zone);
    if (policy.quiet(now) || reflection && policy.concernQuiet(now)) return;
    // 专门为某条线索安排的独处不能在到点后偷换成另一件事。
    const due = this.upcoming(now, windowId).filter(s => s.eligibleAt <= now && (opening !== "reunion" || s.kind === "health") &&
      isConcernTopic(s.topicKey) && (!wakeSignalId || s.signalId === wakeSignalId));
    if (!due.length) return;
    const done = answered(due);
    return due.find(s => !done?.has(s.signalId));
  }

  /** 调度时刻可能是按时段估算的，不能告诉角色那就是玩家约定的时间。 */
  background(signal: ConcernSignal, now: string, zone?: string, reunion = false) {
    const current = this.valid(signal.signalId, signal.revision, now);
    if (current?.status !== "provisional") return;
    this.offered = current;
    return {
      concernBackground: {
        messageId: current.sourceMessageId,
        // 当面重逢沿用原有的条件式语气。普通问候和独处只带事实，不委派联系任务。
        note: reunion
          ? "用户先前提过" + current.topicKey + "。只在自然合适时顺带关心一次，留意最新原话，不假定进展，勿重复追问。"
          : localDateFromIso(current.observedAt, zone) + " 对方提过" + current.topicKey + "，后来的情况未确认。",
      },
    };
  }

  accepted(blocks: readonly string[]) {
    if (blocks.includes("concern.recent")) this.retained = true;
  }

  /** 即使没有递出背景，角色也可能自行开了口。只用已发布的本人问句消耗这次机会。 */
  asked(windowId: string, text: string, now: string) {
    for (const signal of this.liveConcerns(now, windowId)) {
      if (signal.status !== "delivered" && signal.eligibleAt <= now && isConcernQuestion(signal.topicKey, text))
        this.mark(signal.signalId, "delivered");
    }
  }

  /** 只结算确实进入模型、且本轮最终完成的那一条。考虑过不等于问过或送达。 */
  completed() {
    if (this.retained && this.offered) this.mark(this.offered.signalId, "evaluated");
  }
}
