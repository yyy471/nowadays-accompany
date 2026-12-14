import { randomUUID } from "node:crypto";
import { isAdminSeat } from "../../domain/admin-seat.js";
import { AppError, PiAdminSeatRequiredError } from "../../domain/errors.js";
import { validOfficialSource } from "../../skills/official-skill.js";
import type { AppStore } from "../../storage/core/app-store.js";
import { ConversationStore } from "../../storage/conversation/conversation-store.js";
import { taskToolResources } from "../resources/task-tool-resources.js";
import type { RoleAccess } from "../role/role-access.js";
import type { AutonomyService } from "./autonomy-service.js";
import { readToolOutcome, settleToolCall } from "./tool-dispatcher.js";
import { captureToolImages } from "./tool-image-receipt.js";

export type EngineeringToolJob = { purpose?: "build" | "review" | "revise"; jobId: string; roleId: string; taskId: string; executionId: string; cwd: string; autonomous: boolean };
type Outcome = { status: "failed" | "unknown" | "success"; result: unknown };
type Dispatch = (start: () => string) => Promise<Outcome>;
const unavailableMcp = () => new AppError(502, "PI_MCP_UNAVAILABLE", "外部 MCP 无法连接");

/** 工程服务只持有下列操作，角色授权、幂等和计量留在宿主。 */
export function createEngineeringToolHost(app: AppStore, access: RoleAccess, autonomy: AutonomyService,
  onSettled: (roleId: string, taskId: string) => void) {
  function resourcesFor(job: EngineeringToolJob) {
    if (!isAdminSeat(access.requireReady(job.roleId).builtinKey)) throw new PiAdminSeatRequiredError();
    if (job.purpose === "review") return [];
    return access.withStore(job.roleId, ({ business }) => {
      const retained = new Set(business.listResourceContinuations(job.roleId, job.taskId).filter(r => !r.endedAt).map(r => r.resourceId));
      const selected = taskToolResources(app, business.listRoleBindings(job.roleId), retained);
      for (const { resourceId } of selected) {
        if (!retained.has(resourceId)) business.grantResourceContinuation({ roleId: job.roleId, taskId: job.taskId, resourceId });
      }
      return selected;
    });
  }

  // 预留可以跨越握手等待。只有真正派发才计次，已派发的晚到回执始终结算到原调用。
  async function record(job: EngineeringToolJob, name: string, args: Record<string, unknown>, wireCallId: string | undefined,
    check: () => void, onDispatch: () => void, run: Dispatch): Promise<Outcome> {
    const { roleId, taskId, executionId, jobId, autonomous } = job;
    // 旧版工程客户端未传调用号时沿用单次调用。新版重试按原工程和原调用号复用，参数变化由仓库拒绝。
    const stepKey = jobId + ":" + (wireCallId === undefined ? randomUUID() : "pi:" + wireCallId);
    const { toolCall, duplicate } = access.withStore(roleId, ({ business }) => business.beginToolCall({
      roleId, taskId, executionId, stepKey, toolName: name, args,
    }));
    const callId = toolCall.toolCallId;
    if (duplicate) {
      const previous = access.withStore(roleId, ({ business }) => readToolOutcome(business, roleId, callId));
      return previous ? { status: previous.status, result: previous.adaptedResult } :
        { status: "unknown", result: { code: "TOOL_OUTCOME_PENDING" } };
    }
    let dispatched = false;
    let reserved = false;
    let counted = false;
    let outcome: Outcome = { status: "failed", result: { code: "PI_MCP_UNAVAILABLE" } };
    try {
      if (autonomous) {
        autonomy.reserveToolPoint(roleId, callId);
        reserved = true;
      }
      outcome = await run(() => {
        check();
        access.withStore(roleId, ({ business }) => business.markToolCallRunning(roleId, callId));
        if (reserved) counted = autonomy.commitToolReservation(roleId, callId).counted;
        dispatched = true;
        onDispatch();
        return callId;
      });
    } catch (error) {
      if (!dispatched) {
        try { check(); } catch (revoked) { error = revoked; }
        const failure = error instanceof AppError ? error : unavailableMcp();
        outcome = { status: "failed", result: { code: failure.code } };
        throw failure;
      }
      outcome = { status: "unknown", result: { code: "MCP_TOOL_OUTCOME_UNKNOWN" } };
    } finally {
      if (reserved && !dispatched) autonomy.releaseToolReservation(roleId, callId);
      access.withStore(roleId, ({ business }) => settleToolCall(business, new ConversationStore(business.db, roleId), {
        roleId, taskId, executionId, windowId: null, toolCallId: callId, purpose: autonomous ? "autonomous" : "user_chat",
        outcome: { status: outcome.status, adaptedResult: outcome.result }, counted, committed: dispatched,
      }, new Date().toISOString()));
      onSettled(roleId, taskId);
    }
    return outcome;
  }

  return {
    resourcesFor, record,
    captureImages: (roleId: string, response: unknown) =>
      captureToolImages(access.withStore(roleId, storage => storage.paths), response),
    getResource: (id: string) => app.getResource(id),
    validSkill: (id: string, directory: string, file?: string) => validOfficialSource(app, id, directory, file),
    taskOpen: (roleId: string, taskId: string) =>
      access.withStore(roleId, ({ business }) => business.isTaskOpen(roleId, taskId)),
  };
}

export type EngineeringToolHost = ReturnType<typeof createEngineeringToolHost>;
