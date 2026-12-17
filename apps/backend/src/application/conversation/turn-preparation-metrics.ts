import { channel } from "node:diagnostics_channel";

/** 全部为相对准备起点的单调毫秒值。诊断订阅只接收数字，不携带请求或角色资料。 */
export interface TurnPreparationMetrics {
  stageReadyAt: number;
  recallReadyAt: number;
  toolsReadyAt: number;
  attachmentsReadyAt: number;
  readyAt: number;
}

export class PreparationClock {
  private readonly start: number;
  constructor(private readonly now: () => number) {
    this.start = now();
  }

  elapsed() { return this.now() - this.start; }

  finish(times: Omit<TurnPreparationMetrics, "readyAt">): Readonly<TurnPreparationMetrics> {
    const result = Object.freeze({ ...times, readyAt: this.elapsed() });
    channel("nowadays.turn.preparation").publish(result);
    return result;
  }
}
