import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { applyRoleTransfer, exportRoleTransfer, preflightRoleTransfer } from "../../src/application/transfer/role-transfer.js";
import { createBackendApp, listen } from "../../src/bootstrap/app.js";
import { parseBackendConfig, rolePaths } from "../../src/bootstrap/config.js";
import { AppError } from "../../src/domain/errors.js";
import { MOBILE_SUBMISSION_PREFIX } from "../../src/domain/mobile.js";
import { createNativePc } from "../../src/infra/pc-native/index.js";

const options = { disableMemoryRuntime: true, disablePresetAssistant: true, desktopPc: true };
const noop = async () => true;
const command = { name: "pc_command", action: "run", command: "离线命令样例（不执行）" };

function fixture(t: TestContext, protectedHost = true) {
  const root = mkdtempSync(path.join(tmpdir(), "nowadays-pc-"));
  const config = { ...parseBackendConfig(["--app-root", path.join(root, "app"), "--port", "0"]),
    ...(protectedHost && { hostToken: randomUUID() }) };
  let now = Date.now();
  let app: ReturnType<typeof createBackendApp>;
  t.after(async () => {
    try { await app?.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 }); }
  });
  app = createBackendApp(config, { ...options, now: () => new Date(now) });
  const pc = app.services.pc!;
  const { roleId, defaultWindowId: windowId } = app.services.roles.createRole({
    displayName: "林夏", definition: { text: "普通角色" },
  });
  function change(action: "enable" | "allow_commands" | "set_workspace", workspace: string | null = null) {
    const { holdId } = pc.hold();
    const expectedRevision = pc.view(roleId).revision;
    try {
      return pc.configure(roleId, action === "set_workspace"
        ? { action, expectedRevision, holdId, workspace } : { action, expectedRevision, holdId });
    } finally { pc.release(holdId); }
  }
  function turn(origin: "desktop" | "mobile" | "autonomous" = "desktop") {
    const executionId = randomUUID();
    if (app.services.activity.view(roleId).state !== "active") app.services.activity.resume(roleId);
    app.roleAccess.withStore(roleId, ({ business: { db } }) => {
      db.prepare("UPDATE executions SET status='completed' WHERE status='running'").run();
      db.prepare(`INSERT INTO executions (execution_id,role_id,window_id,trigger_type,status,created_at,updated_at)
        VALUES(?,?,?,?,'running',datetime('now'),datetime('now'))`)
        .run(executionId, roleId, windowId, origin === "autonomous" ? "autonomous" : "user_message");
      db.prepare(`INSERT INTO messages(message_id,window_id,sender,content,source_platform,status,sequence,
        created_at,updated_at,claimed_by_execution_id,submission_id)
        VALUES(?,?,'user','离线样例','nowadays','completed',(SELECT coalesce(max(sequence),0)+1 FROM messages),
          datetime('now'),datetime('now'),?,?)`)
        .run(randomUUID(), windowId, executionId, origin === "mobile" ? MOBILE_SUBMISSION_PREFIX + randomUUID() : null);
    });
    return { roleId, windowId, executionId, signal: new AbortController().signal, taskId: null,
      name: "pc_files", action: "list" };
  }
  return { root, config, app, roleId, pc, turn, change, advance: (ms: number) => { now += ms; } };
}

test("电脑权限只接受本机宿主请求，开启必须在有效确认窗口内且修订一致", async t => {
  for (const protectedHost of [true, false]) {
    const { app, pc, roleId, config } = fixture(t, protectedHost);
    const base = "http://127.0.0.1:" + await listen(app.server, 0, "127.0.0.1") + "/v1/pc/";
    const role = "roles/" + roleId;
    assert.equal((await fetch(base + role)).status, protectedHost ? 401 : 404);
    if (!protectedHost) continue;
    const headers = { "x-nowadays-host-token": config.hostToken!, "content-type": "application/json" };
    const send = (route: string, body: unknown) => fetch(base + route, {
      method: route === role ? "PUT" : "POST", headers, body: JSON.stringify(body),
    });
    const initial = await (await fetch(base + role, { headers })).json() as ReturnType<typeof pc.view>;
    assert.equal(initial.displayName, "林夏");
    assert.equal(initial.bound, false);
    assert.equal(initial.workspace, path.join(config.dataRoot, "pc-workspaces", roleId));
    const enable = { expectedRevision: initial.revision, action: "enable" };
    assert.equal((await send(role, enable)).status, 400);
    assert.equal((await send(role, { ...enable, holdId: randomUUID() })).status, 409);
    const hold = await (await send("hold", {})).json() as { holdId: string };
    assert.equal((await send(role, { ...enable, ...hold, commands: true })).status, 400);
    const result = await (await send(role, { ...enable, ...hold })).json() as typeof initial;
    assert.ok(result.enabled && result.bound && !result.commands);
    assert.equal((await send(role, { ...enable, ...hold })).status, 409);
    assert.equal((await send("release", hold)).status, 200);
    assert.equal((await send(role, { ...hold, action: "allow_commands", expectedRevision: result.revision })).status, 409);
    assert.equal((await send(role, { action: "disable", expectedRevision: result.revision })).status, 200);
    assert.equal(pc.enabled(roleId), false);
  }
});

