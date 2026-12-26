"use strict";
// DL-208 桌面端端到端回归：本地 HTTP 替身（不调用真实模型）驱动动态原位回复与对话指定提问回复。
// 两份真实发布的待回复分享走同一个消息提交入口；同一任务的旧暂停活动（无分享/旧锚点）与未登记提问的旧任务都不得伪造待回复。
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { withDesktop, until } = require("../helpers/live-desktop.cjs");

const ROLE_ID = "a";
const WINDOW_ID = "w1";
const ANCHOR = { feed: "anchor-feed", chat: "anchor-chat", legacy: "anchor-legacy", old: "anchor-old" };
const SUMMARY = {
  feed: "动态原位回复：确认这趟行程的安排",
  chat: "对话指定回复：确认接下来先讲哪段回忆",
  legacy: "旧任务：没有登记待回复",
  ordinary: "同任务旧暂停：只有普通消息",
  old: "同任务旧暂停：分享的是旧锚点",
};
const FEED_REPLY = "动态里按锚点回复，按这个行程来。";
const CHAT_REPLY = "对话里按原提问回复，先讲去年夏天。";

const now = Date.now();
const at = (minutesAgo, seconds = 0) =>
  new Date(now - minutesAgo * 60_000 - seconds * 1000).toISOString();
const settled = new Set();
let replyWindow = WINDOW_ID;
let taskReadBarrier;
const requests = [];
const streams = new Set();
const history = [
  { messageId: "history-user", sender: "user", content: "早些时候的约定还在。", sequence: 1, submissionId: null },
  { messageId: ANCHOR.feed, sender: "assistant", content: "你能确认一下这趟行程吗？", sequence: 2, submissionId: null },
  { messageId: ANCHOR.chat, sender: "assistant", content: "你希望我先整理哪一段回忆？", sequence: 3, submissionId: null },
  { messageId: ANCHOR.legacy, sender: "assistant", content: "旧版本没有留下待回复。", sequence: 4, submissionId: null },
].map((message, index) => ({
  ...message,
  windowId: WINDOW_ID,
  sourcePlatform: "nowadays",
  status: "completed",
  createdAt: at(30, index),
  updatedAt: at(30, index),
}));

const tasks = [
  { taskId: "task-feed", goal: "内部调度目标：读取行程回执", anchor: ANCHOR.feed },
  { taskId: "task-chat", goal: "确认接下来先讲哪段回忆", anchor: ANCHOR.chat },
  // 旧任务只有暂停等待状态，没有 task_reply_requests 登记，投影不得补造待回复。
  { taskId: "task-legacy", goal: "旧版本遗留的等待任务", anchor: null },
];

// 每条暂停活动是否带分享由 sharedMessageId 决定；只有真正发布出待回复锚点的分享才算等待。
const activities = [
  { activityId: "activity-feed", taskId: "task-feed", summary: SUMMARY.feed, sharedMessageId: ANCHOR.feed },
  { activityId: "activity-chat", taskId: "task-chat", summary: SUMMARY.chat, sharedMessageId: ANCHOR.chat },
  // 负向：同一任务更早的暂停活动只有普通消息、没有分享，不得复制「等你回复」。
  { activityId: "activity-feed-ordinary", taskId: "task-feed", summary: SUMMARY.ordinary, sharedMessageId: null },
  // 负向：同一任务旧活动分享的是另一条旧锚点，也不得复制「等你回复」。
  { activityId: "activity-feed-old", taskId: "task-feed", summary: SUMMARY.old, sharedMessageId: ANCHOR.old },
  // 负向：旧任务只有暂停等待状态，没有分享。
  { activityId: "activity-legacy", taskId: "task-legacy", summary: SUMMARY.legacy, sharedMessageId: null },
];

const role = {
  roleId: ROLE_ID,
  displayName: "甲角色",
  status: "ready",
  isBuiltin: false,
  defaultWindowId: WINDOW_ID,
};

