import type Database from "better-sqlite3";
import { createHash } from "node:crypto";

export function rhythmJitter(seed: readonly (string | number)[], maxMs: number) {
  if (maxMs <= 0) return 0;
  return createHash("sha256").update(JSON.stringify(seed)).digest().readUInt32BE(0) % (Math.floor(maxMs) + 1);
}

/** 周期由真实活动推进。跨日、重启、重挂计时器和短暂的资源占用不会开启新周期。 */
export function planIdle(db: Database.Database, input: {
  roleId: string; eventKey: string; localDate: string; now: string;
  anchorMs: number; baseMs: number; jitterMs: number; earliestMs: number;
}) {
  const { roleId, eventKey, localDate, now } = input;
  return db.transaction(() => {
    const prior = db.prepare("SELECT cycle_seq,last_event_key,next_idle_at FROM autonomy_rhythm WHERE role_id=?")
      .get(roleId) as { cycle_seq: number; last_event_key: string; next_idle_at: string } | undefined;
    if (prior?.last_event_key === eventKey) return Date.parse(prior.next_idle_at);
    const seq = (prior?.cycle_seq ?? 0) + 1;
    const delay = input.baseMs + rhythmJitter([roleId, localDate, seq, eventKey], input.jitterMs);
    const next = Math.max(input.anchorMs + delay, input.earliestMs);
    db.prepare(`INSERT INTO autonomy_rhythm(role_id,cycle_seq,local_date,last_event_key,next_idle_at,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(role_id) DO UPDATE SET cycle_seq=excluded.cycle_seq,local_date=excluded.local_date,
      last_event_key=excluded.last_event_key,next_idle_at=excluded.next_idle_at,updated_at=excluded.updated_at`)
      .run(roleId, seq, localDate, eventKey, new Date(next).toISOString(), now);
    return next;
  }).immediate();
}
