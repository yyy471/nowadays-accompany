import { randomUUID } from "node:crypto";
import type { ConversationToolContext } from "../../domain/conversation.js";
import { AppError } from "../../domain/errors.js";
import { pcActionId, type PcPermissionChange, type PcPermissionRecord } from "../../domain/pc-permission.js";
import type { BackendConfig } from "../../infra/backend-paths.js";
import { defaultPcWorkspace, preparePcWorkspace } from "../../infra/pc-workspace.js";
import { isDesktopAdminTurn } from "../../storage/conversation/admin-confirmation.js";
import type { AppStore } from "../../storage/core/app-store.js";
import { RoleActivityStore } from "../../storage/role/role-activity-store.js";
import type { RoleAccess } from "../role/role-access.js";

interface Dependencies {
  appStore: AppStore;
  roleAccess: RoleAccess;
  config: BackendConfig;
  now: () => Date;
}

type Turn = Pick<ConversationToolContext, "roleId" | "windowId" | "executionId">;
type PcRequest = Turn & Pick<ConversationToolContext, "taskId" | "toolCallId" | "signal" | "checkDispatch"> &
  { name: string; action: string; command?: string };
type PcExecution = { workspaceDir: string; signal: AbortSignal; check: () => void; inputClock: { last?: number; relist?: boolean } };
type PcHistory = PcPermissionRecord["history"][number];
type Session = Turn & {
  inputClock: PcExecution["inputClock"];
  stopped: boolean;
  denied: boolean;
  active: Pick<PcHistory, "name" | "action" | "startedAt"> & { roleId: string; displayName: string };
};
type Decision = {
  view: { requestId: string; roleId: string; displayName: string; command: string };
  decide: (approved: boolean) => void;
};

const disabled = () => new AppError(403, "PC_DISABLED", "此角色尚未启用电脑控制，或授权已变更。");
const stopped = () => new AppError(409, "PC_STOPPED", "本轮电脑控制已停止。");
const denied = () => new AppError(403, "PC_COMMAND_DENIED", "未批准命令行，本轮不再申请。");
const expired = () => new AppError(409, "PC_REQUEST_EXPIRED", "命令行授权请求已失效。");
const holdExpired = () => new AppError(409, "PC_HOLD_EXPIRED", "设置窗口已失效，请重新打开。");
const empty = (): PcPermissionRecord => ({
  revision: randomUUID(), enabled: false, commands: false, bound: false, workspace: null, history: [],
});

/** 整台电脑共享一个动作锁。角色授权只允许桌面宿主修改，不经普通 MCP 资源和角色绑定。 */
export class PcPermissions {
  private closed = false;
  private holdId: string | null = null;
  private holdUntil = 0;
  private pending: Decision | null = null;
  private running: { session: Session; controller: AbortController; revision: string } | null = null;
  private readonly sessions = new Map<string, Session>();
  private readonly activity: RoleActivityStore;

  constructor(private readonly deps: Dependencies) {
    this.activity = new RoleActivityStore(deps.appStore.db);
  }

  enabled(roleId: string): boolean {
    return !this.closed && this.deps.appStore.pcPermissions(roleId)?.enabled === true &&
      this.deps.appStore.getRoleIndex(roleId)?.initStatus === "ready";
  }

  private displayName(roleId: string) {
    return this.deps.roleAccess.withStore(roleId, ({ business }) => business.getRole(roleId).displayName);
  }

  view(roleId: string) {
    const displayName = this.displayName(roleId);
    const { appStore, config } = this.deps;
    let record = appStore.pcPermissions(roleId);
    if (!record) {
      // 首次读取建立独立修订。即使同 ID 导入，旧弹窗也不能给新的角色授权。
      record = empty();
      appStore.setPcPermissions(roleId, record);
    }
    return { ...record, roleId, displayName, workspace: record.workspace ?? defaultPcWorkspace(config, roleId),
      customWorkspace: record.workspace !== null };
  }

