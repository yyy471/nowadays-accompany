import { WorldbookActivationStore, type ActivationScope } from "../../storage/role/worldbook-activation-store.js";
import { prepareWorldbooks, type WorldbookSource } from "../../domain/worldbook.js";
import type Database from "better-sqlite3";
import { matchableWorldbookEntries, worldbookEntryCost, worldbookEntryKey, type WorldbookRuntimeSnapshot } from "../../domain/worldbook.js";
import { isWorldbookRevisionCurrent, readWorldbookUsage, recordWorldbookUsage } from "../../storage/role/worldbook-store.js";
import type { TurnEngineDeps } from "./turn-engine.js";

/** 一个执行段只有一个可用书库版本。跨轮只累计实际送达的条目，恢复时从用量记录重建。 */
export function turnWorldbook(db: Database.Database, roleId: string, executionId: string,
  snapshot: WorldbookRuntimeSnapshot, resume = false,
  activation?: { associationUsed?: boolean; scope?: ActivationScope; channel:"scene" | "phone"; sources:WorldbookSource[]; isCurrent?: () => boolean }) {
  const hasPolicies = snapshot.books.some(book => book.entries.some(e => e.activation));
  const store = activation?.scope && (hasPolicies || activation.scope.kind !== "direct")
    ? new WorldbookActivationStore(db,roleId,activation.scope,snapshot.revision) : undefined;
  const state = hasPolicies || activation?.scope?.kind==="autonomy" ? store?.prepare(executionId) : undefined;
  const plan = prepareWorldbooks(snapshot,activation?.sources ?? [],{
    associationUsed:activation?.associationUsed ?? false, channel:activation?.channel ?? "scene", turn:state?.turn ?? 1, states:state?.states ?? new Map(),
  });
  const previous = resume ? readWorldbookUsage(db,roleId,executionId) : [];
  const enabled = previous.every(entry => entry.revision === snapshot.revision);
  const isCurrent = () => enabled && (activation?.isCurrent?.() ?? isWorldbookRevisionCurrent(db, roleId, snapshot.revision));
  const deliveredKeys = new Set(previous.filter(entry => entry.status === "included").map(worldbookEntryKey));
  // 同一房间发言恢复时沿用已送达的条目配额，但不恢复本次已经不可查阅的材料。
  if (state?.earlierDeliveries.length) {
    const earlier = new Set(state.earlierDeliveries);
    for (const entry of matchableWorldbookEntries(plan.lookup)) {
      const key = worldbookEntryKey(entry);
      if (earlier.has(key)) deliveredKeys.add(key);
    }
  }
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
    enabled, accept, automatic:plan.matches,
    commit(now:string) {
      if (store && isCurrent()) {
        store.commit(executionId, plan.changes(deliveredKeys), now, state?.states,state?.turn);
      }
    },
    access: {
      executionId, snapshot:plan.lookup, deliveredKeys,
      get deliveredChars() { return deliveredChars; },
      isCurrent,
    },
  };
}
