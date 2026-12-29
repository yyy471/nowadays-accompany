import type Database from "better-sqlite3";
import { protectedUntil, type ArbitrationPolicy } from "../../domain/autonomy-arbitration.js";

/** 比较的是候选的实际执行时刻。未来预约仅保护临近的一小段时间。 */
export class AutonomyArbitrationStore {
  constructor(private readonly db: Database.Database) { }

  findBlockingWake(roleId: string, candidateAt: string, policy: ArbitrationPolicy, excludeWakeId?: string) {
    return this.db.prepare(`SELECT wake_id AS wakeId,scheduled_at AS scheduledAt FROM autonomy_wakes
      WHERE role_id=? AND status='pending' AND wake_id<>? AND julianday(scheduled_at)<=julianday(?)
        AND reflection_opportunity_id IS NULL AND wake_id NOT LIKE 'reflection:%'
      ORDER BY julianday(scheduled_at),created_at LIMIT 1`).get(roleId, excludeWakeId ?? "", protectedUntil(candidateAt, policy)) as { wakeId: string; scheduledAt: string } | undefined;
  }
}
