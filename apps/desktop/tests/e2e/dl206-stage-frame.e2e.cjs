"use strict";
// DL-206 桌面端端到端：真实 Electron + 本地 HTTP 替身，验证首句冷缓存与下一句差分在同一次 DOM
// 提交里揭示，并确认超时回退后迟到图片不再补切。全程不调用真实模型、语音或生图服务。
//
// 夹具：消息页为空；提交消息后通过 SSE 依次发出 execution_started、message_delta 与带
// spriteAssetId 的 message_segments。三张差分图的首次 HTTP 响应由测试按住，按序放行：
//   sprite-one 冷启动首句；sprite-two 下一句预热；sprite-three 超时回退后迟到。
// 页面内 rAF 采样记录“第一帧同时出现句段文字与对应立绘”，避免依赖固定计时。
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { withDesktop, until } = require("../helpers/live-desktop.cjs");
const { xiachengPortraitFixture } = require("../helpers/paths.cjs");

const ROLE_ID = "a";
const WINDOW_ID = "w1";
const OUTFIT_ID = "outfit-1";
const EXECUTION_ID = "exec-1";
const REPLY_ID = "assistant-1";
const USER_ID = "user-1";
const HOME_ASSET_ID = "outfit-home";
const date = "2026-11-30T10:00:00.000Z";

const SEGMENTS = [
  { segmentId: "seg-1", ordinal: 0, text: "第一句：冷缓存也要同帧揭示。", spriteAssetId: "sprite-one", homeAssetId: null, startOffset: 0 },
  { segmentId: "seg-2", ordinal: 1, text: "第二句：下一句先解码再出现。", spriteAssetId: "sprite-two", homeAssetId: null, startOffset: 20 },
  { segmentId: "seg-3", ordinal: 2, text: "第三句：超时就回退，迟到不再换图。", spriteAssetId: "sprite-three", homeAssetId: "home-fallback", startOffset: 40 },
].map((segment) => ({
  ...segment,
  messageId: REPLY_ID,
  windowId: WINDOW_ID,
  endOffset: segment.startOffset + segment.text.length,
  kind: "speech",
  outfitId: OUTFIT_ID,
  voiceEmotion: null,
  annotatedAt: date,
  createdAt: date,
}));

const role = {
  roleId: ROLE_ID,
  displayName: "甲角色",
  status: "ready",
  isBuiltin: false,
  defaultWindowId: WINDOW_ID,
};

const outfitAsset = (assetId, usage, displayName) => ({
  assetId,
  outfitId: OUTFIT_ID,
  usage,
  fileName: `${assetId}.png`,
  displayName,
  mediaType: "image/png",
  relativePath: `appearance/${assetId}.png`,
  createdAt: date,
  isPreset: false,
});

const outfit = {
  outfitId: OUTFIT_ID,
  roleId: ROLE_ID,
  name: "常服",
  description: null,
  home: outfitAsset(HOME_ASSET_ID, "home", "常服主页"),
  sprites: [
    outfitAsset("sprite-one", "sprite", "微笑"),
    outfitAsset("sprite-two", "sprite", "认真"),
    outfitAsset("sprite-three", "sprite", "惊讶"),
  ],
  createdAt: date,
  updatedAt: date,
  isPreset: false,
  presetKey: null,
};

const windowView = {
  windowId: WINDOW_ID,
  roleId: ROLE_ID,
  kind: "main",
  source: "nowadays",
  dialogueMode: "chat",
  storyAutoContinue: false,
  createdAt: date,
  updatedAt: date,
};

// 首次 HTTP 响应需要测试放行的差分素材；后续同址请求（<img> 元素）立即返回。
// sprite-two 由夹具在短窗口内自动放行（100ms < 200ms 门限），让“已就绪但尚未推进”
// 的真实窗口暴露可能的下一句提前换图；sprite-one/three 由测试显式放行。
const HELD_ASSETS = new Set(["sprite-one", "sprite-two", "sprite-three"]);
const AUTO_RELEASE_MS = new Map([["sprite-two", 100]]);
const png = fs.readFileSync(xiachengPortraitFixture);
const heldResponses = new Map();
const requestCounts = new Map();
const firstRequestWaiters = new Map();
const requestedAssets = new Set();
const streams = new Set();
let chatStream = null;
let submission = null;
let submissionResolve;
const submissionArrived = new Promise((resolve) => { submissionResolve = resolve; });

function json(res, data, status = 200) {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(data));
}

function eventStream(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
  });
  res.write("retry: 1000\n: connected\n\n");
  res.flushHeaders?.();
  streams.add(res);
  res.on("close", () => streams.delete(res));
  return res;
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => resolve(body));
  });
}

