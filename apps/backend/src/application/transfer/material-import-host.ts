import type { BackendConfig } from "../../infra/backend-paths.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { FeedEventHub } from "../conversation/feed-events.js";
import type { RoleAccess } from "../role/role-access.js";
import type { RoleActivityService } from "../role/role-activity-service.js";

export interface MaterialImportDeps {
  config: BackendConfig;
  appStore: AppStore;
  roleAccess: RoleAccess;
  activity: RoleActivityService;
  feedEvents: FeedEventHub;
  cancelRoleStageVerifications?: (roleId: string) => void;
  /** 材料和迁移包共用的读取上限，默认 256 MiB。 */
  maxPackageBytes?: number;
}

export interface BatchDeps {
  appStore: Pick<AppStore, "db" | "getMeta" | "setMeta">;
  roleAccess: Pick<RoleAccess, "withStore">;
}

export interface JournalDeps extends BatchDeps {
  appStore: BatchDeps["appStore"] & Pick<AppStore, "isRoleDeletionPending" | "getRoleIndex" | "listRoleIndexes">;
  config: Pick<BackendConfig, "dataRoot">;
  feedEvents: Pick<FeedEventHub, "emit">;
}

/** 文件写入方只登记本次创建的文件，由提交器和日志决定发布或补偿。 */
export interface ImportFileTracker {
  track(file: string): void;
}