  configure(roleId: string, change: PcPermissionChange) {
    if (this.closed) throw stopped();
    const { appStore, roleAccess, config } = this.deps;
    roleAccess.requireReady(roleId);
    const record = appStore.pcPermissions(roleId);
    if (!record || change.expectedRevision !== record.revision) {
      throw new AppError(409, "PC_REVISION_CONFLICT", "电脑控制设置已变更，请刷新。");
    }
    if ((change.action === "enable" || change.action === "allow_commands" || change.action === "set_workspace") &&
        (!change.holdId || this.currentHold() !== change.holdId)) throw holdExpired();
    const next = { ...record, revision: randomUUID() };
    switch (change.action) {
      case "enable":
        preparePcWorkspace(config, roleId, record.workspace);
        next.bound = next.enabled = true;
        break;
      case "allow_commands":
        if (!record.enabled) throw disabled();
        next.commands = true;
        break;
      case "set_workspace": {
        if (!record.bound) throw disabled();
        const directory = preparePcWorkspace(config, roleId, change.workspace);
        next.workspace = change.workspace === null ? null : directory;
        break;
      }
      case "disable": next.enabled = next.commands = false; break;
      case "disable_commands": next.commands = false; break;
      case "unbind": Object.assign(next, empty(), { history: record.history }); break;
    }
    // 撤权立即换修订号。被中断的动作不能再写回旧授权，在这里仅保留一次脱敏记录。
    const current = this.running?.session;
    if (current && current.roleId === roleId && this.running?.revision === record.revision) {
      const { name, action, startedAt } = current.active;
      next.history = [{ name, action, startedAt, status: "cancelled", finishedAt: this.deps.now().toISOString() },
        ...record.history.slice(0, 19)];
    }
    appStore.setPcPermissions(roleId, next);
    // 设置已经落地，即使桌面端没收到响应或之后无法解锁，也不能复用这次弹窗。
    if ("holdId" in change) this.holdId = null;
    this.interrupt(roleId);
    return this.view(roleId);
  }

  private requireIdle() {
    if (this.closed) throw stopped();
    if (this.currentHold() || this.running) throw new AppError(409, "PC_BUSY", "电脑正被操作或正在确认授权，请稍后再试。");
  }

  private currentHold() {
    return this.holdId && this.deps.now().getTime() < this.holdUntil ? this.holdId : null;
  }

  /** 原生设置弹窗期间禁止模拟输入。命令行的首次确认由正在等待的动作持有同一把锁。 */
  hold() {
    this.requireIdle();
    this.holdId = randomUUID();
    // 宿主拿不到响应或释放失败时允许恢复。已过期的弹窗即使仍显示也不能提交授权。
    this.holdUntil = this.deps.now().getTime() + 5 * 60_000;
    return { holdId: this.holdId };
  }

  release(holdId: string) {
    if (this.holdId && this.holdId !== holdId) throw holdExpired();
    this.holdId = null;
    return { released: true };
  }

  private desktopTurn(turn: Turn) {
    return this.deps.roleAccess.withStore(turn.roleId, ({ business }) => isDesktopAdminTurn(business.db, turn));
  }

  status() {
    let active: Session["active"] | null = null;
    // 两步操作之间也接受紧急停止，直到原直聊轮结束。会话不保存回调、信号或命令。
    for (const [id, session] of this.sessions) {
      try {
        if (!this.deps.appStore.getRoleIndex(session.roleId) || !this.desktopTurn(session)) {
          if (this.running?.session === session) this.interrupt(session.roleId);
          this.sessions.delete(id);
          continue;
        }
        if (this.activity.get(session.roleId).state !== "active") this.interrupt(session.roleId);
      } catch {
        // 角色库临时不可用时停止动作并保留停止标志。
        this.interrupt(session.roleId);
        continue;
      }
      if (!session.stopped) active = session.active;
    }
    return { active, pending: this.pending?.view ?? null };
  }

  private interrupt(roleId?: string) {
    for (const session of this.sessions.values()) {
      if (!roleId || roleId === session.roleId) session.stopped = true;
    }
    if (this.running?.session.stopped) this.running.controller.abort(stopped());
  }

  stop() {
    this.holdId = null;
    this.interrupt();
    return this.status();
  }

  close() {
    this.closed = true;
    this.interrupt();
    this.sessions.clear();
    this.holdId = null;
  }

  decide(requestId: string, approved: boolean) {
    if (!this.pending || requestId !== this.pending.view.requestId) throw expired();
    this.pending.decide(approved);
    return this.status();
  }

