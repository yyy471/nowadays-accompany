import { rolePaths } from "../../infra/backend-paths.js";
import { resolveUserProfile } from "../../domain/user-profile.js";
import { UserProfileStore } from "../../storage/role/user-profile-store.js";
import {
  AppError,
  InvalidRoleIdError,
  RoleNotFoundError,
  RoleNotReadyError,
  StorageError,
} from "../../domain/errors.js";
import type { AppStore, RoleIndexRecord } from "../../storage/core/app-store.js";
import { RoleStorage } from "../../storage/core/role-storage.js";
import { bindCognitionInvalidations, reconcileCognitionInvalidations } from "../../storage/role/mobile-cognition-store.js";
import type { StreamNotificationPort } from "../../storage/conversation/stream-notification.js";

export interface RoleStorageLease { storage: RoleStorage; release(): void }
interface PoolEntry {
  storage: RoleStorage;
  refs: number;
  timer?: NodeJS.Timeout;
  drain?: { promise: Promise<void>; resolve: () => void };
  stale?: boolean;
}

export class RoleAccess {
  constructor(
    private readonly appStore: AppStore,
    private readonly dataRoot: string,
    private readonly notifications?: StreamNotificationPort,
  ) {}

  /** 会话和开场白共用同一份可投递资料，用户编辑用的原始数据不进入角色卡。 */
  userProfile(roleId: string, legacyName?: unknown) {
    const profiles = new UserProfileStore(this.appStore);
    return resolveUserProfile(profiles.role(roleId), () => profiles.global(), legacyName);
  }

  getIndex(roleId: string): RoleIndexRecord {
    assertRoleId(roleId);
    const index = this.appStore.getRoleIndex(roleId);
    if (!index) {
      throw new RoleNotFoundError(roleId);
    }
    return index;
  }

  requireReady(roleId: string): RoleIndexRecord {
    const index = this.getIndex(roleId);
    if (index.initStatus !== "ready") {
      throw new RoleNotReadyError(roleId, index.initStatus);
    }
    return index;
  }

  private readonly entries = new Map<string, PoolEntry>();
  /** 同一角色可能同时持有已失效的旧连接和重开的连接，删除需等两者全部归还。 */
  private readonly borrowers = new Map<string, { count: number; idle?: () => void }>();
  private readonly blocked = new Set<string>();
  private closing = false;

  borrow(roleId: string): RoleStorageLease {
    this.requireReady(roleId);
    if (this.closing || this.blocked.has(roleId)) throw new StorageError("\u89d2\u8272\u5b58\u50a8\u4e0d\u53ef\u7528", { reason: "ROLE_STORAGE_BLOCKED" });
    let entry = this.entries.get(roleId);
    if (entry && !entry.drain && !entry.storage.isHealthy) {
      if (entry.timer) { clearTimeout(entry.timer); delete entry.timer; }
      this.entries.delete(roleId);
      if (entry.refs === 0) {
        try { entry.storage.close(); } catch { /* ignore */ }
      } else {
        entry.stale = true;
      }
      entry = undefined;
    }
    if (!entry) {
      let storage: RoleStorage;
      try { storage = RoleStorage.openExisting(rolePaths(this.dataRoot, roleId), this.notifications); }
      catch (error) { throw toStorageError(error); }
      entry = { storage, refs: 0 };
      this.entries.set(roleId, entry);
      bindCognitionInvalidations(storage.business.db, this.appStore.db, roleId);
    }
    if (entry.drain) throw new StorageError("\u89d2\u8272\u5b58\u50a8\u4e0d\u53ef\u7528", { reason: "ROLE_STORAGE_BLOCKED" });
    if (entry.timer) { clearTimeout(entry.timer); delete entry.timer; }
    // 同步和查询会复用已打开的连接，撤权补偿不能只在首次打开时执行。
    try { reconcileCognitionInvalidations(entry.storage.business.db); }
    catch (error) { void this.evict(roleId); throw toStorageError(error); }
    entry.refs++;
    const borrowers = this.borrowers.get(roleId) ?? { count: 0 };
    if (++borrowers.count === 1) this.borrowers.set(roleId, borrowers);
    const current = entry;
    let released = false;
    return { storage: current.storage, release: () => {
      if (released) return;
      released = true;
      if (--borrowers.count === 0) {
        this.borrowers.delete(roleId);
        borrowers.idle?.();
      }
      current.refs--;
      if (current.refs === 0) {
        if (current.drain) {
          if (this.entries.get(roleId) === current) this.entries.delete(roleId);
          try { current.storage.close(); } catch { /* ignore */ }
          current.drain.resolve();
        } else if (current.stale) {
          try { current.storage.close(); } catch { /* ignore */ }
        } else if (!this.closing && !this.blocked.has(roleId)) {
          current.timer = setTimeout(() => {
            if (this.entries.get(roleId) === current) this.entries.delete(roleId);
            current.storage.close();
          }, 60_000);
          current.timer.unref();
        }
      }
    }};
  }

