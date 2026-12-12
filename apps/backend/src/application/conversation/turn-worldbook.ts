import type Database from "better-sqlite3";
import { matchableWorldbookEntries, worldbookEntryCost, worldbookEntryKey, type WorldbookRuntimeSnapshot } from "../../domain/worldbook.js";
import { isWorldbookRevisionCurrent, readWorldbookUsage, recordWorldbookUsage } from "../../storage/role/worldbook-store.js";
import type { TurnEngineDeps } from "./turn-engine.js";

/** 一个执行段只有一个可用书库版本。跨轮只累计实际送达的条目，恢复时从用量记录重建。 */
export function turnWorldbook(db: Database.Database, roleId: string, executionId: string,
  snapshot: WorldbookRuntimeSnapshot, resume = false) {
  const previous = resume ? readWorldbookUsage(db,roleId,executionId) : [];
  const enabled = previous.every(entry => entry.revision === snapshot.revision);
  const deliveredKeys = new Set(previous.filter(entry => entry.status === "included").map(worldbookEntryKey));
  let deliveredChars = 0;
  if (enabled && deliveredKeys.size) {
    for (const entry of matchableWorldbookEntries(snapshot)) {
      if (deliveredKeys.has(worldbookEntryKey(entry))) deliveredChars += worldbookEntryCost(entry);
    }
  }
  const accept: NonNullable<TurnEngineDeps["onWorldbookConsumed"]> = receipt => {
    if (receipt.roleId !== roleId || receipt.executionId !== executionId) throw new Error("WORLDBOOK_EXECUTION_MISMATCH");
    recordWorldbookUsage(db,receipt);
    for (const item of receipt.worldbookSelection) {
      const key = worldbookEntryKey(item);
      if (item.status === "included" && !deliveredKeys.has(key)) {
        deliveredKeys.add(key);
        deliveredChars += item.entryChars ?? 0;
      }
    }
  };
  return {
    enabled, accept,
    access: {
      executionId, snapshot, deliveredKeys,
      get deliveredChars() { return deliveredChars; },
      isCurrent: () => enabled && isWorldbookRevisionCurrent(db, roleId, snapshot.revision),
    },
  };
}