  private confirmCommand(session: Session, command: string, signal: AbortSignal, grant: () => void) {
    const { roleId, displayName } = session.active;
    const timeout = 90_000;
    const deadline = this.deps.now().getTime() + timeout;
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.pending = null;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
      };
      const cancel = () => { cleanup(); reject(stopped()); };
      const refuse = () => { cleanup(); session.denied = true; reject(denied()); };
      const timer = setTimeout(refuse, timeout).unref();
      signal.addEventListener("abort", cancel, { once: true });
      this.pending = {
        view: { requestId: randomUUID(), roleId, displayName, command },
        decide: approved => {
          if (this.deps.now().getTime() >= deadline) { refuse(); throw expired(); }
          // 原生弹窗上的点击属于用户决策。旧窗口坐标作废，下一步重新列举窗口获取输入基准。
          session.inputClock = { relist: true };
          if (!approved) return refuse();
          cleanup();
          try { grant(); resolve(); }
          catch (error) { reject(error); throw expired(); }
        },
      };
    });
  }

  async run<T>(input: PcRequest, execute: (context: PcExecution) => Promise<T>): Promise<T> {
    this.requireIdle();
    const { roleId, windowId, executionId, name, action, command } = input;
    const { appStore, config, now } = this.deps;
    const isCommand = name === "pc_command" || command !== undefined;
    if (!pcActionId.safeParse(name).success || !pcActionId.safeParse(action).success || (isCommand && !command?.trim())) {
      throw new AppError(400, "PC_ACTION_INVALID", "电脑控制动作参数无效。");
    }
    const record = appStore.pcPermissions(roleId);
    if (!record?.enabled) throw disabled();
    const requireTurn = () => {
      input.checkDispatch?.();
      if (this.activity.get(roleId).state !== "active") throw stopped();
      if (!this.desktopTurn(input)) throw new AppError(403, "PC_DESKTOP_ONLY", "仅限桌面端用户发起的直聊。");
    };
    input.signal.throwIfAborted();
    requireTurn();
    this.status();
    const sessionId = roleId + "/" + executionId;
    const previous = this.sessions.get(sessionId);
    if (previous?.stopped) throw stopped();
    if (isCommand && previous?.denied) throw denied();
    const startedAt = now().toISOString();
    const session: Session = {
      inputClock: previous?.inputClock ?? {},
      roleId, windowId, executionId, stopped: false, denied: previous?.denied ?? false,
      active: { roleId, displayName: this.displayName(roleId), name, action, startedAt },
    };
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, session);
    const controller = new AbortController();
    const signal = AbortSignal.any([input.signal, controller.signal]);
    const running = { session, controller, revision: record.revision };
    this.running = running;
    let status: PcHistory["status"] = "failed";
    try {
      const workspaceDir = preparePcWorkspace(config, roleId, record.workspace);
      const check = () => {
        signal.throwIfAborted();
        requireTurn();
        if (appStore.pcPermissions(roleId)?.revision !== record.revision ||
            preparePcWorkspace(config, roleId, record.workspace) !== workspaceDir) throw disabled();
      };
      if (command && !record.commands) {
        await this.confirmCommand(session, command, signal, () => {
          check();
          record.commands = true;
          record.revision = randomUUID();
          running.revision = record.revision;
          appStore.setPcPermissions(roleId, record);
        });
      }
      check();
      const result = await execute({ workspaceDir, signal, check, inputClock: session.inputClock });
      signal.throwIfAborted();
      status = "success";
      return result;
    } catch (error) {
      if (error instanceof AppError && error.code === "PC_USER_INPUT") session.stopped = true;
      if (signal.aborted || session.stopped) status = "cancelled";
      else if (error instanceof AppError && error.code === "PC_COMMAND_DENIED") status = "denied";
      throw error;
    } finally {
      this.running = null;
      // 不把正在退出的动作写回已撤权、解绑或重新导入的角色。
      if (!this.closed && appStore.pcPermissions(roleId)?.revision === record.revision) {
        record.history.unshift({ name, action, status, startedAt, finishedAt: now().toISOString() });
        record.history.length = Math.min(record.history.length, 20);
        appStore.setPcPermissions(roleId, record);
      }
    }
  }
}
