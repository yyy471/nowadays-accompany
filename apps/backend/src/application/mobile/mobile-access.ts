import { cleanupMobileImages } from "./mobile-images.js";
import { requireCognitionAdmin } from "../../domain/mobile-cognition.js";
import { reserveMobileDispatch } from "../../domain/mobile-billing.js";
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
      if (!deleting(roleId)) return access.withStore(roleId, storage => {
        const { business } = storage;
        cleanupMobileImages(storage);
        const role = business.getRole(roleId);
        const window = business.getDefaultWindow(roleId);
        if (window.source !== "nowadays" || window.kind !== "main") throw new Error("MOBILE_WINDOW_UNAVAILABLE");
        return {
          roleId, builtinKey: role.builtinKey, name: role.displayName, windowId: window.windowId,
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
    save: state => {
      for (const grant of state.device?.binding.grants ?? []) {
        if (grant.cognition?.enabled) requireCognitionAdmin(grant.kind === "direct" ? select(grant.peer.roleId).builtinKey : null);
      }
      storage.save(state, roleId => select(roleId).builtinKey);
    },
    reserve: (chatId, executionId) => reserveMobileDispatch(() =>
      app.db.prepare("INSERT OR IGNORE INTO mobile_billing_intents VALUES(?,?,?,?)")
        .run(executionId, chatId, "dispatched", Date.now()).changes === 1),
    invalidated: id => !!app.db.prepare("SELECT 1 FROM mobile_cognition_invalidations WHERE grant_id=?").get(id),
    lastCall: roleId => app.db.prepare("SELECT max(occurred_at) FROM mobile_contact_events WHERE role_id=? AND kind='call'")
      .pluck().get(roleId) as number | null,
    contact: (roleId, chatId, kind, at) => {
      app.db.prepare("INSERT INTO mobile_contact_events(role_id,chat_id,kind,occurred_at) VALUES(?,?,?,?)")
        .run(roleId, chatId, kind, at);
      app.db.prepare("DELETE FROM mobile_contact_events WHERE occurred_at<?").run(at - 86400000);
    },
    exists: roleId => app.getRoleIndex(roleId) !== null,
    select,
    roles: () => app.listRoleIndexes().flatMap(({ roleId, initStatus }) => {
      if (initStatus !== "ready" || deleting(roleId)) return [];
      try { return [{ roleId, name: select(roleId).name }]; } catch { return []; }
    }),
  };
}