test("普通角色需真实本机用户轮，首次命令同屏互斥、拒绝不重复催促、授权按角色保存且日志不含内容", async t => {
  const { app, pc, roleId, turn, change } = fixture(t);
  await assert.rejects(pc.run(turn(), noop), { code: "PC_DISABLED" });
  change("enable");
  await assert.rejects(pc.run(turn("mobile"), noop), { code: "PC_DESKTOP_ONLY" });
  await assert.rejects(pc.run(turn("autonomous"), noop), { code: "PC_DESKTOP_ONLY" });
  const input = { ...turn(), ...command };
  let calls = 0;
  const execute = async () => ++calls;
  const request = pc.run(input, execute);
  const { requestId } = pc.status().pending!;
  assert.equal(pc.status().pending?.command, input.command);
  assert.equal(calls, 0);
  assert.throws(() => pc.hold(), { code: "PC_BUSY" });
  await assert.rejects(pc.run(input, execute), { code: "PC_BUSY" });
  assert.throws(() => pc.decide(randomUUID(), true), { code: "PC_REQUEST_EXPIRED" });
  pc.decide(requestId, false);
  await assert.rejects(request, { code: "PC_COMMAND_DENIED" });
  await assert.rejects(pc.run(input, execute), { code: "PC_COMMAND_DENIED" });
  assert.equal(pc.status().pending, null);
  assert.equal(pc.view(roleId).history[0]?.status, "denied");
  const approved = { ...turn(), ...command };
  const waiting = pc.run(approved, execute);
  pc.decide(pc.status().pending!.requestId, true);
  assert.equal(await waiting, 1);
  assert.equal(await pc.run({ ...turn(), ...command }, execute), 2);
  assert.equal(pc.status().pending, null);
  assert.ok(pc.view(roleId).commands);
  const other = app.services.roles.createRole({ displayName: "另一位", definition: { text: "普通角色" } });
  assert.equal(pc.enabled(other.roleId), false);
  assert.ok(!JSON.stringify(app.appStore.pcPermissions(roleId)).includes(command.command));
  const disabled = pc.configure(roleId, { action: "disable", expectedRevision: pc.view(roleId).revision });
  assert.ok(disabled.bound && !disabled.enabled && !disabled.commands);
  assert.equal(change("enable").commands, false);
});

test("原生命令决策会使旧窗口标识过期，重新列出窗口后仍可继续同轮工作", async t => {
  const { pc, turn, change } = fixture(t);
  change("enable");
  for (const approve of [false, true]) {
    const windows = { ...turn(), name: "pc_windows", action: "list" };
    const inputs: (number | undefined)[] = [];
    const native = createNativePc(async request => {
      inputs.push(request.expectedInput);
      return { input: inputs.length === 1 ? 30 : 60, data: [] };
    });
    const list = () => pc.run(windows, ctx => native.runNativePc("pc_windows", { action: "list" }, ctx));
    await list();
    const waiting = pc.run({ ...windows, ...command }, noop);
    pc.decide(pc.status().pending!.requestId, approve);
    if (approve) await waiting;
    else await assert.rejects(waiting, { code: "PC_COMMAND_DENIED" });
    await assert.rejects(pc.run(windows, ctx => native.runNativePc("pc_windows",
      { action: "inspect", windowId: "1:2:3:30" }, ctx)), { code: "PC_WINDOW_STALE" });
    await list();
    await list();
    assert.deepEqual(inputs, [undefined, undefined, 60]);
  }
});

