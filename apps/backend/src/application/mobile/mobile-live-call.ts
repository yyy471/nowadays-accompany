import { isCallTerminal, LiveRejected, type CallRecord, type CallSegment, type LiveControl, type LiveSignal,
  type LiveTransport } from "../../domain/mobile-live.js";
import { OUTBOUND_CONNECT_TIMEOUT_MS } from "../../model/outbound-network.js";
import { MobileTranscript } from "./mobile-transcript.js";

export type MediaState = "connecting" | "connected" | "disconnected";
const closeTimeoutMs = 15_000;

interface Dependencies {
  now: () => number;
  transport: LiveTransport;
  authorized: () => boolean;
  saveRemote: (sessionId: string) => void;
  save: (record: CallRecord) => void;
  finish: (record: CallRecord, lines: CallSegment[]) => void;
}

// 会话计费只相信电脑侧带的累计用量。建会只调用一次，重连只附着已知的原会话。
export class MobileLiveCall {
  private readonly transcript: MobileTranscript;
  private readonly abort = new AbortController();
  private control?: LiveControl | undefined;
  private sessionId = "";
  private dispatched = false;
  private answer = "";
  private lastSeen: number;
  private disconnectedAt: number | undefined;
  private deadline = Infinity;
  private attaching = false;
  private attempts = 0;
  private closeAttempts = 0;
  private attachAt = 0;
  private attempt = 0;
  private media: MediaState = "connecting";
  private terminal = false;
  private timer: ReturnType<typeof setInterval>;
  private key: string;
  private resolve!: () => void;
  readonly done = new Promise<void>(resolve => { this.resolve = resolve; });

