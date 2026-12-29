import { requireCognitionAdmin, policy, scopeChanged } from "../../domain/mobile-cognition.js";
import { AppError } from "../../domain/errors.js";
import type { MobileLinkState } from "../../domain/mobile-link.js";
import type { SecretCipher } from "../../security/secret-cipher.js";
import type { AppStore } from "./app-store.js";

const key = "mobile-link:v1";

// 只持久化授权结果。短期票据、确认码、挑战和连接信息不进入数据库。
export class MobileStore {
  constructor(private readonly app: Pick<AppStore, "getMeta" | "setMeta"> & Partial<Pick<AppStore, "db">>, private readonly cipher: SecretCipher) {}

  load(): MobileLinkState {
    const encrypted = this.app.getMeta(key);
    if (encrypted === null) return { config: { enabled: false, address: "", port: 18443 } };
    try {
      const payload = JSON.parse(this.cipher.decrypt(encrypted) ?? "null");
      if (payload?.type === key && typeof payload.state.config.enabled === "boolean" &&
          typeof payload.state.config.address === "string" && Number.isInteger(payload.state.config.port)) return payload.state;
    } catch { /* 不覆盖无法读取的绑定。 */ }
    throw new AppError(503, "MOBILE_STORE_LOCKED", "无法读取设备授权，请检查本机密钥");
  }

  save(state: MobileLinkState, builtinKey?: (roleId: string) => string | null) {
    const db = this.app.db;
    const next = state.device?.binding;
    for (const g of next?.grants ?? []) if (g.cognition?.enabled) {
      requireCognitionAdmin(g.kind === "direct" ? builtinKey?.(g.peer.roleId) : null);
      if (!policy.safeParse(g.cognition).success || !db ||
          db.prepare("SELECT 1 FROM mobile_cognition_invalidations WHERE grant_id=?").get(g.cognition.grantId)) scopeChanged();
    }
    const persist = () => this.app.setMeta(key, this.cipher.encrypt(JSON.stringify({ type: key, state })));
    if (!db) return persist();
    db.transaction(() => {
      const prior = this.load().device?.binding;
      const now = Date.now();
      // 只记失效证据，不让事件表取代密文成为可发放权限的第二来源。
      for (const g of prior?.grants ?? []) {
        const p = g.cognition;
        const current = next?.grants.find(n => n.chatId === g.chatId)?.cognition;
        if (g.kind === "direct" && p?.enabled && (!current?.enabled || current.grantId !== p.grantId || current.version !== p.version))
          db.prepare(`INSERT OR IGNORE INTO mobile_cognition_invalidations
            (grant_id,policy_version,revoked_at,reason,role_id,state) VALUES(?,?,?,'scopeChanged',?,'pending')`)
            .run(p.grantId, p.version, now, g.peer.roleId);
      }
      for (const g of next?.grants ?? []) {
        const p = g.cognition;
        if (!p || prior?.grants.some(n => n.cognition?.grantId === p.grantId && n.cognition.version === p.version)) continue;
        db.prepare("INSERT INTO mobile_cognition_policy_events(device_id,chat_id,grant_id,policy_version,action,created_at) VALUES(?,?,?,?,?,?)")
          .run(next!.deviceId, g.chatId, p.grantId, p.version, p.enabled ? "enabled" : "revoked", now);
      }
      persist();
    })();
  }
}
