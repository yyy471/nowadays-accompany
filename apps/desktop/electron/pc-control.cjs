"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

// 只将固定名称交给状态条和操作记录，命令、输入内容、文件路径留在主进程。
const operations = {
  pc_files: { list: "列出文件", search: "搜索文件", info: "查看文件信息", read: "读取文件", write: "写入文件",
    copy: "复制文件", move: "移动文件", mkdir: "创建文件夹", recycle: "移入回收站" },
  pc_system: { summary: "查看系统信息", disks: "查看磁盘", processes: "查看进程" },
  pc_apps: { list: "查看应用", open: "打开应用", close: "关闭应用" },
  pc_windows: { list: "查看窗口", focus: "切换窗口", inspect: "查看窗口内容" },
  pc_interact: { click: "点击", double_click: "双击", right_click: "右键点击", move: "移动鼠标",
    scroll: "滚动", type: "输入文字", press: "按键" },
  pc_command: { powershell: "执行 PowerShell 命令", cmd: "执行 CMD 命令" }
};

function operation({ name, action }) {
  if (name === "pc_screenshot") return "截取窗口";
  return Object.hasOwn(operations, name) && Object.hasOwn(operations[name], action)
    ? operations[name][action] : "操作电脑";
}

const controls = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const displayName = role => String(role.displayName || role.roleId).replace(controls, " ").slice(0, 64);
const actions = new Set(["get", "enable", "disable", "allow_commands", "disable_commands",
  "choose_workspace", "reset_workspace", "open_workspace", "unbind"]);

function publicView(view) {
  return {
    bound: view.bound, enabled: view.enabled, commands: view.commands, revision: view.revision,
    folder: view.customWorkspace ? path.basename(view.workspace) : null,
    history: view.history.map(entry => ({
      label: operation(entry), startedAt: entry.startedAt, status: entry.status
    }))
  };
}

