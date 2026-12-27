import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import type { CredentialResolver } from "../resources/credential-resolver.js";
import type { MobileLiveStore } from "../../storage/core/mobile-live-store.js";

const credential = "mobile:gpt-live:v1";
export const liveConfig = z.strictObject({
  version: z.number().int().positive(), enabled: z.boolean(),
  limitSeconds: z.number().int().min(30).max(3600), dailySeconds: z.number().int().min(30).max(86400),
  apiKey: z.string().trim().regex(/^[!-~]{1,512}$/).optional(), clearKey: z.literal(true).optional(),
}).refine(v => v.limitSeconds <= v.dailySeconds && !(v.clearKey && (v.apiKey || v.enabled)));

export const liveUnavailable = () => new AppError(409, "MOBILE_CALL_UNAVAILABLE", "请在电脑上启用 GPT Live 并配置可用密钥");
export const liveBusy = () => new AppError(409, "MOBILE_CALL_BUSY", "已有通话，结束后才能继续");
export const liveUnconfirmed = () => new AppError(409, "MOBILE_CALL_UNCONFIRMED", "上一通的费用尚未确认，请在电脑上核对");
export const liveDenied = () => new AppError(403, "MOBILE_ACCESS_DENIED", "没有本次通话权限");

export class MobileLiveSettings {
  constructor(readonly store: MobileLiveStore, private readonly credentials: CredentialResolver,
    readonly now: () => number = Date.now) {}

  key() {
    try {
      const key = this.credentials.resolve(credential);
      if (key) return key;
    } catch { /* 不回显密钥与路径。 */ }
    throw liveUnavailable();
  }

  status() {
    const options = this.store.options();
    const current = this.store.current();
    const state = this.credentials.summary(credential).status;
    return {
      ...options, credential: state === "reference" ? "missing" : state,
      remainingSeconds: this.store.remaining(this.now(), options), noteCount: this.store.noteCount,
      ...(current && { current: { callId: current.callId, status: current.status, registered: current.registered,
        usageSeconds: current.usageSeconds, limitSeconds: current.limitSeconds } }),
    };
  }

  configure(input: z.infer<typeof liveConfig>) {
    const data = liveConfig.parse(input);
    this.store.transaction(() => {
      const current = this.store.current();
      if (current) throw current.status === "unconfirmed" ? liveUnconfirmed() : liveBusy();
      if (data.version !== this.store.options().version) {
        throw new AppError(409, "MOBILE_LIVE_SETTINGS_CHANGED", "语音设置已变化，请刷新核对后再保存");
      }
      if (data.clearKey) this.credentials.clearSecret(credential);
      if (data.apiKey) this.credentials.setSecret(credential, data.apiKey, new Date(this.now()).toISOString());
      if (data.enabled) this.key();
      this.store.configure({ version: data.version + 1, enabled: data.enabled, limitSeconds: data.limitSeconds,
        dailySeconds: data.dailySeconds });
    });
  }

  review(callId: string) {
    this.store.transaction(() => {
      const record = this.store.current();
      if (record?.callId !== callId || record.status !== "unconfirmed") throw liveUnavailable();
      record.reviewedAt = this.now();
      this.store.update(record);
    });
  }
}