function messagePage() {
  return {
    items: [],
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

function servePng(res) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(200, {
    "content-type": "image/png",
    // 让解码后的同一地址可被直接 <img> 复用，避免同源二次请求造成额外时序。
    "cache-control": "public, max-age=3600",
    "access-control-allow-origin": "*",
  });
  res.end(png);
}

function handleImage(assetId, res) {
  const count = (requestCounts.get(assetId) ?? 0) + 1;
  requestCounts.set(assetId, count);
  if (!requestedAssets.has(assetId)) {
    requestedAssets.add(assetId);
    for (const resolve of firstRequestWaiters.get(assetId) ?? []) resolve();
    firstRequestWaiters.delete(assetId);
  }
  if (count === 1 && HELD_ASSETS.has(assetId)) {
    heldResponses.set(assetId, res);
    const autoRelease = AUTO_RELEASE_MS.get(assetId);
    if (autoRelease !== undefined) setTimeout(() => releaseImage(assetId), autoRelease);
    return;
  }
  servePng(res);
}

function requireImageRequest(assetId, label) {
  if (requestedAssets.has(assetId)) return Promise.resolve();
  const arrived = new Promise((resolve) => {
    const list = firstRequestWaiters.get(assetId) ?? [];
    list.push(resolve);
    firstRequestWaiters.set(assetId, list);
  });
  return Promise.race([
    arrived,
    delay(12000, undefined, { ref: false }).then(() => { throw new Error("等待超时 " + label); }),
  ]);
}

function releaseImage(assetId) {
  const res = heldResponses.get(assetId);
  heldResponses.delete(assetId);
  if (res) servePng(res);
}

async function handlePost(req, res, pathname) {
  const raw = await readBody(req);
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  if (pathname === `/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/messages`) {
    submission = body;
    const message = {
      messageId: USER_ID,
      windowId: WINDOW_ID,
      sender: "user",
      content: typeof body.content === "string" ? body.content : "",
      sourcePlatform: body.source ?? "nowadays",
      status: "completed",
      sequence: 1,
      submissionId: body.submissionId ?? null,
      createdAt: date,
      updatedAt: date,
    };
    json(res, { message, duplicate: false, decisionScheduled: true, waitReason: null });
    submissionResolve();
    return;
  }
  if (pathname.endsWith("/input-state")) return json(res, { cleared: true });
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
  if (pathname === `/v1/roles/${ROLE_ID}/activity`) return json(res, { activity: { state: "active", initStatus: "ready" } });
  if (pathname === `/v1/roles/${ROLE_ID}/state`) return json(res, { state: { outfitId: OUTFIT_ID }, stateVersion: 1, updatedAt: date });
  if (pathname === `/v1/roles/${ROLE_ID}/appearance/outfits`) return json(res, { items: [outfit] });
  if (pathname === `/v1/roles/${ROLE_ID}/voice`) return json(res, { voice: null });
  if (pathname === `/v1/roles/${ROLE_ID}/windows`) return json(res, { items: [windowView] });
  if (pathname === `/v1/roles/${ROLE_ID}/tasks`) return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/autonomy/wakes`) return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/autonomy/activities`) return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/memory/batches`) return json(res, { items: [] });
  if (pathname === "/v1/role-exchanges") return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/messages`) return json(res, messagePage());
  const asset = new RegExp(`^/v1/roles/${ROLE_ID}/appearance/assets/([^/]+)$`).exec(pathname);
  if (asset) return handleImage(decodeURIComponent(asset[1]), res);
  if (pathname === `/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/events`) {
    chatStream = eventStream(res);
    res.on("close", () => { if (chatStream === res) chatStream = null; });
    return undefined;
  }
  if (pathname.endsWith("/events") || pathname === "/v1/extension-events" || pathname === "/v1/feed-events") {
    eventStream(res);
    return undefined;
  }
  return json(res, { items: [] });
}

let streamEventId = 0;
function emit(payload) {
  if (!chatStream || chatStream.destroyed || chatStream.writableEnded) throw new Error("事件流尚未建立");
  streamEventId += 1;
  const data = { streamEventId, type: payload.type, ...payload };
  chatStream.write(`id: ${streamEventId}\nevent: execution\ndata: ${JSON.stringify(data)}\n\n`);
}

function setInputExpression(selector, value) {
  return `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value === ${JSON.stringify(value)};
  })()`;
}

function visibleExpression(text) {
  return `[...document.querySelectorAll('.dialogue-message.assistant .dialogue-bubble')]
    .some(node => node.innerText.includes(${JSON.stringify(text)}))`;
}

