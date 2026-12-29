import { requireCognitionAdmin } from "../../domain/mobile-cognition.js";
import { createHash } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { isCallTerminal, type CallRecord, type CallSegment, type LiveOptions } from "../../domain/mobile-live.js";
import type { SecretCipher } from "../../security/secret-cipher.js";
import type { AppStore } from "./app-store.js";

export function callOwner(identity: { hostId: string; deviceId: string }, chatId: string, roleId: string, windowId: string) {
  return createHash("sha256").update(JSON.stringify([identity.hostId, identity.deviceId, chatId, roleId, windowId])).digest("hex");
}

const key = "mobile-live:v1";
const defaults: LiveOptions = { version: 1, enabled: false, limitSeconds: 300, dailySeconds: 900 };
const busy = () => new AppError(409, "MOBILE_CALL_BUSY", "已有通话，请先结束当前通话");
const unavailable = () => new AppError(409, "MOBILE_CALL_UNAVAILABLE", "请在电脑检查语音配置和用量记录");

function read(value: unknown): CallRecord | undefined {
  if (typeof value !== "string") return;
  const record = JSON.parse(value) as CallRecord;
  if (!record?.callId || !record.owner || !record.digest || !Number.isFinite(record.registered)) throw unavailable();
  return record;
}

function slot(record: CallRecord) {
  if (record.status === "unconfirmed" && record.reviewedAt === undefined) return 1;
  return isCallTerminal(record.status) ? null : 1;
}

export class MobileLiveStore {
  constructor(private readonly app: AppStore, private readonly cipher: SecretCipher) {}

  transaction<T>(fn: () => T): T {
    return this.app.db.transaction(fn).immediate();
  }

  options(): LiveOptions {
    const value = this.app.getMeta(key);
    if (value === null) return { ...defaults };
    const row = JSON.parse(value) as LiveOptions;
    if (!Number.isSafeInteger(row?.version) || typeof row.enabled !== "boolean" ||
        !Number.isSafeInteger(row.limitSeconds) || row.limitSeconds < 30 || row.limitSeconds > 3600 ||
        !Number.isSafeInteger(row.dailySeconds) || row.dailySeconds < row.limitSeconds || row.dailySeconds > 86400) throw unavailable();
    return row;
  }

  configure(options: LiveOptions) {
    this.app.setMeta(key, JSON.stringify(options));
  }

  current() {
    return read(this.app.db.prepare("SELECT state_json FROM mobile_live_calls WHERE slot=1").pluck().get());
  }

  find(callId: string) {
    return read(this.app.db.prepare("SELECT state_json FROM mobile_live_calls WHERE call_id=?").pluck().get(callId));
  }

  last(owner: string) {
    return read(this.app.db.prepare(`SELECT state_json FROM mobile_live_calls WHERE owner_key=?
      ORDER BY slot DESC, registered DESC, rowid DESC LIMIT 1`).pluck().get(owner));
  }

  remaining(now: number, options: LiveOptions) {
    // 占位期间不返还额度。最终用量从结束起整笔保留 24 小时，人工核实的从释放占位起保留。
    const used = this.app.db.prepare(`SELECT COALESCE(SUM(
      CASE WHEN json_extract(state_json,'$.usageFinal') THEN json_extract(state_json,'$.usageSeconds')
      ELSE MAX(json_extract(state_json,'$.limitSeconds'),json_extract(state_json,'$.usageSeconds')) END),0)
      FROM mobile_live_calls WHERE slot=1 OR COALESCE(
        json_extract(state_json,'$.reviewedAt'),json_extract(state_json,'$.finishedAt'),registered
      )>?`).pluck().get(now - 86_400_000) as number;
    return Math.max(0, options.dailySeconds - Math.ceil(used));
  }

  insert(record: CallRecord) {
    const inserted = this.app.db.prepare(`INSERT OR IGNORE INTO mobile_live_calls
      (call_id,owner_key,registered,slot,state_json) VALUES(?,?,?,?,?)`)
      .run(record.callId, record.owner, record.registered, slot(record), JSON.stringify(record));
    if (inserted.changes !== 1) throw busy();
  }

  update(record: CallRecord) {
    const result = this.app.db.prepare(`UPDATE mobile_live_calls SET slot=?, state_json=?,
      remote_id=CASE WHEN ? IS NULL THEN NULL ELSE remote_id END WHERE call_id=? AND owner_key=?`)
      .run(slot(record), JSON.stringify(record), slot(record), record.callId, record.owner);
    if (result.changes !== 1) throw unavailable();
  }