  withStore<T>(roleId: string, action: (storage: RoleStorage) => T): T {
    const lease = this.borrow(roleId);
    let fatal = false;
    try { return action(lease.storage); }
    catch (error) { fatal = isFatalSqliteError(error); throw error; }
    finally { lease.release(); if (fatal) void this.evict(roleId); }
  }

  async withStoreAsync<T>(roleId: string, action: (storage: RoleStorage) => Promise<T>): Promise<T> {
    const lease = this.borrow(roleId);
    let fatal = false;
    try { return await action(lease.storage); }
    catch (error) { fatal = isFatalSqliteError(error); throw error; }
    finally { lease.release(); if (fatal) void this.evict(roleId); }
  }

  withReadyStores<T>(roleIds: Iterable<string>, action: (stores: RoleStorage[]) => T): T {
    const leases: RoleStorageLease[] = [];
    try {
      for (const roleId of roleIds) leases.push(this.borrow(roleId));
      return action(leases.map(lease => lease.storage));
    } finally { for (const lease of leases) lease.release(); }
  }

  evict(roleId: string): void | Promise<void> {
    const entry = this.entries.get(roleId);
    if (!entry) return;
    if (entry.drain) return entry.drain.promise;
    if (entry.timer) { clearTimeout(entry.timer); delete entry.timer; }
    if (entry.refs === 0) {
      this.entries.delete(roleId);
      try { entry.storage.close(); } catch { /* ignore */ }
      return;
    }
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    entry.drain = { promise, resolve };
    return promise;
  }

  async blockAndEvict(roleId: string, timeoutMs?: number, beforeDiscard?: (store: RoleStorage) => void): Promise<void> {
    this.blocked.add(roleId);
    const borrowers = this.borrowers.get(roleId);
    if (borrowers && timeoutMs !== undefined) {
      // 先等归还再驱逐。超时只撤回等待，不留下无法再借用的 drain 标记。
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          delete borrowers.idle;
          reject(new AppError(409, "ROLE_BUSY", "角色存储仍在使用，请稍后再删除", { roleId }));
        }, timeoutMs);
        borrowers.idle = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    await this.evict(roleId);
    if (beforeDiscard) {
      const storage = RoleStorage.openExisting(rolePaths(this.dataRoot, roleId));
      try { beforeDiscard(storage); } finally { storage.close(); }
    }
  }

  unblock(roleId: string): void { this.blocked.delete(roleId); }

  closeAll(): void | Promise<void> {
    this.closing = true;
    const drains: Promise<void>[] = [];
    for (const roleId of this.entries.keys()) {
      const drain = this.evict(roleId);
      if (drain) drains.push(drain);
    }
    if (drains.length) return Promise.all(drains).then(() => undefined);
  }



}

function isFatalSqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && /^SQLITE_(?:IOERR|CORRUPT|NOTADB|CANTOPEN|READONLY_DBMOVED)/.test(code)) {
    return true;
  }
  return error instanceof Error &&
    /database connection is not open|ROLE_STORAGE_CLOSED|SQLITE_IOERR|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(error.message);
}

function toStorageError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }
  const raw = error instanceof Error ? error.message : "";
  const separator = raw.indexOf(":");
  const reason = (separator < 0 ? raw : raw.slice(0, separator)) || "UNKNOWN";
  const part = separator < 0 ? undefined : raw.slice(separator + 1);
  return new StorageError(
    "角色存储不可用",
    part === undefined ? { reason } : { reason, part },
  );
}

function assertRoleId(roleId: string): void {
  try {
    rolePaths("data", roleId);
  } catch {
    throw new InvalidRoleIdError();
  }
}
