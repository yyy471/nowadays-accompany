"use strict";

/**
 * H4（仅 E2E）：真实桌面启动成功后，本地测试后端暂时掉线，用户主动重试后恢复。
 * 同时独立覆盖 H2：前台 /state 与外观不再每 5s 成对轮询，改由 /v1/feed-events 去抖补读。
 *
 * 夹具只存在于本测试文件内的离线 HTTP 服务，通过 NOWADAYS_BACKEND_URL 交给现有
 * 桌面壳；生产代码不暴露任何测试 API，也不注入可见的假内容。测试全程只连接
 * 127.0.0.1，不访问外部网络。
 */
const assert = require("node:assert/strict");
const http = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { withDesktop, until } = require("../helpers/live-desktop.cjs");

const ROLE_ID = "role-recovery";
const ROLE_NAME = "回线测试角色";

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

/** 最小本地后端：启动健康检查、角色列表/详情/状态与设置页目录读取。 */
function startFakeBackend() {
  // feedStreams 捕获 /v1/feed-events 的 SSE 响应；测试据此推送 change 并在掉线/收尾时关闭。
  const state = {
    online: true, server: null, base: "", offlineHits: 0, served: 0,
    stateGets: 0, appearanceGets: 0, detailGets: 0, activity: "stopped",
    feedSeq: 0, feedConnections: 0, feedStreams: new Set()
  };
  // 按生产事件形状 { seq, topic, roleId?, at } 批量写入；同一批共用前端的 250ms 去抖窗口。
  state.emitFeed = (items) => {
    let chunk = "";
    for (const item of items) {
      state.feedSeq += 1;
      const event = {
        seq: state.feedSeq,
        topic: item.topic,
        ...(item.roleId === undefined ? {} : { roleId: item.roleId }),
        at: new Date().toISOString()
      };
      chunk += `id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`;
    }
    for (const stream of state.feedStreams) {
      if (stream.destroyed || stream.writableEnded) { state.feedStreams.delete(stream); continue; }
      try { stream.write(chunk); } catch { state.feedStreams.delete(stream); }
    }
  };
  state.closeFeedStreams = () => {
    for (const stream of state.feedStreams) {
      try { stream.end(); } catch { /* 已断开 */ }
    }
    state.feedStreams.clear();
  };
  const server = http.createServer((req, res) => {
    if (!state.online) {
      state.offlineHits += 1;
      // 模拟服务不可达：直接断开连接，主进程代理会转换为 BACKEND_OFFLINE。
      req.socket.destroy();
      return;
    }
    state.served += 1;
    const { pathname } = new URL(req.url || "/", "http://127.0.0.1");
    // 前台状态流：先发 ready（首次连接不会触发补读），保持连接供测试主动推送 change。
    if (req.method === "GET" && pathname === "/v1/feed-events") {
      state.feedConnections++;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive"
      });
      res.write("retry: 1000\n\n");
      const ready = () => {
        res.write(`event: ready\ndata: ${JSON.stringify({ seq: state.feedSeq })}\n\n`);
        state.feedStreams.add(res);
      };
      if (state.holdReady) { state.holdReady = false; state.sendReady = ready; }
      else ready();
      const detach = () => state.feedStreams.delete(res);
      res.on("close", detach);
      res.on("error", detach);
      return undefined;
    }
    if (req.method === "GET" && pathname === "/v1/health") {
      return json(res, 200, { status: "ok" });
    }
    // 桌面壳常驻的实时流：保持连接并给出空快照。
    if (req.method === "GET" && (pathname === "/v1/extension-events" || pathname.endsWith("/share-events"))) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive"
      });
      if (pathname === "/v1/extension-events") res.write("event: snapshot\ndata: []\n\n");
      return;
    }
    if (req.method === "GET" && pathname === "/v1/roles") {
      return json(res, 200, {
        items: [{
          roleId: ROLE_ID,
          displayName: ROLE_NAME,
          status: "ready",
          initError: null,
          defaultWindowId: null,
          isBuiltin: false
        }]
      });
    }
    if (req.method === "GET" && pathname === "/v1/activities") {
      const activity = state.activity;
      const send = () => json(res, 200, {
        items: [{ roleId: ROLE_ID, state: activity, running: false, initStatus: "ready" }]
      });
      if (state.holdActivity) { state.holdActivity = false; state.releaseActivity = send; return; }
      return send();
    }
    if (req.method === "GET" && pathname === `/v1/roles/${ROLE_ID}`) {
      state.detailGets++;
      return json(res, 200, {
        roleId: ROLE_ID,
        displayName: ROLE_NAME,
        definitionRevision: 1,
        definition: { text: "", payload: {} }
      });
    }
    if (req.method === "GET" && pathname === `/v1/roles/${ROLE_ID}/state`) {
      state.stateGets += 1;
      return json(res, 200, { state: {}, stateVersion: 1, updatedAt: new Date(0).toISOString() });
    }
    if (req.method === "GET" && pathname === `/v1/roles/${ROLE_ID}/appearance/outfits`) {
      state.appearanceGets += 1;
      return json(res, 200, { items: [] });
    }
    if (req.method === "GET" && pathname === `/v1/roles/${ROLE_ID}/bindings`) {
      return json(res, 200, { items: [] });
    }
    if (req.method === "GET" && ["/v1/resources", "/v1/voice-services", "/v1/image-services"].includes(pathname)) {
      return json(res, 200, { items: [] });
    }
    return json(res, 404, { error: { code: "NOT_FOUND", message: "测试夹具未实现该接口" } });
  });
  state.server = server;
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    state.base = `http://127.0.0.1:${server.address().port}`;
    resolve(state);
  }));
}

