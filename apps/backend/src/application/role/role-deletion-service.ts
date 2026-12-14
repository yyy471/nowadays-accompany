import { isAdminSeat } from "../../domain/admin-seat.js";
import fs from "node:fs";
import { rolePaths } from "../../infra/backend-paths.js";
import { AppError, BuiltinRoleProtectedError } from "../../domain/errors.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { RoleAccess } from "./role-access.js";

export interface RoleDeletionRuntime {
  /** 等待并释放该角色的在途工作：事件流、定时器、场景任务与记忆队列。 */
  dispose(roleId: string, remaining: () => number): Promise<void>;
  /**
   * 删除收尾失败、删除保护释放后通知：补发删除期间被拒绝的唤醒，
   * 让已接收的后台整理自动继续（283 §17）。
   */
  onDeletionFailed?: (roleId: string) => void;
}

export interface RoleDeletionResult {
  roleId: string;
  /** true：保留记忆、对话与受管素材；false：连角色目录一并清理。 */
  keepHistory: boolean;
  /** 清理路径下角色目录是否已删除；保留路径恒为 false。 */
  filesRemoved: boolean;
}

export interface RoleDeletionServiceOptions {
  now?: () => Date;
  waitMs?: number;
  beforeDiscard?: (roleId: string, storage: import("../../storage/core/role-storage.js").RoleStorage) => void;
}

/**
 * 删除角色（DL-148 / 252 第三包）。
 *
 * 两条路径都从管理列表移除角色并保留用户源目录与源文件：
 * - 保留记忆与对话数据：只移除索引与活动记录，角色目录原样保留；
 * - 一并删除：先提交「移除角色 + 待清理记录」，再删除角色目录。目录删除
 *   失败或进程中断时由启动恢复或同一删除接口重试继续清理。
 * 至少保留一个角色；清理路径之外的接口对已移除角色返回 404。
 */
export class RoleDeletionService {
  private readonly now: () => Date;
  private readonly waitMs: number;
  /** 串行化删除请求，避免两个 DELETE 交错后都通过「至少保留一个」检查。 */
  private queue: Promise<unknown> = Promise.resolve();
  /** 正在删除的角色：收尾等待期间拒绝新的后台任务（283 §14 R03）。 */
  private readonly deleting = new Set<string>();

  constructor(
    private readonly appStore: AppStore,
    private readonly roleAccess: RoleAccess,
    private readonly runtime: RoleDeletionRuntime,
    private readonly dataRoot: string,
    private readonly options: RoleDeletionServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.waitMs = options.waitMs ?? 15_000;
  }

  async remove(
    roleId: string,
    keepHistory: boolean,
  ): Promise<RoleDeletionResult> {
    return this.serialized(() => this.removeInternal(roleId, keepHistory));
  }

  /** 删除是否正在收尾；删除期入口用它拒绝该角色的新后台任务。 */
  isDeleting(roleId: string): boolean {
    return this.deleting.has(roleId);
  }

  private serialized<T>(action: () => Promise<T>): Promise<T> {
    const run = this.queue.then(action, action);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async removeInternal(
    roleId: string,
    keepHistory: boolean,
  ): Promise<RoleDeletionResult> {
    // 已经接受的清理删除：重试同一请求继续删除角色目录。
    if (this.appStore.isRoleDeletionPending(roleId)) {
      return this.finishCleanup(roleId);
    }
    const index = this.roleAccess.getIndex(roleId);
    if (isAdminSeat(index.builtinKey)) {
      throw new BuiltinRoleProtectedError(roleId, index.builtinKey);
    }
    if (this.appStore.listRoleIndexes().length <= 1) {
      throw this.lastRoleError(roleId);
    }
    this.deleting.add(roleId);
    let failed = true;
    try {
      const deadline = Date.now() + this.waitMs;
      const remaining = () => Math.max(0, deadline - Date.now());
      await this.runtime.dispose(roleId, remaining);
      const handoff = this.options.beforeDiscard;
      await this.roleAccess.blockAndEvict(roleId, remaining(), handoff && index.initStatus === "ready" ? storage => handoff(roleId, storage) : undefined);
      this.appStore.db.transaction(() => {
        const current = this.appStore.getRoleIndex(roleId);
        if (current !== null && isAdminSeat(current.builtinKey)) {
          throw new BuiltinRoleProtectedError(roleId, current.builtinKey);
        }
        if (this.appStore.listRoleIndexes().length <= 1) {
          throw this.lastRoleError(roleId);
        }
        if (!keepHistory) {
          this.appStore.recordRoleDeletion(roleId, this.now().toISOString());
        }
        this.appStore.deleteRole(roleId);
      })();
      failed = false;
      if (keepHistory) return { roleId, keepHistory: true, filesRemoved: false };
      return this.finishCleanup(roleId);
    } finally {
      this.roleAccess.unblock(roleId);
      this.deleting.delete(roleId);
      if (failed) {
        try { this.runtime.onDeletionFailed?.(roleId); } catch { /* best effort */ }
      }
    }
  }

  private lastRoleError(roleId: string): AppError {
    return new AppError(
      409,
      "LAST_ROLE_REQUIRED",
      "至少保留一个角色，请先创建或预置角色",
      { roleId },
    );
  }

  /** 启动恢复：继续删除已接受但未删完的角色目录。返回完成数量。 */
  reconcilePendingDeletions(): number {
    let pending: string[];
    try {
      pending = this.appStore.listRoleDeletions();
    } catch {
      return 0;
    }
    let removed = 0;
    for (const roleId of pending) {
      try {
        if (this.cleanupDirectory(roleId)) {
          this.appStore.clearRoleDeletion(roleId);
          removed += 1;
        }
      } catch {
        // 单条失败保留记录，等下一次启动或重试继续。
      }
    }
    return removed;
  }

  private finishCleanup(roleId: string): RoleDeletionResult {
    const filesRemoved = this.cleanupDirectory(roleId);
    if (filesRemoved) {
      try {
        this.appStore.clearRoleDeletion(roleId);
      } catch {
        // 删除已接受：记录留待启动恢复或重试继续，按实际结果返回成功（AD-R03）。
      }
    }
    return { roleId, keepHistory: false, filesRemoved };
  }

  private cleanupDirectory(roleId: string): boolean {
    try {
      fs.rmSync(rolePaths(this.dataRoot, roleId).roleDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
      return true;
    } catch {
      return false;
    }
  }
}
