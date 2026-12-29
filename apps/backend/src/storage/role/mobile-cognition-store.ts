import type Database from "better-sqlite3";
import type { MobileMessage } from "../../domain/mobile.js";
import { replaySmsFacts, type RecallCandidate } from "../../domain/mobile-recall.js";
import { requireCognitionAdmin, scopeChanged } from "../../domain/mobile-cognition.js";

/** 只把状态和来源保存为索引，不复制短信。被替换项的墓碑保留到会话失效。 */
export function validSmsFacts(db: Database.Database, rows: MobileMessage[], candidates: RecallCandidate[]) {
  const chat = rows.at(-1)?.chatId;
  if (!chat) return [];
  const byId = new Map(rows.map((m,i) => [m.messageId, { revision: m.revision, ordinal: i }]));
  const facts = replaySmsFacts([...candidates].reverse());
  const scope = "sms:" + chat;
  const terminal = new Set((db.prepare(`SELECT source_id FROM mobile_cognition_sources
    WHERE grant_id=? AND revoked_at IS NOT NULL`).pluck().all(scope) as string[]));
  const insert = db.prepare(`INSERT OR IGNORE INTO mobile_cognition_sources
    VALUES(?,?,?,?,'sms',?,?,?,NULL)`);
  const item = db.prepare(`INSERT INTO mobile_cognition_items VALUES(?,?,?,?,?,'',NULL,?)
    ON CONFLICT(item_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at
    WHERE state<>excluded.state`);
  const dependency = db.prepare("INSERT OR IGNORE INTO mobile_cognition_dependencies VALUES(?,?)");
  const now = Date.now();
  return db.transaction(() => {
    const allowed = [];
    for (const fact of facts) {
      const id = fact.row.messageId;
      const ref = byId.get(id)!;
      const key = scope + ":" + id + ":" + ref.revision;
      if (terminal.has(key)) continue;
      insert.run(key, chat, scope, chat, id, ref.revision, ref.ordinal);
      item.run(key, chat, scope, fact.kind, fact.state, now);
      dependency.run(key, key);
      if (fact.changedBy) {
        db.prepare("UPDATE mobile_cognition_sources SET revoked_at=? WHERE source_id=?").run(now, key);
        db.prepare("INSERT OR IGNORE INTO mobile_cognition_links VALUES(?,?,'supersededBy')").run(key, fact.changedBy);
      } else if (fact.state === "confirmed") {
        if (fact.confirmedBy) {
          const other = byId.get(fact.confirmedBy)!;
          const source = scope + ":" + fact.confirmedBy + ":" + other.revision;
          insert.run(source, chat, scope, chat, fact.confirmedBy, other.revision, other.ordinal);
          dependency.run(key, source);
        }
        allowed.push(fact.row);
      }
    }
    return allowed.reverse();
  })();
}

// 撤权、更正和遗忘都要撤下历史版本登记过的只读回复证据。保留原始桌面提问。
// experience_references 的撤销触发器负责把已派生的事件、日记等逐项送入失效队列。
export function invalidateDeliveries(db: Database.Database, grantId: string, now: number, itemId?: string) {
  db.prepare(`UPDATE mobile_cognition_deliveries SET invalidated_at=?
    WHERE grant_id=? AND invalidated_at IS NULL AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(source_refs) WHERE value=?))`)
    .run(now, grantId, itemId ?? null, itemId ?? null);
  const affected = `SELECT er.evidence_id FROM mobile_cognition_deliveries d JOIN messages m ON m.execution_id=d.execution_id
    JOIN evidence_records er ON er.source_kind='message' AND er.source_id=m.message_id
    WHERE d.grant_id=? AND d.invalidated_at IS NOT NULL AND m.sender='assistant'`;
  db.prepare(`UPDATE evidence_records SET source_status='revoked' WHERE evidence_id IN (${affected})`).run(grantId);
  db.prepare(`UPDATE experience_references SET status='revoked',revoked_reason='mobile_cognition_revoked',updated_at=?
    WHERE status<>'revoked' AND evidence_id IN (${affected})`)
    .run(new Date(now).toISOString(), grantId);
}

export function invalidateCognition(db: Database.Database, grantId: string, now: number) {
  db.transaction(() => {
    db.prepare("UPDATE mobile_cognition_sources SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL").run(now, grantId);
    db.prepare("UPDATE mobile_cognition_items SET state='revoked',summary='' WHERE grant_id=?").run(grantId);
    invalidateDeliveries(db, grantId, now);
  })();
}

// 长时间持有的连接也要在整理和投影前复核。待办只存在主库，连接关闭后无需保存进程状态。
const invalidations = new WeakMap<Database.Database, () => void>();
export function bindCognitionInvalidations(db: Database.Database, app: Database.Database, roleId: string) {
  const pending = app.prepare(`SELECT grant_id,revoked_at,role_id FROM mobile_cognition_invalidations
    WHERE state='pending' AND (role_id=? OR role_id IS NULL)`);
  invalidations.set(db, () => {
    const rows = pending.all(roleId) as { grant_id: string; revoked_at: number; role_id: string | null }[];
    for (const row of rows) {
      // 旧 V29 没有角色列。不能让第一个打开的无关角色替实际持有者确认完成。
      if (row.role_id === null && !db.prepare(`SELECT 1 FROM mobile_cognition_deliveries WHERE grant_id=?
          UNION ALL SELECT 1 FROM mobile_cognition_sources WHERE grant_id=?
          UNION ALL SELECT 1 FROM mobile_cognition_items WHERE grant_id=? LIMIT 1`)
        .get(row.grant_id, row.grant_id, row.grant_id)) continue;
      if (!db.prepare("SELECT 1 FROM roles WHERE role_id=?").get(roleId)) throw new Error("MOBILE_ROLE_UNAVAILABLE");
      invalidateCognition(db, row.grant_id, row.revoked_at);
      // 外层事务尚可回滚，不能提前确认。两库之间崩溃时，下次幂等重放角色库事务。
      if (!db.inTransaction) app.prepare(`UPDATE mobile_cognition_invalidations SET state='done',role_id=?
        WHERE grant_id=? AND state='pending' AND (role_id=? OR role_id IS NULL)`).run(roleId, row.grant_id, roleId);
    }
  });
}

export function reconcileCognitionInvalidations(db: Database.Database) {
  invalidations.get(db)?.();
}

export function recordDelivery(db: Database.Database, roleId: string, executionId: string,
    grantId: string, version: number, channel: string, refs: string[]) {
  const builtin = db.prepare("SELECT builtin_key FROM roles WHERE role_id=?").pluck().get(roleId) as string | null;
  requireCognitionAdmin(builtin);
  const args = [executionId, grantId, version, channel, JSON.stringify(refs)];
  db.prepare("INSERT OR IGNORE INTO mobile_cognition_deliveries VALUES(?,?,?,?,?,NULL)").run(...args);
  if (!db.prepare(`SELECT 1 FROM mobile_cognition_deliveries WHERE execution_id=? AND grant_id=?
      AND policy_version=? AND channel=? AND source_refs=? AND invalidated_at IS NULL`).get(...args)) scopeChanged();
}
