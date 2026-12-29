import { ConcernSignalStore } from "../../storage/memory/concern-signal-store.js";
import { concernTopics } from "../../domain/concern-signal.js";
import { AutonomyQuietPolicy } from "../../domain/autonomy-quiet-policy.js";

/** 原件提交与信号登记在同一事务。读取时再判断本轮原话、范围及静默时段。 */
export class ConcernCaptureService extends ConcernSignalStore {
  forTurn(now: string, windowId: string, userLine: string, reflection: boolean, zone?: string) {
    const next = this.next(now, windowId);
    if (!next || next.eligibleAt > now) return;
    const policy = new AutonomyQuietPolicy(zone);
    if (policy.quiet(now) || reflection && policy.concernQuiet(now)) return;
    if (concernTopics(userLine).some(t => t.topicKey === "*" || t.topicKey === next.topicKey)) return;
    return next;
  }
}