async function openMenu(ev, wait, label) {
  await wait(`(() => {
    const trigger = document.querySelector('.ui-page-dock .ui-menu-trigger');
    if (!trigger) return false;
    if (trigger.getAttribute('aria-expanded') !== 'true') { trigger.click(); return false; }
    return true;
  })()`, `打开菜单 ${label}`);
  await wait(`(() => {
    const item = [...document.querySelectorAll('.ui-menu-panel:not([inert]) .ui-menu-item')]
      .find(button => button.textContent.trim() === ${JSON.stringify(label)});
    if (!item) return false;
    item.click();
    return true;
  })()`, `选择菜单 ${label}`);
}

// 设置 → 角色状态在活动读取失败时展示的中文错误。
const STATUS_FAILED = "[...document.querySelectorAll('.config-status-page [role=alert]')].some(node => node.textContent.includes('状态获取失败'))";

/** 恢复后由用户点击「刷新状态」重试；如遇代理复用旧连接，做有限次重复点击。 */
async function retryUntilRecovered(ev) {
  const deadline = Date.now() + 15000;
  do {
    await ev("window.dispatchEvent(new Event('focus'))");
    await ev("document.querySelector('.config-status-refresh')?.click()");
    if (!(await ev(STATUS_FAILED))) return;
    await new Promise(resolve => setTimeout(resolve, 400));
  } while (Date.now() < deadline);
  throw new Error("后端恢复后重试仍未清掉状态获取失败");
}

