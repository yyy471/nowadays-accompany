import { AppError } from "../../domain/errors.js";
import type { MobileLinkState } from "../../domain/mobile-link.js";
import type { SecretCipher } from "../../security/secret-cipher.js";
import type { AppStore } from "./app-store.js";

const key = "mobile-link:v1";

// 只持久化授权结果。短期票据、确认码、挑战和连接信息不进入数据库。
export class MobileStore {
  constructor(private readonly app: Pick<AppStore, "getMeta" | "setMeta">, private readonly cipher: SecretCipher) {}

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

  save(state: MobileLinkState) {
    this.app.setMeta(key, this.cipher.encrypt(JSON.stringify({ type: key, state })));
  }
}