  constructor(readonly record: CallRecord, readonly roleId: string, key: string, captions: boolean,
    private readonly deps: Dependencies) {
    this.key = key;
    this.lastSeen = this.deps.now();
    this.transcript = new MobileTranscript(captions, record.memory === "pending");
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  extra() {
    const captions = this.transcript.recent();
    return {
      ...(this.record.status === "ready" && this.answer && { answer: this.answer }),
      ...(captions.length && !isCallTerminal(this.record.status) && { captions }),
    };
  }

  async create(offer: string, instructions: string, current: () => boolean) {
    try {
      const created = await this.deps.transport.create({
        offer, instructions, apiKey: this.key, signal: this.abort.signal,
        beforeDispatch: () => {
          try {
            if (!this.terminal && this.record.status === "dialing" && this.deps.authorized() &&
                this.deps.now() - this.lastSeen < 12_000 && current()) {
              this.dispatched = true;
              this.deadline = this.deps.now() + OUTBOUND_CONNECT_TIMEOUT_MS;
              return;
            }
          } catch { /* 角色维护、撤销或当前上下文不可核对时拒绝外发。 */ }
          throw new LiveRejected("MOBILE_CALL_CANCELLED");
        },
      });
      if (this.terminal) return;
      this.sessionId = created.sessionId;
      // 已挂断时只接管原会话。取得编号后才开始计算附着和关闭的等待时间。
      if (this.record.status === "closing") this.deadline = this.deps.now() + closeTimeoutMs;
      else {
        this.deadline = Infinity;
        this.answer = created.answer;
      }
      try { this.deps.saveRemote(this.sessionId); }
      catch { this.end("MOBILE_CALL_UNAVAILABLE"); }
      if (this.record.status !== "closing" && (!this.answer || !this.deps.authorized())) this.end("MOBILE_CALL_UNAVAILABLE");
      void this.attach();
    } catch (error) {
      if (this.terminal) return;
      if (error instanceof LiveRejected) this.finish("failed", 0, error.code);
      else this.unknown();
    }
  }

  // 重启后没有媒体与完整转写，只能复用原上游编号请求结束。
  recover(sessionId: string) {
    this.dispatched = true;
    this.sessionId = sessionId;
    this.transcript.invalidate();
    this.end("MOBILE_CALL_INTERRUPTED");
    void this.attach();
  }

  private persist() {
    try { this.deps.save(this.record); }
    catch {
      if (this.record.status !== "closing") this.end("MOBILE_CALL_UNAVAILABLE");
    }
  }

  private async attach() {
    if (this.terminal || this.attaching || !this.sessionId || this.control) return;
    this.attaching = true;
    const index = ++this.attempt;
    if (this.record.status === "closing") this.closeAttempts++;
    else this.attempts++;
    try {
      const control = await this.deps.transport.attach({
        apiKey: this.key, sessionId: this.sessionId, signal: this.abort.signal,
      }, event => {
        if (!this.terminal && index === this.attempt) this.receive(event);
      });
      if (this.terminal || index !== this.attempt) { control.dispose(); return; }
      this.control = control;
      if (this.record.status === "closing") this.closeControl();
      else if (!this.deps.authorized()) this.revoke();
      else {
        this.attempts = 0;
        this.update();
      }
    } catch {
      if (!this.terminal && index === this.attempt) this.lost();
    } finally { this.attaching = false; }
  }

  private lost() {
    this.attempt++;
    this.transcript.invalidate();
    const previous = this.control;
    this.control = undefined;
    previous?.dispose();
    this.attachAt = this.deps.now() + 800;
    this.disconnectedAt ??= this.deps.now();
    if (this.attempts >= 3) this.end("MOBILE_CALL_INTERRUPTED");
    else this.update();
  }

  private receive(event: LiveSignal) {
    switch (event.type) {
      case "usage":
        if (Number.isFinite(event.seconds) && event.seconds > this.record.usageSeconds) {
          this.record.usageSeconds = Math.ceil(event.seconds);
          this.persist();
          if (event.seconds >= this.record.limitSeconds) this.end("MOBILE_CALL_LIMIT");
        }
        break;
      case "closed":
        if (!Number.isSafeInteger(event.seconds) || event.seconds! < this.record.usageSeconds) this.unknown();
        else this.finish("ended", event.seconds!);
        break;
      case "transcript": this.transcript.receive(event); break;
      case "incomplete": this.transcript.invalidate(); break;
      case "disconnected": this.lost(); break;
      case "error": this.transcript.invalidate(); this.end("MOBILE_CALL_INTERRUPTED"); break;
      case "started": break;
    }
  }

  heartbeat(media: MediaState) {
    if (this.terminal || this.record.status === "closing") return;
    this.lastSeen = this.deps.now();
    this.media = media;
    this.update();
  }

  private update() {
    if (this.terminal || this.record.status === "closing") return;
    const previous = this.record.status;
    if (this.control && this.media === "connected" && (previous === "ready" || this.record.connectedAt !== undefined)) {
      this.record.connectedAt ??= this.deps.now();
      this.answer = "";
      this.disconnectedAt = undefined;
      this.record.status = "connected";
    } else if (!this.control || this.media === "disconnected" || this.record.connectedAt !== undefined) {
      if (this.sessionId) {
        this.disconnectedAt ??= this.deps.now();
        this.record.status = "reconnecting";
      }
    } else {
      this.record.status = "ready";
      this.disconnectedAt = undefined;
    }
    if (previous !== this.record.status) this.persist();
  }

  tick() {
    if (this.terminal) return;
    const record = this.record;
    const now = this.deps.now();
    if (now >= this.deadline) { this.unknown(); return; }
    if (record.status !== "closing") {
      if (!this.deps.authorized()) this.revoke();
      else if (now - this.lastSeen >= 12_000 ||
          (this.disconnectedAt !== undefined && now - this.disconnectedAt >= 10_000) ||
          (record.connectedAt === undefined && now - record.registered >= 45_000)) this.end("MOBILE_CALL_INTERRUPTED");
      else if (now - record.registered >= record.limitSeconds * 1000) this.end("MOBILE_CALL_LIMIT");
    }
    // 普通重连耗尽后，为关停原计费会话保留两次独立的附着机会。
    const canAttach = record.status === "closing" ? this.closeAttempts < 2 : this.attempts < 3;
    if (this.sessionId && !this.control && now >= this.attachAt && canAttach) void this.attach();
  }

  private closeControl() {
    if (!this.control) return;
    try { if (this.control.requestClose()) return; } catch { /* 尝试重新附着原会话。 */ }
    if (!this.terminal) this.lost();
  }

  revoke() {
    this.transcript.discard();
    this.end("MOBILE_CALL_INTERRUPTED");
  }

  end(code?: string) {
    if (this.terminal || this.record.status === "closing" && Number.isFinite(this.deadline)) return;
    // 代理解析仍在等待时，关停不需要等侧带。完成态会阻止延迟的 HTTP 发出。
    if (!this.dispatched && !this.sessionId) return this.finish("failed", 0, code ?? "MOBILE_CALL_CANCELLED");
    this.record.status = "closing";
    this.answer = "";
    if (code) this.record.code = code;
    // 请求已发出但编号未返回时沿用建会截止时间，避免提前中止后失去关停机会。
    if (this.sessionId) this.deadline = this.deps.now() + closeTimeoutMs;
    else this.transcript.discard();
    this.persist();
    this.closeControl();
  }

  unknown() {
    if (!this.dispatched && !this.sessionId) return this.finish("failed", 0, "MOBILE_CALL_CANCELLED");
    this.finish("unconfirmed", this.record.usageSeconds, "MOBILE_CALL_UNCONFIRMED");
  }

  private finish(status: "ended" | "failed" | "unconfirmed", seconds: number, code?: string) {
    if (this.terminal) return;
    this.terminal = true;
    clearInterval(this.timer);
    this.record.status = status;
    this.record.finishedAt = this.deps.now();
    this.record.usageSeconds = seconds;
    this.record.usageFinal = status !== "unconfirmed";
    if (code) this.record.code = code;
    this.key = "";
    this.answer = "";
    this.abort.abort();
    this.control?.dispose();
    const lines = this.transcript.finish();
    if (this.record.memory === "pending") {
      this.record.memory = status === "ended" && lines.length && this.deps.authorized() ? "available" : "incomplete";
    }
    try { this.deps.finish(this.record, this.record.memory === "available" ? lines : []); }
    finally { this.resolve(); }
  }
}