function warning(role, commands, command, signal) {
  const subject = "「" + displayName(role) + "」 (" + role.roleId + ")";
  const text = commands
    ? "角色可用你的系统权限运行 PowerShell 和 CMD，修改工作目录外的文件、程序或系统设置。命令及结果可能发送给所用模型。"
    : "角色可截取窗口、模拟键鼠、操作应用和文件。工作目录只是默认位置，操作范围可能超出该目录。截图和文件内容可能发送给所用模型。命令行执行需另行开启。";
  const first = command == null ? "" : "\n\n本次请求的命令\n" +
    String(command).replace(controls, c => c === "\n" ? c : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return {
    type: "warning", title: "Nowadays · 电脑助手", signal,
    message: "为" + subject + "开启" + (commands ? "命令行执行" : "电脑控制") + "？",
    detail: text + "\n开启后将持续生效，不再逐次询问。可在角色的 MCP 设置中关闭。" + first,
    buttons: ["取消", commands ? "开启命令行执行" : "开启电脑控制"],
    defaultId: 0, cancelId: 0, noLink: true
  };
}

class PcError extends Error {}

function createPcControl({ window, dialog, shell, trusted, reveal, getBase, headers, indicator, request = fetch }) {
  let closed = false;
  let timer;
  let stopping;
  let pending;
  let hold;
  let confirming;
  let sequence = 0;

  async function call(base, route, method = "GET", body) {
    if (!base) throw new PcError("请先连接本机服务。");
    const response = await request(base + "/v1/pc/" + route, {
      method, redirect: "error", signal: AbortSignal.timeout(4000),
      headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
      body: body && JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw new PcError(data?.error?.message || "电脑助手暂时不可用。");
    return data;
  }

  // 授权对话框与模拟输入共用后端互斥锁。弹窗关闭后只提交原角色、原版本的决定。
  async function withHold(base, run) {
    const { holdId } = await call(base, "hold", "POST", {});
    const release = () => call(base, "release", "POST", { holdId });
    let releasing;
    const current = hold = {
      abort: new AbortController(),
      release: () => releasing ??= release().catch(release)
    };
    try {
      if (closed) throw new PcError("桌面正在退出。");
      return await run(holdId, current.abort.signal);
    } finally {
      if (hold === current) hold = undefined;
      // PUT 成功时服务已消费这把锁，后续解锁失败不能覆盖保存结果。
      await current.release().catch(() => {});
    }
  }

  async function configure(event, roleId, action, revision) {
    if (!trusted(event) || closed || !actions.has(action) ||
        typeof roleId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(roleId)) {
      throw new Error("DESK_PC_DENIED");
    }
    const base = getBase();
    if (!base) return { ok: false, message: "电脑助手需要连接由桌面端管理的本机服务。" };
    const version = sequence;
    const route = "roles/" + roleId;
    try {
      const role = await call(base, route);
      const done = view => ({ ok: true, view: publicView(view) });
      if (action === "get") return done(role);
      if (typeof revision !== "string" || revision !== role.revision) {
        throw new PcError("电脑助手设置已变化，请重新读取。");
      }
      if (action === "open_workspace") {
        if (!role.bound || !path.isAbsolute(role.workspace)) throw new PcError("工作目录不可用。");
        const stat = await fs.lstat(role.workspace);
        if (!stat.isDirectory() || stat.isSymbolicLink() || await shell.openPath(role.workspace)) {
          throw new PcError("无法打开工作目录。");
        }
        return done(role);
      }
      const put = body => call(base, route, "PUT", { expectedRevision: revision, ...body }).then(done);
      if (["disable", "disable_commands", "unbind"].includes(action)) return await put({ action });
      return await withHold(base, async (holdId, signal) => {
        const valid = () => !closed && version === sequence && !signal.aborted && base === getBase() && trusted(event);
        if (!valid()) return done(role);
        if (action === "choose_workspace" || action === "reset_workspace") {
          let workspace = null;
          if (action === "choose_workspace") {
            const result = await dialog.showOpenDialog(window, {
              title: "为「" + displayName(role) + "」选择电脑助手工作目录",
              properties: ["openDirectory", "createDirectory"]
            });
            if (result.canceled || !result.filePaths[0]) return done(role);
            workspace = result.filePaths[0];
          }
          return valid() ? put({ action: "set_workspace", workspace, holdId }) : done(role);
        }
        const options = warning(role, action === "allow_commands", null, signal);
        const { response } = await dialog.showMessageBox(window, options);
        return response === 1 && valid() ? put({ action, holdId }) : done(role);
      });
    } catch (error) {
      return { ok: false, message: error instanceof PcError ? error.message : "电脑助手暂时不可用，请稍后重试。" };
    }
  }

  // 首次命令已在后端占有互斥锁。确认只匹配这一条请求，超时、停止或退出立即作废。
  async function confirmCommand(base, role, signal) {
    let approved = false;
    try {
      reveal();
      const options = warning(role, true, role.command, signal);
      approved = (await dialog.showMessageBox(window, options)).response === 1;
    } catch {
      // 本机对话框不可用时按拒绝处理。
    }
    if (!closed && !signal.aborted && getBase() === base) {
      await call(base, "decision", "POST", { requestId: role.requestId, approved });
    }
  }

  function showStatus(base, { active, pending: next }) {
    if (pending && (next?.requestId !== pending.id || base !== pending.base)) {
      pending.abort.abort();
      pending = undefined;
    }
    const role = next || active;
    indicator.show(role ? {
      name: displayName(role), action: next ? "等待命令行确认" : operation(active)
    } : null);
    if (next && !pending && !confirming) {
      pending = { id: next.requestId, base, abort: new AbortController() };
      confirming = confirmCommand(base, next, pending.abort.signal)
        .catch(() => {}).finally(() => { confirming = undefined; });
    }
  }

  async function poll() {
    if (closed) return;
    const base = getBase();
    const version = sequence;
    try {
      if (base && !stopping) {
        const status = await call(base, "status");
        if (!closed && version === sequence && base === getBase()) showStatus(base, status);
      }
    } catch {
      // 保留已有的停止入口，等待本地服务恢复。
    } finally {
      if (!closed) timer = setTimeout(poll, 750);
    }
  }

  function stop() {
    if (stopping) return stopping;
    ++sequence;
    hold?.abort.abort();
    pending?.abort.abort();
    const base = getBase();
    if (!base) return Promise.resolve();
    stopping = call(base, "stop", "POST", {}).then(status => {
      if (!closed) showStatus(base, status);
    }).catch(() => {
      if (!closed) indicator.show({ name: "停止失败", action: "请重试" });
    }).finally(() => { stopping = undefined; });
    return stopping;
  }

  async function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    indicator.dispose();
    await Promise.allSettled([stop(), hold?.release()]);
  }

  return { configure, start: poll, stop, dispose };
}

module.exports = { createPcControl };