function json(res, data, status = 200) {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(data));
}

function eventStream(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
  });
  res.write("retry: 1000\n: connected\n\n");
  streams.add(res);
  res.on("close", () => streams.delete(res));
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => resolve(body));
  });
}

function taskItems() {
  return tasks.map((task, index) => ({
    taskId: task.taskId,
    roleId: ROLE_ID,
    goal: task.goal,
    status: "paused",
    origin: "user",
    continuable: true,
    waitReason: "AWAITING_USER_INPUT",
    updatedAt: at(10, index),
    awaitingReply: task.anchor !== null && !settled.has(task.anchor)
      ? { windowId: replyWindow, messageId: task.anchor, executionId: `exec-${task.anchor}` }
      : null,
  }));
}

function activityItems() {
  return activities.map((activity, index) => ({
    activityId: activity.activityId,
    roleId: ROLE_ID,
    wakeId: `wake-${activity.activityId}`,
    taskId: activity.taskId,
    windowId: WINDOW_ID,
    status: "paused",
    sharedMessageId: activity.sharedMessageId,
    startedAt: at(20 + index, index),
    finishedAt: null,
    sharedMessage: activity.sharedMessageId
      ? { messageId: activity.sharedMessageId, windowId: WINDOW_ID, content: activity.summary, createdAt: at(20 + index, index) }
      : null,
  }));
}

function messagePage() {
  return {
    items: [...history].sort((left, right) => left.sequence - right.sequence),
    segments: [],
    sceneImages: [],
    nextAfter: null,
    nextBefore: null,
    activeReply: null,
    failedReply: null,
    awaitingReply: null,
    cursor: 0,
    latestTurn: null,
  };
}

async function handlePost(req, res, pathname) {
  const raw = await readBody(req);
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  if (pathname === `/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/messages`) {
    requests.push({ path: pathname, body });
    const sequence = history.length + 1;
    const timestamp = new Date().toISOString();
    const message = {
      messageId: `reply-${sequence}`,
      windowId: WINDOW_ID,
      sender: "user",
      content: typeof body.content === "string" ? body.content : "",
      sourcePlatform: body.source ?? "nowadays",
      status: "completed",
      sequence,
      submissionId: body.submissionId ?? null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    history.push(message);
    if (typeof body.replyToMessageId === "string") settled.add(body.replyToMessageId);
    // 与正式提交同形：消息已入库并安排执行，等待由任务投影在下次读取时撤下。
    return json(res, { message, duplicate: false, decisionScheduled: true, waitReason: null });
  }
  return json(res, {});
}

async function route(req, res) {
  const pathname = new URL(req.url, "http://127.0.0.1").pathname;
  if (req.method === "POST") return handlePost(req, res, pathname);
  if (pathname === "/v1/health") return json(res, { status: "ok" });
  if (pathname === "/v1/roles") return json(res, { items: [role] });
  if (pathname === "/v1/activities") {
    return json(res, { items: [{ roleId: ROLE_ID, state: "active", running: false, initStatus: "ready" }] });
  }
  if (pathname === `/v1/roles/${ROLE_ID}`) {
    return json(res, { ...role, definition: { text: "", payload: {} }, definitionRevision: 1, bio: "" });
  }
  if (pathname === `/v1/roles/${ROLE_ID}/activity`) {
    return json(res, { activity: { state: "active", initStatus: "ready" } });
  }
  if (pathname === `/v1/roles/${ROLE_ID}/state`) {
    return json(res, { state: {}, stateVersion: 1, updatedAt: at(60) });
  }
  if (pathname === `/v1/roles/${ROLE_ID}/appearance/outfits`) return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/voice`) return json(res, { voice: null });
  if (pathname === `/v1/roles/${ROLE_ID}/windows`) {
    return json(res, {
      items: [{
        windowId: WINDOW_ID,
        roleId: ROLE_ID,
        kind: "main",
        source: "nowadays",
        dialogueMode: "chat",
        storyAutoContinue: false,
        createdAt: at(120),
        updatedAt: at(30),
      }],
    });
  }
  if (pathname === `/v1/roles/${ROLE_ID}/tasks`) {
    if (taskReadBarrier) await taskReadBarrier;
    return json(res, { items: taskItems() });
  }
  if (pathname === `/v1/roles/${ROLE_ID}/autonomy/wakes`) return json(res, { items: activities.flatMap((activity, index) => activity.sharedMessageId ? [] : [{
    wakeId: `wake-${activity.activityId}`, roleId: ROLE_ID, kind: 'scheduled', status: 'completed',
    scheduledAt: at(20 + index, index), createdAt: at(20 + index, index), displayIntent: activity.summary, hasError: false,
  }]) });
  if (pathname === `/v1/roles/${ROLE_ID}/autonomy/activities`) return json(res, { items: activityItems() });
  if (pathname === `/v1/roles/${ROLE_ID}/memory/batches`) return json(res, { items: [] });
  if (pathname === "/v1/role-exchanges") return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/messages`) return json(res, messagePage());
  const detail = new RegExp(`^/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/messages/([^/]+)$`).exec(pathname);
  if (detail) {
    const message = history.find((item) => item.messageId === decodeURIComponent(detail[1]));
    return message ? json(res, { message, segments: [], sceneImages: [] }) : json(res, { error: { message: "not found" } }, 404);
  }
  if (pathname.endsWith("events")) return eventStream(res);
  return json(res, { items: [] });
}

