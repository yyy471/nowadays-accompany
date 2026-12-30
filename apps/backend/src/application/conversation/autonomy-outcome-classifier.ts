import type Database from "better-sqlite3";
import { AutonomyRecordStore } from "../../storage/conversation/autonomy-record-store.js";
import type { AutonomyFinish } from "../../domain/autonomy-record.js";
export { classifyAutonomyOutcome } from "../../domain/autonomy-record.js";

/** 工具受理前先校验一次，最终落库时由存储层在事务内再次校验。 */
export function assertAutonomyFinish(db: Database.Database, roleId: string, executionId: string, outcome: AutonomyFinish, digest?: unknown) {
  return new AutonomyRecordStore(db, roleId).assertFinish(executionId, outcome, digest);
}