// 页面内逐帧采样：只在“可见句段 / 舞台立绘 / 解码状态”变化时记录一帧，
// 第一处出现某句文字的帧即用来断言该帧是否已经带有对应 <img>。
const RECORDER = `(() => {
  const state = window.__dl206 = { frames: [] };
  let lastSignature = null;
  const snapshot = () => {
    const rows = [...document.querySelectorAll('.dialogue-message.assistant')];
    const texts = rows.map(row => ({
      segmentId: row.dataset.segmentId || '',
      text: (row.querySelector('.dialogue-bubble')?.innerText ?? '').trim(),
    }));
    const image = document.querySelector('.dialogue-character img.active')
      ?? document.querySelector('.dialogue-character img');
    const src = image?.getAttribute('src') || '';
    const complete = image ? image.complete : false;
    const naturalWidth = image ? image.naturalWidth : 0;
    const signature = JSON.stringify([
      texts.map(item => item.segmentId + ':' + item.text).join('|'),
      src,
      complete,
      naturalWidth,
    ]);
    if (signature !== lastSignature) {
      lastSignature = signature;
      state.frames.push({ at: performance.now(), texts, src, complete, naturalWidth });
    }
  };
  snapshot();
  const loop = () => { snapshot(); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  return true;
})()`;

async function main() {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dl206-app-"));
  const server = http.createServer((req, res) => {
    try {
      route(req, res).catch((error) => {
        if (res.headersSent) res.destroy();
        else json(res, { error: { message: String(error) } }, 500);
      });
    } catch (error) {
      if (res.headersSent) res.destroy();
      else json(res, { error: { message: String(error) } }, 500);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const previousRoot = process.env.NOWADAYS_APP_ROOT;
  process.env.NOWADAYS_APP_ROOT = appRoot;
  try {
    await withDesktop(base, async ({ cmd, ev, wait }) => {
      await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      await cmd("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await wait("!!document.querySelector('.ui-dock-item')", "桌面壳");
      await ev("[...document.querySelectorAll('.ui-dock-item')].find(item => item.textContent.includes('对话')).click()");
      await wait("document.querySelector('.studio-shell')?.dataset.page==='conversation'", "对话页");
      await wait("document.querySelector('.dialogue-connection')?.dataset.state==='open'", "对话事件流");
      // 等衣柜主页立绘就绪，确保舞台作用域已固定为角色/窗口/服饰组合，解码门不会中途重置。
      await wait(
        "(document.querySelector('.dialogue-character img.active')?.getAttribute('src') || '').includes('outfit-home')",
        "衣柜立绘就绪"
      );
      // 让作用域纠正的 effect 先落定，再注入记录器并开始本轮对话。
      await ev("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      await until(() => chatStream !== null, "服务端事件流");
      await ev(RECORDER);
      assert.equal(await ev("!!window.__dl206"), true, "页面内帧记录器已注入");

      // 走出真实发送入口，让会话层建立 pending，再以 SSE 推送这一轮回复。
      assert.equal(await ev(setInputExpression("#dialogue-draft", "冷启动同帧验证")), true);
      await wait("!!document.querySelector('.dialogue-send:not([disabled])')", "发送按钮可用");
      await ev("document.querySelector('.dialogue-send').click()");
      await Promise.race([
        submissionArrived,
        delay(12000, undefined, { ref: false }).then(() => { throw new Error("等待超时 消息提交"); }),
      ]);
      assert.ok(submission && typeof submission.submissionId === "string", "消息提交携带提交编号");
      emit({ type: "execution_started", executionId: EXECUTION_ID, messageIds: [USER_ID], triggerType: "user_message" });
      // 增量文字与句段分开：本批次只让 message_segments 决定逐句展示。
      emit({ type: "message_delta", executionId: EXECUTION_ID, delta: SEGMENTS.map((segment) => segment.text).join("") });
      emit({
        type: "message_segments",
        executionId: EXECUTION_ID,
        replyMessageId: REPLY_ID,
        replySequence: 2,
        replyCreatedAt: date,
        partial: true,
        segments: SEGMENTS,
      });

      // 首句冷缓存：首张差分响应按住，解码未完成前不得提前出现文字或换图。
      await requireImageRequest("sprite-one", "首句差分请求");
      const early = await ev(`(async () => {
        for (let index = 0; index < 2; index += 1) await new Promise(resolve => requestAnimationFrame(resolve));
        return {
          visible: ${visibleExpression(SEGMENTS[0].text)},
          image: document.querySelector('.dialogue-character img.active')?.getAttribute('src') || '',
        };
      })()`);
      assert.equal(early.visible, false, "冷缓存解码完成前不得提前显示首句");
      assert.ok(!String(early.image).includes("sprite-one"), "冷缓存解码完成前不得提前切换差分");
      releaseImage("sprite-one");
      await wait(visibleExpression(SEGMENTS[0].text), "首句同帧揭示");

      // 下一句：预热请求到达后让夹具在 100ms 自动放行，留出一段“差分已就绪但尚未推进”
      // 的窗口；此时舞台必须仍是首句差分，不能把预热帧当作当前帧。
      await requireImageRequest("sprite-two", "下一句差分预热");
      await delay(160);
      const beforeNext = await ev(`(() => {
        const frames = window.__dl206?.frames ?? [];
        return {
          image: document.querySelector('.dialogue-character img.active')?.getAttribute('src') || '',
          nextVisible: ${visibleExpression(SEGMENTS[1].text)},
          leaked: frames.filter(frame => String(frame.src).includes('sprite-two')
            && !(frame.texts ?? []).some(row => String(row.text).includes(${JSON.stringify(SEGMENTS[1].text)}))).length,
        };
      })()`);
      assert.equal(beforeNext.nextVisible, false, "未推进前不得提前出现下一句文字");
      assert.ok(!String(beforeNext.image).includes("sprite-two"), "预热就绪后不得把下一句差分当作当前帧");
      assert.equal(beforeNext.leaked, 0, "预热帧不得被当作当前帧提前展示");

      // 推进后文字与已就绪的差分在同一次提交里切换。
      await ev("document.querySelector('.dialogue-advance-primary').click()");
      await wait(visibleExpression(SEGMENTS[1].text), "下一句同帧揭示");

      // 第三句：继续保持 sprite-three 解码，超过短窗口后按默认立绘回退。
      await requireImageRequest("sprite-three", "第三句差分");
      await ev("document.querySelector('.dialogue-advance-primary').click()");
      await wait(visibleExpression(SEGMENTS[2].text), "第三句超时回退揭示");
      await wait(
        "(document.querySelector('.dialogue-character img.active')?.getAttribute('src') || '').includes('home-fallback')",
        "第三句回退立绘"
      );

      // 迟到的差分图响应不得在回退后补播切换。
      releaseImage("sprite-three");
      await ev("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      const afterLate = await ev(`(() => {
        const frames = window.__dl206?.frames ?? [];
        return {
          image: document.querySelector('.dialogue-character img.active')?.getAttribute('src') || '',
          thirdVisible: ${visibleExpression(SEGMENTS[2].text)},
          lateFrames: frames.filter(frame => String(frame.src).includes('sprite-three')).length,
        };
      })()`);
      assert.equal(afterLate.thirdVisible, true, "回退后第三句仍应保留");
      assert.ok(!String(afterLate.image).includes("sprite-three"), "迟到差分不得在回退后补切");
      assert.equal(afterLate.lateFrames, 0, "迟到差分不得出现在任何帧");

      const frames = await ev("window.__dl206?.frames ?? []");
      const firstFrameWith = (text) => frames.find((frame) => (frame.texts ?? []).some((row) => String(row.text).includes(text)));
      const first = firstFrameWith(SEGMENTS[0].text);
      assert.ok(first, "应记录到首句出现的第一帧");
      assert.match(String(first.src), /sprite-one/, "首句出现时舞台应已是目标差分");
      const second = firstFrameWith(SEGMENTS[1].text);
      assert.ok(second, "应记录到下一句出现的第一帧");
      assert.match(String(second.src), /sprite-two/, "下一句出现时舞台应已是目标差分");
      const third = firstFrameWith(SEGMENTS[2].text);
      assert.ok(third, "应记录到第三句出现的第一帧");
      assert.match(String(third.src), /home-fallback/, "第三句超时后应使用默认立绘");
      const leakedNext = frames.filter((frame) => String(frame.src).includes("sprite-two")
        && !(frame.texts ?? []).some((row) => String(row.text).includes(SEGMENTS[1].text)));
      assert.equal(leakedNext.length, 0, "预热帧不得被当作当前帧提前展示");
      assert.equal(frames.filter((frame) => String(frame.src).includes("sprite-three")).length, 0, "超时差分不得补播");

      console.log(JSON.stringify({
        segments: SEGMENTS.length,
        frames: frames.length,
        firstSprite: first.src,
        secondSprite: second.src,
        thirdSprite: third.src,
        leakedNext: leakedNext.length,
        requestCounts: Object.fromEntries(requestCounts),
      }, null, 2));
    });
  } finally {
    if (previousRoot === undefined) delete process.env.NOWADAYS_APP_ROOT;
    else process.env.NOWADAYS_APP_ROOT = previousRoot;
    for (const res of heldResponses.values()) { try { res.destroy(); } catch { /* 已断开 */ } }
    for (const stream of [...streams]) { try { stream.destroy(); } catch { /* 已断开 */ } }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(appRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