function cardExpression(summary) {
  return `[...document.querySelectorAll('[data-feed-event]')].find(item => JSON.parse(item.dataset.feedEvent)[1] === 'activity' && item.textContent.includes(${JSON.stringify(summary)}))`;
}

function setTextExpression(selector, value) {
  return `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value === ${JSON.stringify(value)};
  })()`;
}

async function main() {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dl208-app-"));
  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      if (res.headersSent) res.destroy();
      else json(res, { error: { message: String(error) } }, 500);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const previousRoot = process.env.NOWADAYS_APP_ROOT;
  process.env.NOWADAYS_APP_ROOT = appRoot;
  try {
    await withDesktop(base, async ({ cmd, ev, wait }) => {
      await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      await cmd("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await wait("document.querySelector('.studio-shell')?.dataset.page==='home'", "主页");
      await wait("!!document.querySelector('.ui-menu-trigger')", "更多菜单");

      // 进入动态：只有实际发布出待回复锚点的分享显示「等你回复」，同任务的旧暂停活动不复制。
      await ev("document.querySelector('.ui-menu-trigger').click()");
      await wait("[...document.querySelectorAll('.ui-menu-item')].some(item => item.textContent.includes('动态'))", "动态菜单项");
      await ev("[...document.querySelectorAll('.ui-menu-item')].find(item => item.textContent.includes('动态')).click()");
      await wait("document.querySelector('.studio-shell')?.dataset.page==='feed'", "动态页");
      for (const summary of Object.values(SUMMARY)) {
        await wait(`!!${cardExpression(summary)}`, `动态卡片：${summary}`);
      }
      // 正向：活动确实把提问分享到了直接会话。
      assert.equal(await ev(`${cardExpression(SUMMARY.feed)}.textContent.includes('等你回复')`), true);
      assert.equal(await ev(`!!${cardExpression(SUMMARY.feed)}.querySelector('button[data-feed-chat]')`), true);
      assert.equal(await ev(`${cardExpression(SUMMARY.chat)}.textContent.includes('等你回复')`), true);
      assert.equal(await ev(`!!${cardExpression(SUMMARY.chat)}.querySelector('button[data-feed-chat]')`), true);
      // 负向：同一任务更早的暂停活动，普通消息无分享、旧锚点分享，都不得复制等待。
      assert.equal(await ev(`${cardExpression(SUMMARY.ordinary)}.textContent.includes('等你回复')`), false, "无分享的暂停活动不得复制等待");
      assert.equal(await ev(`${cardExpression(SUMMARY.ordinary)}.textContent.includes('已暂停')`), true);
      assert.equal(await ev(`!${cardExpression(SUMMARY.ordinary)}.querySelector('button[data-feed-chat]')`), true, "无分享的暂停活动不得伪造对话入口");
      assert.equal(await ev(`${cardExpression(SUMMARY.old)}.textContent.includes('等你回复')`), false, "旧锚点分享不得复制等待");
      assert.equal(await ev(`${cardExpression(SUMMARY.legacy)}.textContent.includes('已暂停')`), true);
      assert.equal(await ev(`!${cardExpression(SUMMARY.legacy)}.querySelector('button[data-feed-chat]')`), true);

      // 未实际登记提问的旧任务：详情里没有原位回复入口。
      await ev(`${cardExpression(SUMMARY.legacy)}.querySelector('.feed-detail').click()`);
      await wait("!!document.querySelector('[role=dialog].feed-dialog')", "旧任务详情");
      assert.equal(await ev("!!document.querySelector('#feed-reply-draft')"), false, "未登记提问不得出现原位回复");
      await ev("document.querySelector('.feed-dialog [aria-label=\"关闭弹窗\"]').click()");
      await wait("!document.querySelector('.feed-dialog')", "关闭旧任务详情");

      // 有任务投影但活动没有实际分享：详情同样没有原位回复入口。
      await ev(`${cardExpression(SUMMARY.ordinary)}.querySelector('.feed-detail').click()`);
      await wait("!!document.querySelector('[role=dialog].feed-dialog')", "无分享暂停详情");
      assert.equal(await ev("!!document.querySelector('#feed-reply-draft')"), false, "任务投影不能脱离实际分享补造原位回复");
      await ev("document.querySelector('.feed-dialog [aria-label=\"关闭弹窗\"]').click()");
      await wait("!document.querySelector('.feed-dialog')", "关闭无分享暂停详情");

      // 动态原位回复：与对话页共用 /messages 提交入口，并携带原提问编号。
      await ev(`${cardExpression(SUMMARY.feed)}.querySelector('.feed-detail').click()`);
      await wait("!!document.querySelector('#feed-reply-draft')", "原位回复输入框");
      const detail = await ev("document.querySelector('.feed-detail-grid')?.innerText ?? ''");
      assert.ok(detail.includes(SUMMARY.feed) && detail.includes('等你回复'), "详情保留真正发出的提问和当前状态");
      assert.doesNotMatch(detail, /任务目标|内部调度目标/, "详情不读取内部任务目标");
      assert.equal(await ev(setTextExpression("#feed-reply-draft", FEED_REPLY)), true);
      // 选角页会卸载动态页面。回来后原提问的草稿和回复对象仍要对应。
      await ev("document.querySelector('.feed-dialog [aria-label=关闭弹窗]').click()");
      await wait("!document.querySelector('.feed-dialog')", "收起动态回复");
      await ev("document.querySelector('.ui-page-dock .ui-dock-item').click()");
      await wait("!!document.querySelector('.home-switch-role:not(:disabled)')", "返回桌面");
      await ev("document.querySelector('.home-switch-role').click()");
      await wait("!!document.querySelector('.role-entry-back')", "当前角色选角页");
      await ev("document.querySelector('.role-entry-back').click()");
      await wait("!!document.querySelector('.ui-menu-trigger')", "回到工作区");
      await ev("document.querySelector('.ui-menu-trigger').click()");
      await wait("[...document.querySelectorAll('.ui-menu-item')].some(item => item.textContent.includes('动态'))", "重新进入动态");
      await ev("[...document.querySelectorAll('.ui-menu-item')].find(item => item.textContent.includes('动态')).click()");
      await wait(`!!${cardExpression(SUMMARY.feed)}`, "再次找到原提问");
      await ev(`${cardExpression(SUMMARY.feed)}.querySelector('.feed-detail').click()`);
      await wait(`document.querySelector('#feed-reply-draft')?.value===${JSON.stringify(FEED_REPLY)}`, "回到同一提问时保留草稿");
      await wait("!!document.querySelector('.feed-reply-actions button:not([disabled])')", "原位回复可发送");
      await ev("[...document.querySelectorAll('.feed-reply-actions button')].find(button => button.textContent.trim()==='发送回复').click()");
      await until(() => requests.length >= 1, "动态原位回复提交");
      assert.equal(requests[0].path, `/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/messages`);
      assert.equal(requests[0].body.replyToMessageId, ANCHOR.feed);
      assert.equal(requests[0].body.source, "nowadays");
      assert.ok(requests[0].body.submissionId);
      await wait("!document.querySelector('#feed-reply-draft')", "回复后收起原位输入");
      await wait(`(() => {
        const card = ${cardExpression(SUMMARY.feed)};
        return !!card && !card.textContent.includes('等你回复');
      })()`, "动态等待撤下");

      // 从动态直达指定提问所在的消息，再沿对话页同一提交入口答复。
      await ev(`${cardExpression(SUMMARY.chat)}.querySelector('button[data-feed-chat]').click()`);
      await wait("document.querySelector('.studio-shell')?.dataset.page==='conversation'", "对话页");
      await wait(`!!document.querySelector('[data-message-id="${ANCHOR.chat}"]')`, "定位指定提问");
      await wait(`!!document.querySelector('[data-message-id="reply-5"]')`, "动态答复消息进入同一对话");
      await wait(`!!document.querySelector('[data-awaiting-reply="${ANCHOR.chat}"]')`, "对话待回复锚点");
      assert.equal(await ev(`!!document.querySelector('[data-awaiting-reply="${ANCHOR.feed}"]')`), false, "已结算锚点不得残留");
      assert.equal(await ev(`!!document.querySelector('[data-message-id="${ANCHOR.legacy}"]')`), true, "旧任务消息仍在历史里");
      assert.equal(await ev(`!!document.querySelector('[data-awaiting-reply="${ANCHOR.legacy}"]')`), false, "旧任务不得伪造待回复");
      const retained = await ev("document.querySelector('.dialogue-messages')?.innerText ?? ''");
      assert.match(retained, /早些时候的约定还在/, "历史消息应保留");
      assert.match(retained, /你能确认一下这趟行程吗/, "提问锚点应保留");
      assert.match(retained, /旧版本没有留下待回复/, "旧任务消息仍在历史里");
      assert.ok(retained.includes(FEED_REPLY), "动态答复应进入同一对话历史");

      await ev(`document.querySelector('[data-awaiting-reply="${ANCHOR.chat}"] button').click()`);
      await wait("(document.querySelector('.dialogue-zone')?.innerText ?? '').includes('正在回复动态里的提问')", "对话答复提示");
      assert.equal(await ev(setTextExpression("#dialogue-draft", CHAT_REPLY)), true);
      const visitAppearance = async () => {
        await wait("!!document.querySelector('.dialogue-stage-note button')", "舞台外观入口");
        await ev("document.querySelector('.dialogue-stage-note button').click()");
        await wait("document.querySelector('.config-book[data-section=look] .config-return-link')?.innerText.includes('返回对话')", "衣柜返回入口");
        await ev("document.querySelector('.config-book[data-section=look] .config-return-link').click()");
        await wait(`document.querySelector('#dialogue-draft')?.value===${JSON.stringify(CHAT_REPLY)}`, "从衣柜返回保留答复草稿");
      };
      // 另一窗口出现同号提问不算原提问。首次发送只解释状态并保留草稿。
      replyWindow = "w2";
      await visitAppearance();
      await wait("!!document.querySelector('[data-reply-settled]')", "目标已失效时提示用户");
      await ev("document.querySelector('.dialogue-send').click()");
      await wait("!document.querySelector('[data-reply-settled]')", "首次发送只确认提示");
      assert.equal(await ev("document.querySelector('#dialogue-draft').value"), CHAT_REPLY);
      assert.equal(requests.length, 1, "失效的答复不能直接变成普通消息");

      // 重新选择本窗提问。延迟任务响应，先验证未核实前不能误发，再复用原提交断言。
      replyWindow = WINDOW_ID;
      await visitAppearance();
      await wait(`!!document.querySelector('[data-awaiting-reply="${ANCHOR.chat}"] button')`, "本窗提问重新可选");
      await ev(`document.querySelector('[data-awaiting-reply="${ANCHOR.chat}"] button').click()`);
      const barrier = Promise.withResolvers();
      taskReadBarrier = barrier.promise;
      await visitAppearance();
      await wait("document.querySelector('.dialogue-zone')?.innerText.includes('正在核对原提问')", "配置返回等待任务确认");
      assert.equal(await ev("document.querySelector('.dialogue-send').disabled"), true);
      assert.equal(requests.length, 1);
      taskReadBarrier = undefined;
      barrier.resolve();
      await wait("document.querySelector('.dialogue-zone')?.innerText.includes('正在回复动态里的提问')", "配置返回恢复指定提问");
      await wait("!!document.querySelector('.dialogue-send:not([disabled])')", "对话答复可发送");
      await ev("document.querySelector('.dialogue-send').click()");
      await until(() => requests.length >= 2, "对话指定提问答复提交");
      assert.equal(requests[1].path, requests[0].path, "原位回复与对话答复应走同一提交入口");
      assert.equal(requests[1].body.replyToMessageId, ANCHOR.chat);
      assert.equal(requests[1].body.source, "nowadays");
      assert.ok(requests[1].body.submissionId);
      assert.notEqual(requests[1].body.submissionId, requests[0].body.submissionId);

      await wait(`!document.querySelector('[data-awaiting-reply="${ANCHOR.chat}"]')`, "对话等待撤下");
      await wait(`!!document.querySelector('[data-message-id="reply-6"]')`, "对话答复消息落库");
      await wait(`(document.querySelector('.dialogue-messages')?.innerText ?? '').includes(${JSON.stringify(CHAT_REPLY)})`, "答复进入对话历史");
      const finalText = await ev("document.querySelector('.dialogue-messages')?.innerText ?? ''");
      assert.match(finalText, /早些时候的约定还在/);
      assert.match(finalText, /你能确认一下这趟行程吗/);
      assert.match(finalText, /你希望我先整理哪一段回忆/);
      assert.ok(finalText.includes(FEED_REPLY) && finalText.includes(CHAT_REPLY));
      assert.equal(await ev("!!document.querySelector('[data-awaiting-reply]')"), false, "实际发布后全部等待应撤下");

      // 两条答复各落一条用户消息，证明两条路径共用同一消息提交语义。
      const replies = history.filter((item) => item.sender === "user" && (item.content === FEED_REPLY || item.content === CHAT_REPLY));
      assert.equal(replies.length, 2);
      assert.notEqual(replies[0].messageId, replies[1].messageId);
      assert.equal(replies.find((item) => item.content === FEED_REPLY)?.submissionId, requests[0].body.submissionId);
      assert.equal(replies.find((item) => item.content === CHAT_REPLY)?.submissionId, requests[1].body.submissionId);
    });
  } finally {
    if (previousRoot === undefined) delete process.env.NOWADAYS_APP_ROOT;
    else process.env.NOWADAYS_APP_ROOT = previousRoot;
    for (const stream of streams) stream.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(appRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
