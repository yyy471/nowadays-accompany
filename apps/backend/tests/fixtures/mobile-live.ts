import { randomUUID } from "node:crypto";
import type { LiveControl, LiveSignal, LiveTransport } from "../../src/domain/mobile-live.js";

// 只模拟上游模型回调。手机与电脑间仍经过真实 HTTPS 和挑战签名。
export class OfflineLive implements LiveTransport {
  created = 0;
  attached = 0;
  closes = 0;
  disposed = 0;
  instructions: string[] = [];
  usage: number | undefined = 22;
  denyCreation?: Error;
  brokenAnswer = false;
  failAttachments = 0;
  automatic = true;
  closeEvent = true;
  delay?: Promise<void>;
  routeDelay?: Promise<void>;
  events: ((signal: LiveSignal) => void)[] = [];

  async create(input: Parameters<LiveTransport["create"]>[0]) {
    if (this.routeDelay) await this.routeDelay;
    input.beforeDispatch?.();
    this.created++;
    this.instructions.push(input.instructions);
    if (this.delay) await this.delay;
    if (this.denyCreation) throw this.denyCreation;
    return { sessionId: "test_remote_" + randomUUID(), answer: this.brokenAnswer ? "" : "offline-answer" };
  }

  async attach(_: Parameters<LiveTransport["attach"]>[0], send: (event: LiveSignal) => void): Promise<LiveControl> {
    this.attached++;
    if (this.attached <= this.failAttachments) throw new Error("TEST_ATTACH_FAILED");
    this.events.push(send);
    if (this.automatic) {
      send({ type: "started" });
      send({ type: "usage", seconds: 15 });
      send({ type: "transcript", eventId: "u", speaker: "user", delta: "周末去海边吧。", startMs: 10, endMs: 1000 });
      send({ type: "transcript", eventId: "r", speaker: "role", delta: "好呀，我记住了。", startMs: 1100, endMs: 2000 });
    }
    return {
      requestClose: () => {
        this.closes++;
        if (this.closeEvent) send({ type: "closed", ...(this.usage !== undefined && { seconds: this.usage }) });
        return true;
      },
      dispose: () => { this.disposed++; },
    };
  }
}

export const offlineVoiceSettings = {
  version: 1, enabled: true, limitSeconds: 60, dailySeconds: 180, apiKey: "test-live-only",
};