test("命令待决复核派发状态，过期、撤权、暂停、取消及关机不保留授权", async t => {
  const { app, pc, roleId, turn, change, advance } = fixture(t);
  change("enable");
  let live = true;
  const stale = pc.run({ ...turn(), ...command, checkDispatch: () => { if (!live) throw new Error("STALE"); } }, noop);
  live = false;
  assert.throws(() => pc.decide(pc.status().pending!.requestId, true), { code: "PC_REQUEST_EXPIRED" });
  await assert.rejects(stale, /STALE/);
  const overdue = pc.run({ ...turn(), ...command }, noop);
  advance(91_000);
  assert.throws(() => pc.decide(pc.status().pending!.requestId, true), { code: "PC_REQUEST_EXPIRED" });
  await assert.rejects(overdue, { code: "PC_COMMAND_DENIED" });
  const controller = new AbortController();
  const aborted = pc.run({ ...turn(), ...command, signal: controller.signal }, noop);
  controller.abort();
  await assert.rejects(aborted, { code: "PC_STOPPED" });
  const revoked = pc.run({ ...turn(), ...command }, noop);
  const requestId = pc.status().pending!.requestId;
  pc.configure(roleId, { action: "disable_commands", expectedRevision: pc.view(roleId).revision });
  await assert.rejects(revoked, { code: "PC_STOPPED" });
  assert.throws(() => pc.decide(requestId, true), { code: "PC_REQUEST_EXPIRED" });
  const paused = pc.run({ ...turn(), ...command }, noop);
  app.services.activity.requestStop(roleId);
  assert.equal(pc.status().pending, null);
  await assert.rejects(paused, { code: "PC_STOPPED" });
  assert.equal(pc.view(roleId).commands, false);
  const closing = pc.run({ ...turn(), ...command }, noop);
  pc.close();
  await assert.rejects(closing, { code: "PC_STOPPED" });
  assert.equal(pc.status().pending, null);
});

test("关闭权限时中断记录仅保留一次，解绑保留已有操作历史，授权弹窗不能复用", async t => {
  const { pc, turn, roleId } = fixture(t);
  const { holdId } = pc.hold();
  const view = pc.configure(roleId, { action: "enable", holdId, expectedRevision: pc.view(roleId).revision });
  assert.throws(() => pc.configure(roleId, { action: "allow_commands", holdId, expectedRevision: view.revision }),
    { code: "PC_HOLD_EXPIRED" });
  const running = pc.run({ ...turn(), ...command }, noop);
  const disabled = pc.configure(roleId, { action: "disable", expectedRevision: view.revision });
  await assert.rejects(running, { code: "PC_STOPPED" });
  const result = pc.configure(roleId, { action: "unbind", expectedRevision: disabled.revision });
  assert.equal(result.history.length, 1);
  assert.equal(result.history[0]?.status, "cancelled");
  assert.equal(result.bound, false);
  assert.equal(result.commands, false);
});

