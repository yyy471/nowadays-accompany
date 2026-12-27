import { AppError } from "../../domain/errors.js";
import type { MobileAccess } from "../../domain/mobile-link.js";
import type { AppStore } from "../../storage/core/app-store.js";
import type { MobileStore } from "../../storage/core/mobile-store.js";
import { nextMobileSequence, nextMobileOrdinal } from "../../storage/role/mobile-history.js";
import type { RoleAccess } from "../role/role-access.js";

export function mobileAccess(app: AppStore, access: RoleAccess, storage: MobileStore,
  deleting: (roleId: string) => boolean): MobileAccess {
  function select(roleId: string) {
    try {
      const index = access.requireReady(roleId);
      if (!deleting(roleId)) return access.withStore(roleId, ({ business }) => {
        const role = business.getRole(roleId);
        const window = business.getDefaultWindow(roleId);
        if (window.source !== "nowadays" || window.kind !== "main") throw new Error("MOBILE_WINDOW_UNAVAILABLE");
        return {
          roleId, name: role.displayName, windowId: window.windowId,
          generation: JSON.stringify([index.createdAt, role.createdAt, window.createdAt]),
          nextSequence: nextMobileSequence(business, window.windowId),
          nextOrdinal: nextMobileOrdinal(business.db),
        };
      });
    } catch { /* 隔离无法打开、正在删除或授权范围外的角色。 */ }
    throw new AppError(409, "MOBILE_ROLE_UNAVAILABLE", "角色或主会话已变更，请刷新后重新选择");
  }

  return {
    load: () => storage.load(),
    save: state => storage.save(state),
    exists: roleId => app.getRoleIndex(roleId) !== null,
    select,
    roles: () => app.listRoleIndexes().flatMap(({ roleId, initStatus }) => {
      if (initStatus !== "ready" || deleting(roleId)) return [];
      try { return [{ roleId, name: select(roleId).name }]; } catch { return []; }
    }),
  };
}
