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
const { rendererDir, testResultsDir, xiachengPortraitFixture } = require("../helpers/paths.cjs");

const ROLE_ID = "a";
const WINDOW_ID = "w1";
const OUTFIT_ID = "outfit-1";
const EXECUTION_ID = "exec-1";
const REPLY_ID = "assistant-1";
const USER_ID = "user-1";
const HOME_ASSET_ID = "outfit-home";
const date = "2026-11-30T10:00:00.000Z";

const SEGMENTS = [
  { segmentId: "seg-1", ordinal: 0, text: "“你听，雨停了。”", kind: "speech", spriteAssetId: "sprite-one", spriteMotion: "hop", homeAssetId: null, startOffset: 0 },
  { segmentId: "seg-2", ordinal: 1, text: "她走上街道，沿街传来鸟鸣。", kind: "narration", spriteAssetId: "sprite-two", spriteMotion: "nod", homeAssetId: null, startOffset: 20, background: { category: "street" } },
  { segmentId: "seg-3", ordinal: 2, text: "“我们到咖啡馆了，进来坐吧。”", kind: "speech", spriteAssetId: "sprite-three", spriteMotion: "shiver", homeAssetId: "home-fallback", startOffset: 40, background: { category: "cafe", assetId: "place-cafe" } },
].map((segment) => ({
  ...segment,
  messageId: REPLY_ID,
  windowId: WINDOW_ID,
  endOffset: segment.startOffset + segment.text.length,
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
  dialogueMode: "story",
  storyAutoContinue: false,
  createdAt: date,
  updatedAt: date,
};
const otherWindow = { ...windowView, windowId: "other-window", kind: "custom" };

// 首次 HTTP 响应需要测试放行的差分素材；后续同址请求（<img> 元素）立即返回。
// sprite-two 由夹具在短窗口内自动放行（100ms < 200ms 门限），让“已就绪但尚未推进”
// 的真实窗口暴露可能的下一句提前换图；sprite-one/three 由测试显式放行。
const HELD_ASSETS = new Set(["sprite-one", "sprite-two", "sprite-three"]);
const AUTO_RELEASE_MS = new Map([["sprite-two", 100]]);
const png = fs.readFileSync(xiachengPortraitFixture);
const scenePng = fs.readFileSync(path.join(rendererDir, "src", "assets", "themes", "xiacheng", "scene-ink.png"));
const heldResponses = new Map();
const requestCounts = new Map();
const firstRequestWaiters = new Map();
const requestedAssets = new Set();
const streams = new Set();
let chatStream = null;
let submission = null;
let submissionResolve;
let holdInitialSnapshot = false;
let initialSnapshotResponse;
let initialSceneResponse;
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
  if ([WINDOW_ID, otherWindow.windowId].some(id => pathname === `/v1/roles/${ROLE_ID}/windows/${id}/messages`)) {
    submission = body;
    const message = {
      messageId: USER_ID,
      windowId: pathname.includes(otherWindow.windowId) ? otherWindow.windowId : WINDOW_ID,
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
  if (pathname === `/v1/roles/${ROLE_ID}/worldbook-images/place-cafe`) {
    res.writeHead(200, {'content-type':'image/webp'});
    return res.end(fs.readFileSync(path.join(rendererDir,'src/assets/scene-backgrounds/cafe.webp')));
  }
  if (pathname === `/v1/roles/${ROLE_ID}/worldbook-images/missing-place`) return json(res, { error: "not-found" }, 404);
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
  if (pathname === `/v1/roles/${ROLE_ID}/windows`) return json(res, { items: [windowView, otherWindow] });
  if (pathname === `/v1/roles/${ROLE_ID}/tasks`) return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/autonomy/wakes`) return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/autonomy/activities`) return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/memory/batches`) return json(res, { items: [] });
  if (pathname === "/v1/role-exchanges") return json(res, { items: [] });
  if (pathname === `/v1/roles/${ROLE_ID}/windows/${WINDOW_ID}/messages`) {
    if (holdInitialSnapshot) { initialSnapshotResponse = res; return; }
    return json(res, messagePage());
  }
  if (pathname === `/v1/roles/${ROLE_ID}/windows/${otherWindow.windowId}/messages`) {
    const messageId = "other-reply";
    const text = "这里是户外的另一段对话。";
    return json(res, {
      ...messagePage(),
      items: [{ messageId, windowId: otherWindow.windowId, sender: "assistant", content: text,
        status: "completed", sourcePlatform: "nowadays", sequence: 1, createdAt: date, updatedAt: date }],
      segments: [{ ...SEGMENTS[1], messageId, segmentId: "other-segment", ordinal: 0, startOffset: 0,
        spriteAssetId: null, text, background: { category: "outdoor", assetId: "missing-place" } }],
    });
  }
  const asset = new RegExp(`^/v1/roles/${ROLE_ID}/appearance/assets/([^/]+)$`).exec(pathname);
  if (asset) return handleImage(decodeURIComponent(asset[1]), res);
  if (pathname === `/v1/roles/${ROLE_ID}/scene-images/assets/scene-preview`) {
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(scenePng);
  }
  if (pathname === `/v1/roles/${ROLE_ID}/scene-images/assets/cold-scene`) {
    initialSceneResponse = res;
    return;
  }
  if ([WINDOW_ID, otherWindow.windowId].some(id => pathname === `/v1/roles/${ROLE_ID}/windows/${id}/events`)) {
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
  return `[...document.querySelectorAll('.dialogue-message.assistant :is(.dialogue-bubble,.cue-text)')]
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
      text: (row.querySelector('.dialogue-bubble,.cue-text')?.innerText ?? '').trim(),
    }));
    const image = document.querySelector('.dialogue-character img.active')
      ?? document.querySelector('.dialogue-character img');
    const src = image?.getAttribute('src') || '';
    const background = document.querySelector('.dialogue-background')?.dataset.backgroundCategory || '';
    const plate = [...document.querySelectorAll('[data-location-background] img.active')].at(-1);
    const plateSrc = plate?.complete && plate.naturalWidth > 0 ? plate.getAttribute('src') : '';
    const complete = image ? image.complete : false;
    const naturalWidth = image ? image.naturalWidth : 0;
    const signature = JSON.stringify([
      texts.map(item => item.segmentId + ':' + item.text).join('|'),
      src,
      complete,
      naturalWidth,
      background,
      plateSrc,
    ]);
    if (signature !== lastSignature) {
      lastSignature = signature;
      state.frames.push({ at: performance.now(), texts, src, complete, naturalWidth, background, plateSrc });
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
      await cmd("Emulation.setFocusEmulationEnabled", { enabled: true });
      await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      await cmd("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await wait("!!document.querySelector('.ui-dock-item')", "桌面壳");
      await require("../helpers/sprite-motion.cjs").observeSpriteMotion(ev);
      await ev("localStorage.setItem('nowadays-dialogue-scene', '1')");
      await ev("[...document.querySelectorAll('.ui-dock-item')].find(item => item.textContent.includes('对话')).click()");
      await require('../helpers/open-direct-chat.cjs').chooseSingle(ev);
      await wait("document.querySelector('.studio-shell')?.dataset.page==='conversation'", "对话页");
      await wait("document.querySelector('.dialogue-connection')?.dataset.state==='open'", "对话事件流");
      // 等衣柜主页立绘就绪，确保舞台作用域已固定为角色/窗口/服饰组合，解码门不会中途重置。
      await wait(
        "(() => {const img=document.querySelector('.dialogue-character img.active'); return img?.src.includes('outfit-home') && img.complete && img.naturalWidth>0;})()",
        "衣柜立绘就绪"
      );
      // 让作用域纠正的 effect 先落定，再注入记录器并开始本轮对话。
      await ev("document.fonts.ready.then(() => true)");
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
        // 慢刷新窗口的两帧可能已经超过产品的 200ms 回退时限，解码前采样须先于回退。
        await Promise.race([
          new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          new Promise(resolve => setTimeout(resolve, 32)),
        ]);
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
      emit({
        type: "scene_image_task", taskId: "scene-1", messageId: REPLY_ID, status: "succeeded", trigger: "auto",
        layerMode: "full_scene", startSegmentId: SEGMENTS[0].segmentId, endSegmentId: SEGMENTS[1].segmentId,
        result: { assetId: "scene-preview" },
      });
      const expand = "document.querySelector('.dialogue-scene-actions button[aria-label=\"展开画面\"]')";
      const actionOpacity = "getComputedStyle(document.querySelector('.dialogue-scene-actions')).opacity";
      const assertFullSceneOnStage = async () => {
        const shown = await ev(`(() => {
          const stage = document.querySelector('.dialogue-stage');
          const photo = stage.querySelector('.dialogue-scene-full img');
          return {
            asset: photo?.getAttribute('src'),
            photo: photo ? getComputedStyle(photo).visibility : null,
            background: getComputedStyle(stage.querySelector('.dialogue-background')).visibility,
            character: getComputedStyle(stage.querySelector('.dialogue-character')).visibility,
          };
        })()`);
        assert.deepEqual(shown, {
          asset: `/v1/roles/${ROLE_ID}/scene-images/assets/scene-preview`,
          photo: 'visible', background: 'hidden', character: 'hidden',
        }, '完整过场图取代基础立绘和背景，收回后仍是同一张图');
      };
      await wait(`!!${expand} && ${actionOpacity} === '0'`, "舞台图标默认隐藏");
      await wait("document.querySelector('.dialogue-stage')?.hasAttribute('data-full-scene-ready')", "透明成图就绪");
      await assertFullSceneOnStage();
      const stagePoint = await ev(`(() => {
        const stage = document.querySelector('.dialogue-stage').getBoundingClientRect();
        return { x: Math.round(stage.x + stage.width / 2), y: Math.round(stage.y + stage.height / 2) };
      })()`);
      await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", ...stagePoint });
      await wait(`${actionOpacity} === '1'`, "悬停舞台显示图标");
      await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
      await wait(`${actionOpacity} === '0'`, "离开舞台后隐藏图标");
      await ev(`${expand}.focus()`);
      await wait(`${actionOpacity} === '1'`, "键盘聚焦显示图标");
      await ev(`${expand}.click()`);
      await wait("document.querySelector('.dialogue-scene-expanded-art')?.naturalWidth > 0", "展开画面原图就绪");
      const imageFit = await ev(`(() => {
        const dialog = document.querySelector('.dialogue-scene-expanded');
        const image = dialog.querySelector('.dialogue-scene-expanded-art');
        const bounds = image.getBoundingClientRect();
        return {
          fit: getComputedStyle(image).objectFit,
          ratioError: Math.abs(bounds.width / bounds.height - image.naturalWidth / image.naturalHeight),
          backdrop: getComputedStyle(dialog.parentElement).backgroundColor,
          background: getComputedStyle(dialog).backgroundColor,
          border: getComputedStyle(dialog).borderTopWidth,
          buttons: [...dialog.querySelectorAll('button')].map(button => button.getAttribute('aria-label')),
          nextVisible: ${visibleExpression(SEGMENTS[2].text)},
        };
      })()`);
      assert.equal(imageFit.fit, "contain");
      assert.ok(imageFit.ratioError < 0.01);
      assert.equal(imageFit.backdrop, "rgba(0, 0, 0, 0)");
      assert.equal(imageFit.background, "rgba(0, 0, 0, 0)");
      assert.equal(imageFit.border, "0px");
      assert.deepEqual(imageFit.buttons, ["关闭弹窗"]);
      assert.equal(imageFit.nextVisible, false, "看图不推进对白");
      assert.equal(await ev("getComputedStyle(document.querySelector('.dialogue-stage img[data-scene-art]')).visibility"), "hidden", "展开只显示一份成图");
      assert.equal(await ev("document.documentElement.hasAttribute('data-dialogue-scene-transition')"), false, "减少动效时直接切换");
      const sceneScreenshot = await cmd("Page.captureScreenshot", { format: "png" });
      fs.mkdirSync(testResultsDir, { recursive: true });
      fs.writeFileSync(path.join(testResultsDir, "expanded-scene-preview.png"), Buffer.from(sceneScreenshot.data, "base64"));
      await cmd("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
      await cmd("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
      await wait("!document.querySelector('.dialogue-scene-expanded') && !!document.querySelector('.dialogue-layout')", "Esc 返回双栏");
      await assertFullSceneOnStage();
      await wait(`document.activeElement === ${expand}`, "关闭后焦点回到展开图标");
      await ev(`${expand}.click()`);
      await wait("!!document.querySelector('.dialogue-scene-overlay')", "重新打开过场图");
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5, button: "left", clickCount: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 5, button: "left", clickCount: 1 });
      await wait("!document.querySelector('.dialogue-scene-overlay')", "点击图片外收起浮层");
      await assertFullSceneOnStage();

      await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
      await wait("document.querySelector('.dialogue-page')?.dataset.motion === 'full'", "启动完整动效");
      await ev(`(() => {
        const start = document.startViewTransition.bind(document);
        document.startViewTransition = update => {
          const result = start(update);
          result.ready.then(() => {
            const group = document.getAnimations().find(animation => animation.animationName?.includes('dialogue-scene-art'));
            if (!group) return;
            group.pause();
            group.currentTime = 0;
            window.__sceneAnimation = group;
          }, () => {});
          return result;
        };
      })()`);
      const framesDir = path.join(testResultsDir, 'scene-zoom-frames');
      const recordMotion = process.env.NOWADAYS_RECORD_SCENE_ZOOM === '1';
      if (recordMotion) fs.mkdirSync(framesDir, { recursive: true });
      let frameNumber = 0;
      const captureFrame = async (hold = 1) => {
        if (!recordMotion) return;
        const { data } = await cmd('Page.captureScreenshot', { format: 'png' });
        const bytes = Buffer.from(data, 'base64');
        for (let index = 0; index < hold; index += 1) {
          fs.writeFileSync(path.join(framesDir, `frame-${String(frameNumber++).padStart(3, '0')}.png`), bytes);
        }
      };
      const captureMotion = async (phase, steps) => {
        await wait(`!!window.__sceneAnimation && document.documentElement.dataset.dialogueSceneTransition === ${JSON.stringify(phase)}`, `画面${phase}共享动画`);
        assert.ok(await ev("window.__sceneAnimation.effect.getKeyframes().length >= 2"));
        if (phase === 'collapse') await assertFullSceneOnStage();
        const fractions = recordMotion ? Array.from({ length: steps }, (_, index) => index / steps) : [0.5];
        for (const fraction of fractions) {
          await ev(`new Promise(resolve => {
            const animation = window.__sceneAnimation;
            animation.currentTime = animation.effect.getTiming().duration * ${fraction};
            requestAnimationFrame(() => requestAnimationFrame(resolve));
          })`);
          await captureFrame();
        }
        await ev("window.__sceneAnimation.finish(); window.__sceneAnimation = null");
        await wait("!document.documentElement.hasAttribute('data-dialogue-scene-transition')", `画面${phase}结束`);
      };
      await captureFrame(12);
      await ev(`${expand}.click()`);
      await captureMotion('expand', 11);
      assert.equal(await ev("getComputedStyle(document.querySelector('.dialogue-stage img[data-scene-art]')).visibility"), "hidden");
      await captureFrame(23);
      await cmd("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
      await cmd("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
      await captureMotion('collapse', 8);
      await assertFullSceneOnStage();
      await captureFrame(12);
      await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      await wait("document.querySelector('.dialogue-page')?.dataset.motion === 'reduced'", "恢复逐句测试的减少动效设置");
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
      assert.deepEqual([first.background, second.background, third.background], ['', 'street', 'cafe'],
        "三句首次揭示时应依次显示默认、街道和咖啡馆背景");
      assert.match(second.plateSrc, /street/i, "读到街道首句时实际背景图片已加载");
      assert.match(third.plateSrc, /worldbook-images\/place-cafe/,
        `读到咖啡馆首句时实际显示专属背景：${JSON.stringify(frames.filter(frame => frame.background === 'cafe').slice(0, 5))}`);
      assert.equal(frames.some(frame => frame.background === 'street' &&
        !frame.texts.some(row => row.text.includes(SEGMENTS[1].text))), false, "停留在首句期间不能提前换到街道");
      await wait("Array.from(document.querySelectorAll('.dialogue-background img')).some(img => img.src.includes('place-cafe') && img.complete && img.naturalWidth > 0)", "离开过场图区间后显示咖啡馆专属图片");
      const leakedNext = frames.filter((frame) => String(frame.src).includes("sprite-two")
        && !(frame.texts ?? []).some((row) => String(row.text).includes(SEGMENTS[1].text)));
      assert.equal(leakedNext.length, 0, "预热帧不得被当作当前帧提前展示");
      assert.equal(frames.filter((frame) => String(frame.src).includes("sprite-three")).length, 0, "超时差分不得补播");

      const storyStyles = await ev(`(() => {
        const speech = document.querySelector('.dialogue-story-speech');
        const narration = document.querySelector('.dialogue-direction[data-story] .cue-text');
        return speech && narration ? {
          speech: speech.textContent,
          speechColor: getComputedStyle(speech).color,
          speechWeight: Number(getComputedStyle(speech).fontWeight),
          narrationColor: getComputedStyle(narration).color,
          narrationWeight: Number(getComputedStyle(narration).fontWeight),
        } : null;
      })()`);
      assert.equal(storyStyles?.speech, SEGMENTS[0].text, "只有引号对白使用强调样式");
      assert.notEqual(storyStyles.speechColor, storyStyles.narrationColor);
      assert.ok(storyStyles.speechWeight > storyStyles.narrationWeight);
      const screenshot = await cmd("Page.captureScreenshot", { format: "png" });
      fs.mkdirSync(testResultsDir, { recursive: true });
      fs.writeFileSync(path.join(testResultsDir, "story-dialogue-preview.png"), Buffer.from(screenshot.data, "base64"));

      await setLayout('avg');
      await cmd('Emulation.setDeviceMetricsOverride',{width:1440,height:840,deviceScaleFactor:1,mobile:false});
      await wait("document.querySelector('.theater-visible')?.textContent.includes('咖啡馆') && document.querySelector('.dialogue-theater-portrait img')?.naturalWidth > 0", "宽屏剧场单句与立绘");
      fs.writeFileSync(path.join(testResultsDir,'avg-solo-1440.png'),Buffer.from((await cmd('Page.captureScreenshot',{format:'png'})).data,'base64'));
      await setLayout('split');
      const cafeRemains = "[...document.querySelectorAll('[data-location-background] img.active')].at(-1)?.getAttribute('src')?.endsWith('/place-cafe') === true";
      await ev("document.querySelector('.dialogue-phone-trigger button').click()");
      await wait("!!document.querySelector('.dialogue-phone[role=dialog]')", "打开手机");
      assert.equal(await ev(cafeRemains), true, "手机打开期间冻结咖啡馆专属背景");
      await cmd("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
      await cmd("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
      await wait("!document.querySelector('.dialogue-phone[role=dialog]')", "关闭手机");
      await ev("document.querySelector('.dialogue-history-button').click()");
      await wait("!!document.querySelector('.dialogue-history-close')?.closest('[data-open]')", "打开历史回看");
      assert.equal(await ev(cafeRemains), true, "回看期间冻结咖啡馆专属背景");
      await ev("document.querySelector('.dialogue-history-close').click()");
      await wait("!document.querySelector('.dialogue-history-close')?.closest('[data-open]')", "关闭历史回看");

      await ev("[...document.querySelectorAll('.ui-dock-item')].find(item => item.textContent.includes('桌面')).click()");
      await wait("document.querySelector('.studio-shell')?.dataset.page === 'home'", "离开对话");
      holdInitialSnapshot = true;
      await ev("[...document.querySelectorAll('.ui-dock-item')].find(item => item.textContent.includes('对话')).click()");
      await until(() => !!initialSnapshotResponse, "首屏快照已请求");
      const stageCharacterVisible = "getComputedStyle(document.querySelector('.dialogue-character')).visibility === 'visible'";
      await wait("!!document.querySelector('.dialogue-stage[data-stage-loading]')", "舞台等待首屏快照");
      assert.equal(await ev(stageCharacterVisible), false, "历史快照到达前不闪现基础立绘");
      holdInitialSnapshot = false;
      json(initialSnapshotResponse, {
        ...messagePage(),
        items: [{ messageId: REPLY_ID, windowId: WINDOW_ID, sender: 'assistant', content: SEGMENTS.map(item => item.text).join('\n'),
          status: 'completed', sourcePlatform: 'nowadays', sequence: 2, createdAt: date, updatedAt: date }],
        segments: SEGMENTS,
        sceneImages: [{ taskId: 'cold-task', messageId: REPLY_ID, windowId: WINDOW_ID, status: 'succeeded', trigger: 'auto',
          layerMode: 'full_scene', startSegmentId: SEGMENTS[0].segmentId, endSegmentId: SEGMENTS[2].segmentId,
          result: { assetId: 'cold-scene' }, createdAt: date, updatedAt: date }],
      });
      await until(() => !!initialSceneResponse, "首屏成图已请求");
      assert.equal(await ev(stageCharacterVisible), false, "成图下载期间继续隐藏基础立绘");
      initialSceneResponse.writeHead(200, { 'content-type': 'image/png' });
      initialSceneResponse.end(scenePng);
      await wait("!!document.querySelector('.dialogue-stage[data-full-scene-ready] img[src$=cold-scene]')", "首屏显示已有成图");

      await ev("document.querySelector('.dialogue-history-button').click()");
      await wait("!!document.querySelector('.dialogue-history-close')?.closest('[data-open]')", "打开当前会话的历史");
      assert.equal(await ev("!!document.querySelector('.dialogue-history-filters select')"), false, "历史页没有来源切换");
      await ev("document.querySelector('.dialogue-history-close').click()");
      await wait("!document.querySelector('.dialogue-history-close')?.closest('[data-open]')", "关闭历史");
      await ev("document.querySelector('[aria-label=演出设置]').click()");
      await wait("!!document.querySelector('.dialogue-settings-options')", "进入演出设置");
      await ev("[...document.querySelectorAll('button')].find(b=>b.textContent==='查看旧记录').click()");
      await wait("document.querySelector('.dialogue-archives')?.textContent.includes('这里是户外的另一段对话。')", "旧窗口只供回看");
      await ev("document.querySelector('.dialogue-archives').closest('[role=dialog]').querySelector('[aria-label=关闭弹窗]').click()");
      await wait("!document.querySelector('.dialogue-archives')", "关闭旧记录");
      await ev("document.querySelector('.dialogue-settings-options').closest('[role=dialog]').querySelector('[aria-label=关闭弹窗]').click()");
      await wait("!document.querySelector('[role=dialog]')", "退出演出设置");
      assert.ok(await ev("!!document.querySelector('.dialogue-stage[data-full-scene-ready] img[src$=cold-scene]')"), "旧记录不接管主窗画面");

      // 模拟重新导入后主窗发生变化，仍覆盖跨窗口的背景失效与降级。
      await ev("[...document.querySelectorAll('.ui-dock-item')].find(item=>item.textContent.includes('桌面')).click()");
      await wait("!!document.querySelector('.studio-shell[data-page=home]')", "回到桌面");
      role.defaultWindowId = otherWindow.windowId;
      windowView.kind = "custom";
      otherWindow.kind = "main";
      await ev("[...document.querySelectorAll('.ui-dock-item')].find(item=>item.textContent.includes('对话')).click()");
      await wait(visibleExpression("这里是户外的另一段对话。"), "打开新的主窗");
      await wait("[...document.querySelectorAll('[data-location-background][data-background-category=outdoor] img.active')].some(img => img.src.includes('/outdoor-') && img.complete && img.naturalWidth > 0)", "专属图损坏时使用户外通用背景");
      assert.equal(await ev(cafeRemains), false, "另一个窗口不会沿用咖啡馆背景");

      async function setLayout(mode) {
        await ev("document.querySelector('[aria-label=演出设置]').click()");
        await wait("!!document.querySelector('select[aria-label=现场布局]')", "布局选项");
        await ev(`(() => { const select = document.querySelector('select[aria-label=现场布局]');
          select.value = '${mode}'; select.dispatchEvent(new Event('change', {bubbles:true})); })()`);
        await ev("document.querySelector('.dialogue-settings-options').closest('[role=dialog]').querySelector('[aria-label=关闭弹窗]').click()");
        await wait(`!!document.querySelector('.dialogue-layout[data-layout=${mode}]') && !document.querySelector('.dialogue-settings-options')`, "布局切换完成");
      }
      await ev(setInputExpression("#dialogue-draft", "待发送的草稿"));
      await setLayout('avg');
      await require('../helpers/theater-reply.cjs').verifyTheaterReply({cmd, ev, wait});
      assert.equal(await ev("document.querySelector('.theater-input-toggle').textContent"),"继续草稿");
      await ev("document.querySelector('.theater-input-toggle').click()");
      await ev("document.querySelector('.theater-writing .player-toggle').click()");
      await wait("!!document.querySelector('.theater-writing .player-line textarea')", "剧场分段原位展开");
      await ev("document.querySelector('.player-more').click()");
      await ev("document.querySelector('.player-options button').click()");
      await ev("document.querySelector('.player-options [data-kind=action]').click()");
      await wait("document.activeElement===document.querySelector('.player-line[data-kind=action] textarea')", "在当前段后插入并进入新段");
      await cmd("Input.insertText", { text: "我抬手挡着斜照进来的阳光，顺着她的目光往街对面望去。".repeat(8) });
      for (const [width,height] of [[1440,840],[1280,800],[720,540]]) {
        await cmd("Emulation.setDeviceMetricsOverride", {width,height,deviceScaleFactor:1,mobile:false});
        await wait(`(() => { const portrait=document.querySelector('.dialogue-theater-portrait').getBoundingClientRect();
          const send=document.querySelector('.dialogue-send').getBoundingClientRect();
          return portrait.height>0 && send.bottom<=innerHeight && send.right<=innerWidth; })()`, "剧场取景与发送按钮");
        await ev("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
        const shot = await cmd("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(testResultsDir, "avg-input-" + width + ".png"), Buffer.from(shot.data, "base64"));
        assert.ok(await ev(`['.dialogue-send','.theater-input-toggle','.player-toggle'].every(s=>{
          const el=document.querySelector(s), b=el.getBoundingClientRect();
          return [b.top+4,b.bottom-4].every(y=>el.contains(document.elementFromPoint(b.x+b.width/2,y)));
        })`), "剧场操作未受外层滚动容器遮挡 " + width);
        assert.ok(await ev("[...document.querySelectorAll('.theater-writing .player-lines, .theater-writing .dialogue-composer-actions')].every(el=>el.scrollWidth<=el.clientWidth+1)"), "剧场分段长文本无横向滚动");
      }
      await ev("document.querySelector('[aria-label=第2段更多]').click()");
      await ev("document.querySelector('[aria-label=移除第2段]').click()");
      await ev("document.querySelector('.player-toggle').click()");
      await ev(setInputExpression("#dialogue-draft", "待发送的草稿"));
      await setLayout('split');
      assert.equal(await ev("document.querySelector('#dialogue-draft').value"), "待发送的草稿");
      await setLayout('avg');
      await cmd("Emulation.setEmulatedMedia", {features:[{name:"prefers-reduced-motion", value:"no-preference"}]});
      await wait("document.querySelector('.dialogue-page').dataset.motion === 'full'", "启用逐字演出");
      assert.deepEqual(await ev("spriteRuns"), [], "减少动效、回看、迟到与恢复时均不补播");
      const sameStream = chatStream;
      submission = null;
      await ev("document.querySelector('.dialogue-send').click()");
      await until(() => submission, "剧场发送");
      emit({type:"execution_started",executionId:"avg-exec",messageIds:[USER_ID],triggerType:"user_message"});
      const longText = "半句切换后继续阅读。".repeat(30);
      emit({type:"message_segments",executionId:"avg-exec",replyMessageId:"avg-reply",partial:false,
        segments:[{...SEGMENTS[0],messageId:"avg-reply",segmentId:"avg-line",spriteAssetId:"sprite-one",spriteMotion:"lean",text:longText,endOffset:longText.length}]});
      emit({type:"message_completed",executionId:"avg-exec",replyMessageId:"avg-reply"});
      const shown = "document.querySelector('[data-segment-id=avg-line] .theater-visible')?.textContent.length";
      await wait(`${shown} > 1`, "末句正在逐字揭示");
      const count = await ev(shown);
      const lineBox = "document.querySelector('[data-segment-id=avg-line] .theater-type').getBoundingClientRect()";
      const before = await ev("(()=>{const r="+lineBox+";return [r.top,r.height]})()");
      await wait(shown+" > "+(count+8), "跨过多个字仍保留整句排版");
      const during = await ev("(()=>{const r="+lineBox+";return [r.top,r.height]})()");
      assert.ok(during.every((value,i)=>Math.abs(value-before[i])<0.5),"打字期间正文基线与排版高度保持在同一个像素内");
      await setLayout('split');
      await setLayout('avg');
      const after = await ev(shown);
      assert.ok(after >= count && after < longText.length, "切换保持段内阅读位置");
      assert.equal(chatStream, sameStream, "沿用原事件流");
      assert.equal(await ev("!!document.querySelector('#dialogue-draft')"), false, "末字前保持输入关闭");
      await ev("document.querySelector('.dialogue-advance-primary').click()");
      await wait("!!document.querySelector('#dialogue-draft')", "显全末句后恢复输入");
      assert.equal(await ev(shown), longText.length);
      assert.deepEqual(await ev("spriteRuns"), [{motion:'sprite-lean',speaker:null,target:'IMG'}], "剧场换表情只动一次，跨布局、补全台词不重播");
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
