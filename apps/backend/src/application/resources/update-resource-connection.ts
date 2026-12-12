import { isDeepStrictEqual } from "node:util";
import { AppError, ResourceMaintenanceError } from "../../domain/errors.js";
import type { RoleActivityService } from "../role/role-activity-service.js";
import type { ResourceService, ResourceView, UpdateResourceInput } from "./resource-service.js";

interface DelegatedUpdate {
  activity: RoleActivityService;
  resume: boolean;
  checkAuthorization(): void;
}

/** 设置页保留暂停名单交给用户；代办只可恢复自己发起且用户未接管的暂停。 */
export async function updateResourceConnection(
  resources: ResourceService, resourceId: string, input: UpdateResourceInput, delegate?: DelegatedUpdate,
) {
  delegate?.checkAuthorization();
  if (resources.isUnderMaintenance(resourceId)) throw new ResourceMaintenanceError(resourceId, "UPDATE");
  resources.validateUpdate(resourceId, input);
  const plan = resources.maintenancePlan(resourceId, input);
  const before = resources.get(resourceId);
  const owner = delegate ? Symbol() : undefined;
  let pausedRoleIds: string[] = [];
  let resumedRoleIds: string[] = [];
  let view: ResourceView | undefined;
  let failure: unknown;
  if (plan.connectionChanged) resources.beginMaintenance(resourceId);
  try {
    if (plan.pauseRoleIds.length) {
      if (!resources.pauseRoles) {
        throw new AppError(409, "ROLES_NOT_STOPPED", "角色维护协调尚未配置，请稍后重试", {
          roles: plan.pauseRoleIds.map(roleId => ({ roleId, state: "active", running: true })),
        });
      }
      pausedRoleIds = (await resources.pauseRoles(plan.pauseRoleIds, owner)).pausedRoleIds;
    }
    if (plan.waitRoleIds.length) {
      // 已停止或已经改绑的角色也可能还有在途请求，仅等待，不加入恢复名单。
      const busy = await resources.waitForInflightIdle(resourceId, plan.waitRoleIds, 20_000);
      if (busy.length) throw new AppError(409, "RESOURCE_MAINTENANCE", "仍有后台调用正在使用这个服务，请等它结算后再保存", { roleIds: busy });
    }
    if (plan.connectionChanged) {
      if (!isDeepStrictEqual(resources.get(resourceId), before))
        throw new AppError(409, "RESOURCE_REVISION_CONFLICT", "服务配置已经被修改，请重新读取", { resourceId });
      const latest = resources.maintenancePlan(resourceId, input);
      if (latest.pauseRoleIds.length || latest.waitRoleIds.length)
        throw new AppError(409, "RESOURCE_MAINTENANCE", "维护期间出现新的依赖或在途调用，请重新确认影响范围", {
          roleIds: [...new Set([...latest.pauseRoleIds, ...latest.waitRoleIds])],
        });
      delegate?.checkAuthorization();
    }
    view = resources.update(resourceId, input);
  } catch (error) {
    failure = error;
    if (error instanceof AppError && !pausedRoleIds.length) {
      const partial = (error.details as { pausedRoleIds?: unknown } | undefined)?.pausedRoleIds;
      if (Array.isArray(partial)) pausedRoleIds = plan.pauseRoleIds.filter(id => partial.includes(id));
    }
  } finally {
    if (plan.connectionChanged) resources.endMaintenance(resourceId);
    if (delegate && owner) {
      resumedRoleIds = plan.pauseRoleIds.filter(id => delegate.activity.finishTemporaryStop(
        id, owner, pausedRoleIds.includes(id) && (!view || delegate.resume),
      ));
    }
  }
  if (!view) {
    if (!(failure instanceof AppError) || !pausedRoleIds.length) throw failure;
    const details = failure.details && typeof failure.details === "object" && !Array.isArray(failure.details) ? failure.details : {};
    throw new AppError(failure.status, failure.code, failure.message, {
      ...details, maintenance: { pausedRoleIds },
      ...(delegate && {
        pausedRoleIds, resumedRoleIds, rolledBackRoleIds: resumedRoleIds,
        activity: pausedRoleIds.map(roleId => ({ roleId, state: delegate.activity.view(roleId).state })),
      }),
    });
  }
  return { view, connectionChanged: plan.connectionChanged, pausedRoleIds, resumedRoleIds };
}