test("设置弹窗和运行互斥，紧急停止覆盖运行中及同一轮的动作空档，下一轮可继续", async t => {
  const { pc, turn, change, roleId } = fixture(t);
  change("enable");
  const input = turn();
  await pc.run(input, async ({ inputClock }) => { inputClock.last = 123; });
  await pc.run(input, async ({ inputClock }) => { assert.equal(inputClock.last, 123); });
  const { holdId } = pc.hold();
  await assert.rejects(pc.run(input, noop), { code: "PC_BUSY" });
  pc.release(holdId);
  const running = pc.run(input, ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  assert.equal(pc.status().active?.roleId, roleId);
  assert.equal(pc.stop().active, null);
  await assert.rejects(running, { code: "PC_STOPPED" });
  await assert.rejects(pc.run(input, noop), { code: "PC_STOPPED" });
  assert.equal(pc.view(roleId).history[0]?.status, "cancelled");
  const next = turn();
  assert.equal(await pc.run(next, noop), true);
  assert.equal(pc.status().active?.action, next.action);
  pc.stop();
  await assert.rejects(pc.run(next, noop), { code: "PC_STOPPED" });
  const last = turn();
  for (let i = 0; i < 22; i++) await pc.run(last, noop);
  assert.equal(pc.view(roleId).history.length, 20);
});

test("丢失的弹窗锁可以恢复，旧弹窗不能授权或释放新锁，用户动鼠标后本轮不再重试", async t => {
  const { pc, roleId, advance, change, turn } = fixture(t);
  const enable = { action: "enable" as const, expectedRevision: pc.view(roleId).revision };
  const lost = pc.hold();
  advance(301_000);
  assert.throws(() => pc.configure(roleId, { ...enable, ...lost }), { code: "PC_HOLD_EXPIRED" });
  const newer = pc.hold();
  assert.throws(() => pc.release(lost.holdId), { code: "PC_HOLD_EXPIRED" });
  pc.stop();
  assert.throws(() => pc.configure(roleId, { ...enable, ...newer }), { code: "PC_HOLD_EXPIRED" });
  change("enable");
  const input = turn();
  await assert.rejects(pc.run(input, async () => { throw new AppError(409, "PC_USER_INPUT", "用户接管"); }),
    { code: "PC_USER_INPUT" });
  assert.equal(pc.status().active, null);
  assert.equal(pc.view(roleId).history[0]?.status, "cancelled");
  await assert.rejects(pc.run(input, noop), { code: "PC_STOPPED" });
  change("allow_commands");
  await assert.rejects(pc.run({ ...turn(), ...command }, async () => {
    throw new AppError(409, "PC_COMMAND_FAILED", "非零退出码");
  }), { code: "PC_COMMAND_FAILED" });
  assert.equal(pc.view(roleId).history[0]?.status, "failed");
});

test("目录限制与运行前复核，删除角色不再保留授权，用户目录不删除", async t => {
  const { app, config, pc, root, roleId, turn, change } = fixture(t);
  const original = change("enable");
  for (const location of [root, config.appRoot, config.dataRoot, "relative", path.join(root, "missing")]) {
    assert.throws(() => change("set_workspace", location), { code: "PC_WORKSPACE_INVALID" });
  }
  const selected = path.join(root, "custom");
  mkdirSync(selected);
  const custom = change("set_workspace", selected);
  assert.ok(custom.customWorkspace);
  assert.equal(await pc.run(turn(), async ctx => ctx.workspaceDir), custom.workspace);
  rmSync(selected, { recursive: true });
  symlinkSync(config.dataRoot, selected, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(pc.run(turn(), noop), { code: "PC_WORKSPACE_INVALID" });
  assert.equal(change("set_workspace").workspace, original.workspace);
  const bound = change("allow_commands");
  const unbound = pc.configure(roleId, { action: "unbind", expectedRevision: bound.revision });
  assert.ok(!unbound.bound && !unbound.enabled && !unbound.commands && !unbound.customWorkspace);
  change("enable");
  app.appStore.deleteRole(roleId);
  assert.equal(app.appStore.pcPermissions(roleId), null);
  assert.equal(existsSync(original.workspace), true);
});

test("重启保留本机授权，迁移不打包授权，发布同 ID 时间线重置授权和旧弹窗", async t => {
  const { app, roleId, change, config, root } = fixture(t);
  change("enable");
  const grant = change("allow_commands");
  await app.close();
  const baseline = path.join(root, "baseline.json");
  const ahead = path.join(root, "ahead.json");
  exportRoleTransfer(config, roleId, baseline);
  assert.ok(!readFileSync(baseline, "utf8").includes(grant.revision));
  const other = parseBackendConfig(["--app-root", path.join(root, "second"), "--port", "0"]);
  applyRoleTransfer(other, baseline, preflightRoleTransfer(other, baseline).token);
  writeFileSync(path.join(rolePaths(other.dataRoot, roleId).workspaceDir, "new.txt"), "更新的时间线");
  exportRoleTransfer(other, roleId, ahead);
  const cli = createBackendApp(config, { ...options, desktopPc: false });
  try { assert.equal(cli.services.pc, undefined); }
  finally { await cli.close(); }
  const reopened = createBackendApp(config, options);
  try { assert.ok(reopened.services.pc!.view(roleId).commands); }
  finally { await reopened.close(); }
  assert.equal(applyRoleTransfer(config, ahead, preflightRoleTransfer(config, ahead).token).outcome, "published");
  const imported = createBackendApp(config, options);
  try {
    const current = imported.services.pc!.view(roleId);
    assert.ok(!current.enabled && !current.commands && !current.bound);
    assert.notEqual(current.revision, grant.revision);
  } finally { await imported.close(); }
});
