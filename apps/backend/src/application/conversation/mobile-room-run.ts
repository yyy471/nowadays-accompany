import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import type { MobileRoomScope, RoomTurn } from "../../domain/room-turn.js";

export interface RoomPrice {
  currency: "CNY" | "USD"; micros: number; maxInputTokens: number; maxOutputTokens: number; identity: string;
}

export function roomPrice(prices: (RoomPrice | undefined)[]) {
  const first = prices[0];
  if (!first || prices.some(p => !p || p.currency !== first.currency)) return;
  const cost = Math.max(...prices.map(p => p!.micros));
  if (!Number.isSafeInteger(cost * 5) || cost < 0) return;
  return { cost, currency: first.currency, identity: JSON.stringify(prices),
    modelLimits: prices.map(p => ({ maxInputTokens:p!.maxInputTokens, maxOutputTokens:p!.maxOutputTokens })) };
}

export function turnToken(scope: MobileRoomScope, turn: RoomTurn) {
  return createHash("sha256").update(JSON.stringify([scope.deviceId,scope.chatId,scope.scopeVersion,
    scope.audienceVersion,turn.turnId,turn.revision])).digest("base64url");
}

export type RunState = "quoted" | "authorized" | "running" | "waitingForUser" | "completed" |
  "paused" | "cancelled" | "expired" | "budgetExhausted" | "unconfirmed";

export const runChanged = () => new AppError(409,"MOBILE_RUN_CHANGED","许可已失效，请重新确认");

// 许可仅存在于本次前台连接。计量沿用模型调用账本，重启绝不恢复剩余额度。
export class MobileRoomRun {
  readonly quoteId = randomUUID();
  readonly runId = randomUUID();
  readonly expiresAt = Date.now() + 120_000;
  private phase: RunState = "quoted";
  private expiryTimer?: NodeJS.Timeout;
  get state(): RunState { return this.phase; }
  set state(value: RunState) {
    this.phase = value;
    if (!this.active) clearTimeout(this.expiryTimer);
  }
  submissionId?: string;
  calls = 0;
  reservedMicros = 0;
  private contact = Date.now();
  constructor(readonly scope: MobileRoomScope, readonly roomVersion: number,
    readonly expected: { messageId:string; revision:number } | null, readonly maxCalls: number,
    readonly price: NonNullable<ReturnType<typeof roomPrice>>) {}

  checkpoint(turn?: RoomTurn) {
    return { runId: this.runId, state: this.state, ...(turn && { turnId: turn.turnId, revision: turn.revision }) };
  }
  get active() { return this.state === "authorized" || this.state === "running"; }
  matches(scope: MobileRoomScope) {
    return (["hostId","deviceId","chatId","roomId","audienceVersion","scopeVersion","fromSequence"] as const)
      .every(k => scope[k] === this.scope[k]);
  }
  get expired() { return Date.now() >= this.expiresAt || this.active && Date.now() - this.contact >= 12000; }
  check(price: ReturnType<typeof roomPrice>) {
    if (!this.active) throw runChanged();
    if (this.expired) { this.state = "expired"; throw runChanged(); }
    if (!price || price.identity !== this.price.identity || this.calls >= Math.min(5,this.maxCalls) ||
        this.reservedMicros + price.cost > this.maxCalls * this.price.cost) this.state = "budgetExhausted";
    if (!this.active) throw runChanged();
  }
  reserve(price: ReturnType<typeof roomPrice>) {
    this.check(price);
    this.calls++;
    this.reservedMicros += this.price.cost;
    this.state = "running";
  }
  watch(onExpiry: () => void) {
    const check = () => {
      if (!this.active) return;
      if (this.expired) {
        try { onExpiry(); } finally { this.state = "expired"; }
        return;
      }
      this.expiryTimer = setTimeout(check, Math.max(1,Math.min(this.contact+12000,this.expiresAt)-Date.now())).unref();
    };
    check();
  }
  touch() {
    if (this.expired) { this.state = "expired"; return; }
    this.contact = Date.now();
  }
  publicState() {
    return { runId:this.runId,quoteId:this.quoteId,state:this.state,scopeVersion:this.scope.scopeVersion,
      roomVersion:this.roomVersion,expected:this.expected,audienceToken:this.scope.audienceVersion,
      maxTurns:this.maxCalls,maxCalls:this.maxCalls,maxCostMicros:this.price.cost*this.maxCalls,
      currency:this.price.currency,expiresAt:this.expiresAt,calls:this.calls,reservedMicros:this.reservedMicros,
      remainingCalls:this.active ? this.maxCalls-this.calls : 0,modelLimits:this.price.modelLimits };
  }
}