async function run() {
  const fake = await startFakeBackend();
  try {
    await withDesktop(fake.base, async ({ cmd, ev, wait }) => {
      // 并发运行时窗口可能互相遮挡；显式模拟前台焦点，保证可见性驱动的健康检查与事件流真实运行。
      await cmd("Emulation.setFocusEmulationEnabled", { enabled: true });
      // 1. 真实启动成功：封面移除、工作区挂载、角色与连接状态就绪。
      await wait("!document.querySelector('.boot-gate') && !!document.querySelector('.studio-shell')", "启动完成");
      await wait("document.querySelector('.studio-shell')?.dataset.page === 'home'", "进入主页");
      await wait(`[...document.querySelectorAll('.home-account h2')].some(node => node.textContent.includes(${JSON.stringify(ROLE_NAME)}))`, "角色资料已加载");
      await wait("document.querySelector('.studio-connection')?.dataset.state === 'online'", "服务已连接");

      // H2：前台 /state 与外观改由 /v1/feed-events 驱动，轮询只保留 30s 兜底。
      // 真实工作区在前台可见时才建立事件流并执行补读，先断言可见再开始取样。
      assert.equal(await ev("document.visibilityState === 'visible' && !document.hidden"), true, "H2 取样要求工作区前台可见");
      // 初始挂载若因窗口遮挡跳过事件流，这里用前台事件补一次连接；同时重置 30s 兜底计时。
      await ev("window.dispatchEvent(new Event('focus'))");
      await until(() => fake.feedStreams.size > 0, "H2 状态流已连接");
      // 启动阶段的角色列表/详情补读可能连续落两次，等计数连续两个窗口不变再取基线。
      let lastTotal = -1;
      let stableWindows = 0;
      for (let attempt = 0; attempt < 15; attempt += 1) {
        const total = fake.stateGets + fake.appearanceGets;
        if (total === lastTotal) {
          stableWindows += 1;
          if (stableWindows >= 2) break;
        } else {
          lastTotal = total;
          stableWindows = 0;
        }
        await delay(250);
      }
      const idle = { state: fake.stateGets, appearance: fake.appearanceGets };
      assert.equal(fake.detailGets, 0, "桌面无需读取完整人设");
      // 旧实现每 5s 成对补读 /state 与外观；H2 后普通空闲窗口内不应再出现这对重复请求。
      await delay(5_800);
      assert.equal(fake.stateGets, idle.state, "H2 空闲 5.5-6s 不应再出现旧的 5s /state 轮询");
      assert.equal(fake.appearanceGets, idle.appearance, "H2 空闲 5.5-6s 不应再出现旧的 5s 外观轮询");

      // 其它角色的状态主题与当前角色无关，不应触发任何补读。
      const beforeOtherRole = { state: fake.stateGets, appearance: fake.appearanceGets };
      fake.emitFeed([{ topic: "activity", roleId: "role-elsewhere" }]);
      await delay(600);
      assert.equal(fake.stateGets, beforeOtherRole.state, "H2 其它角色事件不应补读当前 /state");
      assert.equal(fake.appearanceGets, beforeOtherRole.appearance, "H2 其它角色事件不应补读当前外观");

      // 同一去抖窗口内的无关、当前角色与全局事件只合并成一次补读。
      const beforeCoalesced = { state: fake.stateGets, appearance: fake.appearanceGets };
      fake.activity = "active";
      fake.emitFeed([
        { topic: "activity", roleId: "role-elsewhere" },
        { topic: "role_activity", roleId: ROLE_ID },
        { topic: "memory" }
      ]);
      await until(
        () => fake.stateGets >= beforeCoalesced.state + 1 && fake.appearanceGets >= beforeCoalesced.appearance + 1,
        "H2 当前/全局状态事件触发补读"
      );
      await delay(700);
      assert.equal(fake.stateGets, beforeCoalesced.state + 1, "H2 同一批事件只合并成一次 /state 补读");
      assert.equal(fake.appearanceGets, beforeCoalesced.appearance + 1, "H2 同一批事件只合并成一次外观补读");
      await wait("document.querySelector('.home-activity-pill')?.dataset.activity === 'active'", "活动通知同步更新桌面状态");
      const beforeNavigation = fake.feedConnections;
      await openMenu(ev, wait, "动态");
      await wait("!!document.querySelector('#feed-title')", "首次载入动态");
      await ev("document.querySelector('.ui-page-dock .ui-dock-item').click()");
      await wait("!!document.querySelector('.home-activity-pill')", "返回桌面");
      assert.equal(fake.feedConnections, beforeNavigation, "切换动态与桌面应复用原事件流");
      fake.activity = "stopped";
      fake.emitFeed([{ topic: "role_activity", roleId: ROLE_ID }]);
      await wait("document.querySelector('.home-activity-pill')?.dataset.activity === 'stopped'", "切页后活动通知仍能更新");

      // 先恢复快照，再在 ready 到达前写入。断开期间的通知无法依赖 EventSource 重播。
      await ev("Object.defineProperty(document,'hidden',{value:true,configurable:true});document.dispatchEvent(new Event('visibilitychange'))");
      await until(() => fake.feedStreams.size === 0, "隐藏窗口关闭旧流");
      fake.activity = "active";
      fake.holdReady = true;
      await ev("delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))");
      await wait("document.querySelector('.home-activity-pill')?.dataset.activity === 'active'", "窗口恢复后补读错过的角色活动");
      await until(() => !!fake.sendReady, "重新订阅变更流");
      fake.holdActivity = true;
      fake.activity = "stopping";
      fake.emitFeed([{ topic: "role_activity", roleId: ROLE_ID }]);
      fake.sendReady();
      await until(() => !!fake.releaseActivity, "ready 序号变化后补读");
      await delay(120);
      const beforeStopped = fake.stateGets;
      fake.activity = "stopped";
      fake.emitFeed([{ topic: "role_activity", roleId: ROLE_ID }]);
      await until(() => fake.stateGets > beforeStopped, "旧活动请求期间收到了新变更");
      fake.releaseActivity();
      await wait("document.querySelector('.home-activity-pill')?.dataset.activity === 'stopped'", "旧活动读取后补读到最终停止状态");

      // 2. 启动后本地后端掉线：桌面保持，连接指示转为离线。
      fake.online = false;
      fake.closeFeedStreams();
      await ev("window.dispatchEvent(new Event('focus'))");
      await wait("document.querySelector('.studio-connection')?.dataset.state === 'offline'", "服务离线");
      assert.equal(await ev("!!document.querySelector('.boot-gate')"), false, "运行中掉线不应退回启动失败纸页");

      // 3. 用户打开设置 → 角色状态，离线刷新显示中文失败提示。
      await openMenu(ev, wait, "设置");
      await wait("document.querySelector('.studio-shell')?.dataset.page === 'settings'", "进入设置");
      await wait("!!document.querySelector('.config-tabs button[aria-label=\"角色管理\"]')", "设置分区标签");
      await ev("[...document.querySelectorAll('.config-tabs button')].find(button => button.getAttribute('aria-label') === '角色管理').click()");
      await wait("!!document.querySelector('.config-status-page')", "角色状态分区");
      await wait("!!document.querySelector('.config-status-refresh')", "刷新状态入口");
      await ev("document.querySelector('.config-status-refresh').click()");
      await wait(STATUS_FAILED, "离线时显示状态获取失败");

      // 4. 后端恢复，用户再次点击刷新作为重试，页面恢复状态。
      fake.online = true;
      await retryUntilRecovered(ev);
      await ev("window.dispatchEvent(new Event('focus'))");
      await wait("document.querySelector('.studio-connection')?.dataset.state === 'online'", "服务恢复在线");
      await wait(`!!document.querySelector('.config-status-poster[data-role="${ROLE_ID}"] .config-status-name')`, "角色状态卡片恢复");
      const recovered = await ev(`(() => {
        const card = document.querySelector('.config-status-poster[data-role="${ROLE_ID}"]');
        return {
          state: card?.dataset.state ?? null,
          name: card?.querySelector('.config-status-name')?.textContent ?? ''
        };
      })()`);
      assert.equal(recovered.name, ROLE_NAME, "恢复后仍显示同一角色");
      assert.equal(recovered.state, "stopped", "恢复后角色活动状态重新可读");
      assert.ok(fake.offlineHits > 0, "掉线期间确实有新请求被拒绝");
      console.log(JSON.stringify({
        event: "backend_recovery_verified",
        offlineHits: fake.offlineHits,
        served: fake.served,
        feedEvents: fake.feedSeq,
        stateGets: fake.stateGets,
        appearanceGets: fake.appearanceGets,
        recovered
      }));
    });
  } finally {
    fake.closeFeedStreams();
    fake.server.closeAllConnections?.();
    fake.server.close();
  }
}

run().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