  // 只在存在未结算会话时留存加密上游编号，重启后只能尝试附着并结束原会话。
  rememberRemote(record: CallRecord, sessionId: string) {
    const value = this.cipher.encrypt(JSON.stringify([record.callId, sessionId]));
    if (this.app.db.prepare("UPDATE mobile_live_calls SET remote_id=? WHERE call_id=? AND slot=1")
      .run(value, record.callId).changes !== 1) throw unavailable();
  }

  remote(record: CallRecord) {
    const encrypted = this.app.db.prepare("SELECT remote_id FROM mobile_live_calls WHERE call_id=? AND slot=1")
      .pluck().get(record.callId);
    if (typeof encrypted !== "string") return;
    const saved = JSON.parse(this.cipher.decrypt(encrypted) ?? "null");
    if (saved?.[0] === record.callId && typeof saved[1] === "string") return saved[1] as string;
    return;
  }

  archive(record: CallRecord, roleId: string, segments: CallSegment[]) {
    const data = this.cipher.encrypt(JSON.stringify({ id: record.callId, owner: record.owner, segments }));
    this.app.db.prepare("INSERT INTO mobile_live_notes(call_id,role_id,encrypted) VALUES(?,?,?)")
      .run(record.callId, roleId, data);
  }

  scope(callId: string, grantId: string, version: number, selection: number, uses: readonly string[],
      expires: number | null, confirmation: string, builtinKey?: string | null) {
    if (uses.some(u => u === "desktopRp" || u === "concernTracking")) requireCognitionAdmin(builtinKey);
    this.app.db.prepare("INSERT INTO mobile_live_note_scopes VALUES(?,?,?,?,?,?,?)")
      .run(callId, grantId, version, selection, JSON.stringify(uses), expires, confirmation);
  }

  selected(owner: string, use: string, grantId: string, version: number, now: number, builtinKey?: string | null) {
    if (use === "desktopRp" || use === "concernTracking") requireCognitionAdmin(builtinKey);
    return this.notes(owner, 80).filter(note => {
      const scope = this.app.db.prepare("SELECT * FROM mobile_live_note_scopes WHERE call_id=?")
        .get(note.callId) as { grant_id: string; policy_version: number; uses_json: string; expires_at: number | null } | undefined;
      if (!scope) return version === 0 && (use === "futureSms" || use === "futureLive") && grantId.startsWith("legacy:") && grantId.endsWith("/original");
      return scope.grant_id === grantId && scope.policy_version === version && (scope.expires_at === null || scope.expires_at > now)
        && (JSON.parse(scope.uses_json) as string[]).includes(use);
    }).slice(0, 3);
  }

  get noteCount() {
    return this.app.db.prepare("SELECT count(*) FROM mobile_live_notes").pluck().get() as number;
  }

  notes(owner?: string, count = 3, offset = 0) {
    const rows = this.app.db.prepare(`SELECT c.call_id,c.owner_key,c.registered,n.role_id,n.encrypted
      FROM mobile_live_calls c JOIN mobile_live_notes n USING(call_id)
      WHERE (? IS NULL OR c.owner_key=?) ORDER BY c.registered DESC,c.rowid DESC LIMIT ? OFFSET ?`)
      .all(owner ?? null, owner ?? null, count, offset) as {
        call_id: string; owner_key: string; registered: number; role_id: string; encrypted: string;
      }[];
    return rows.flatMap(row => {
      const note = { callId: row.call_id, registered: row.registered, roleId: row.role_id };
      try {
        const item = JSON.parse(this.cipher.decrypt(row.encrypted) ?? "null");
        if (item?.id === row.call_id && item.owner === row.owner_key && Array.isArray(item.segments)) {
          return [{ ...note, segments: item.segments as CallSegment[] }];
        }
      } catch { /* 密钥失效时，电脑仍可以按通话删除损坏记录。 */ }
      return owner ? [] : [{ ...note, segments: [] as CallSegment[] }];
    });
  }

  forget(callId: string) {
    this.transaction(() => {
      const record = this.find(callId);
      if (!record || record.memory !== "saved") return;
      this.app.db.prepare("DELETE FROM mobile_live_notes WHERE call_id=?").run(callId);
      record.memory = "discarded";
      delete record.memoryDigest;
      this.update(record);
    });
  }
}
