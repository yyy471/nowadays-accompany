import { AppError } from "../../domain/errors.js";
import type { ManagedEngineering } from "../../mcp/managed-engineering.js";
import type { ConversationService } from "../conversation/conversation-service.js";
import type { DailyOutfitCoordinator } from "../conversation/daily-outfit-coordinator.js";
import type { SceneImageService } from "../media/scene-image-service.js";
import type { MemoryQueryService } from "../memory/memory-query-service.js";
import type { MemoryRuntime } from "../memory/memory-runtime.js";
import type { ResourceService } from "../resources/resource-service.js";
import type { RoleDeletionRuntime } from "./role-deletion-service.js";
import type { RoleExternalRuntimes } from "./role-external-runtimes.js";

interface RoleDeletionDependencies {
  externalRuntimes: Pick<RoleExternalRuntimes, "stopRole">;
  managedEngineering: Pick<ManagedEngineering, "stop">;
  dailyOutfit: Pick<DailyOutfitCoordinator, "cancel">;
  sceneImages: Pick<SceneImageService, "cancelRole">;
  conversation: Pick<ConversationService, "cancelQueuedAnnotations" | "disposeRoleStageVerifications" |
    "waitForQuiescent" | "disposeRole" | "wakePendingWork">;
  memoryService: Pick<MemoryQueryService, "disposeRole">;
  memoryRuntime: Pick<MemoryRuntime, "isBusy" | "disposeRole" | "restoreRole"> | null;
  resourceService: Pick<ResourceService, "waitForRoleInflightIdle">;
}

/** 先取消未领取的工作，再等已发出的调用结算。超时不能清掉待处理队列。 */
export function createRoleDeletionRuntime({
  externalRuntimes, managedEngineering, dailyOutfit, sceneImages, conversation, memoryService, memoryRuntime, resourceService,
}: RoleDeletionDependencies): RoleDeletionRuntime {
  return {
    async dispose(roleId, remaining) {
      try {
        await managedEngineering.stop(roleId);
        await dailyOutfit.cancel(roleId);
        await sceneImages.cancelRole(roleId);
        conversation.cancelQueuedAnnotations(roleId);
        await conversation.disposeRoleStageVerifications(roleId);
        await memoryService.disposeRole(roleId);
        if (!(await resourceService.waitForRoleInflightIdle(roleId, remaining()))) {
          throw new Error("BACKGROUND_CALL_STILL_RUNNING");
        }
        while (memoryRuntime?.isBusy(roleId)) {
          const wait = remaining();
          if (!wait) throw new Error("MEMORY_MAINTENANCE_STILL_RUNNING");
          await new Promise(resolve => setTimeout(resolve, Math.min(50, wait)));
        }
        await conversation.waitForQuiescent(roleId, remaining());
        await externalRuntimes.stopRole(roleId, "delete", remaining());
      } catch {
        throw new AppError(409, "ROLE_BUSY", "角色仍有在途工作，请稍后再删除", { roleId });
      }
      await conversation.disposeRole(roleId);
      await memoryRuntime?.disposeRole(roleId);
    },
    onDeletionFailed(roleId) {
      // 删除保护已释放，补发等待期间被拒绝的唤醒和待处理检查。
      memoryRuntime?.restoreRole(roleId);
      conversation.wakePendingWork(roleId);
    },
  };
}
