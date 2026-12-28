import assert from "node:assert/strict";
import test from "node:test";
import { listen } from "../../../backend/src/bootstrap/app.js";
import { SceneLedgerStore } from "../../../backend/src/storage/conversation/scene-ledger-store.js";
import { createFixtureWithModel, ScriptedChatModel, withStorage } from "../../../backend/tests/fixtures/conversation-fixture.js";
import { loadFeed, loadUpcoming, type FeedData } from "../../renderer/src/feed/data";
import type { RoleListItem } from "../../renderer/src/types";

const shareFor = (feed: FeedData, roleId: string, id: string) =>
  feed.activities.find(activity => activity.roleId === roleId && activity.sharedMessageId === id)?.sharedMessage;

for (const channel of ["scene", "phone"] as const) test(`动态按渠道展示主对话分享（${channel}），安排可独立读取`, { timeout: 20_000 }, async () => {
  const model = new ScriptedChatModel([
    [
      { type: "tool_call", callId: "outfit-1", name: "state_update", arguments: { patch: { outfitDecision: "穿着测试用短外套" } } },
      { type: "tool_call", callId: "share-1", name: "autonomy_share", arguments: { content: "测试分享的真实消息。" } },
      { type: "completed", stopReason: "tool_calls" },
    ],
    [
      { type: "text_delta", text: "整理完成。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  const fixture = createFixtureWithModel(model);
  const originalFetch = globalThis.fetch;
  try {
    if (channel === "scene") withStorage(fixture, ({ business }) => {
      const ledger = new SceneLedgerStore(business.db, fixture.roleId);
      const current = ledger.getWindowState(fixture.windowId, "chat");
      ledger.saveWindowState({
        windowId: fixture.windowId, state: { ...current.state, contactPresence: "face_to_face" },
        expectedVersion: current.version, now: new Date().toISOString(),
      });
    });
    fixture.app.services.autonomy.scheduleWake(fixture.roleId, {
      wakeAt: new Date(Date.now() + 400).toISOString(), intent: "整理资料",
    });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !fixture.app.services.autonomy.listActivities(fixture.roleId).some(item => item.status === "completed")) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    const activity = fixture.app.services.autonomy.listActivities(fixture.roleId)[0];
    assert.ok(activity?.sharedMessageId);
    assert.notEqual(activity.windowId, fixture.windowId);
    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const roles = ((await (await originalFetch(`${base}/v1/roles`)).json()) as { items: RoleListItem[] }).items
      .filter(role => role.roleId === fixture.roleId);
    globalThis.fetch = (input, init) => originalFetch(new URL(String(input), base), init);
    const feed = await loadFeed(roles, new AbortController().signal);
    const share = shareFor(feed, fixture.roleId, activity.sharedMessageId);
    assert.equal(share?.channel, channel);
    assert.equal(share?.content, channel === "phone" ? "收到新短信" : "测试分享的真实消息。");
    assert.equal(share?.windowId, fixture.windowId);
    const actions = feed.activities.find(item => item.activityId === activity.activityId)?.actions;
    if (channel === "phone") {
      assert.deepEqual(actions, []);
      assert.doesNotMatch(JSON.stringify(feed), /测试分享的真实消息|测试用短外套/);
    } else {
      assert.ok(actions?.some(item => item.outfitDescription === "穿着测试用短外套"));
    }
    const schedule = await loadUpcoming(roles, new AbortController().signal);
    assert.ok(schedule.wakes.some(wake => wake.wakeId === activity.wakeId));
    assert.ok(feed.activities.every(item => !Object.hasOwn(item, 'summary')));
    assert.ok(feed.tasks.every(item => !Object.hasOwn(item, 'goal')));

    globalThis.fetch = (input, init) => String(input).includes('/v1/role-exchanges')
      ? Promise.resolve(new Response(JSON.stringify({ error: { message: '往来读取失败' } }), { status: 503 }))
      : originalFetch(new URL(String(input), base), init);
    await assert.rejects(loadFeed(roles, new AbortController().signal), /往来读取失败/);
    const upcoming = await loadUpcoming(roles, new AbortController().signal);
    assert.ok(upcoming.wakes.some(wake => wake.wakeId === activity.wakeId));
  } finally {
    globalThis.fetch = originalFetch;
    await fixture.close();
  }
});

test("不同角色使用相同消息编号时，分享内容仍按角色隔离", async () => {
  const originalFetch = globalThis.fetch;
  const roles: RoleListItem[] = ["a", "b"].map(roleId => ({
    roleId, displayName: roleId, status: "ready", initError: null, defaultWindowId: `window-${roleId}`,
  }));
  globalThis.fetch = async input => {
    const url = new URL(String(input), "http://test.local");
    const roleId = /^\/v1\/roles\/([^/]+)/.exec(url.pathname)?.[1] ?? "";
    let body: unknown = { items: [] };
    if (url.pathname.endsWith('/state')) body = { state: {}, stateVersion: 1, updatedAt: '' };
    if (url.pathname.endsWith('/autonomy/activities')) body = { items: [{
      activityId: 'same-activity', roleId, wakeId: 'same-wake', taskId: 'same-task', windowId: 'autonomy',
      status: 'completed', summary: null, sharedMessageId: 'same-message', startedAt: '2026-11-01T00:00:00Z', finishedAt: null,
      sharedMessage: { messageId: 'same-message', windowId: `window-${roleId}`, content: `角色 ${roleId} 的分享`, createdAt: '2026-11-01T00:00:00Z' },
    }] };
    if (url.pathname.endsWith('/messages/same-message')) body = { message: {
      messageId: 'same-message', windowId: `window-${roleId}`, content: `角色 ${roleId} 的分享`, createdAt: '2026-11-01T00:00:00Z',
    }, segments: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const feed = await loadFeed(roles, new AbortController().signal);
    assert.equal(shareFor(feed, 'a', 'same-message')?.content, '角色 a 的分享');
    assert.equal(shareFor(feed, 'b', 'same-message')?.content, '角色 b 的分享');
  } finally { globalThis.fetch = originalFetch; }
});

test("分享随活动分页更新，缺失不阻断其他动态且轮询无需逐条请求", async () => {
  const originalFetch = globalThis.fetch;
  const roles = ["a", "b"].map(roleId => ({
    roleId, displayName: roleId, status: "ready", initError: null, defaultWindowId: `window-${roleId}`,
  })) as RoleListItem[];
  let revision = 0;
  let fail = false;
  let messageRequests = 0;
  let scheduleRequests = 0;
  globalThis.fetch = async (input, init) => {
    if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const url = new URL(String(input), "http://test.local");
    const roleId = /^\/v1\/roles\/([^/]+)/.exec(url.pathname)?.[1] ?? "";
    if (url.pathname.includes('/messages/')) messageRequests++;
    if (fail && url.pathname === '/v1/role-exchanges') return new Response('{}', { status: 503 });
    let body: unknown = { items: [] };
    if (url.pathname.endsWith('/state')) body = { state: {} };
    if (url.pathname.endsWith('/autonomy/wakes')) {
      scheduleRequests++;
      body = { items: [{ wakeId: `wake-${roleId}`, roleId }] };
    }
    if (url.pathname.endsWith('/autonomy/activities')) {
      assert.equal(url.searchParams.get('view'), 'feed');
      const all = Array.from({ length: roleId === 'a' ? 501 : 1 }, (_, index) => {
        const id = `message-${index}`;
        return { activityId: `activity-${index}`, roleId, sharedMessageId: id,
          sharedMessage: index === 0 && roleId === 'a' && revision === 0 ? null : {
            messageId: id, windowId: `window-${roleId}`, content: `${roleId}-${index}-${revision}`, createdAt: '2026-11-01T00:00:00Z',
          } };
      });
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      body = { items: all.slice(offset, offset + limit) };
    }
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const first = await loadFeed(roles, new AbortController().signal);
    assert.equal(shareFor(first, 'a', 'message-0'), null);
    assert.equal(shareFor(first, 'b', 'message-0')?.content, 'b-0-0');
    assert.equal(first.activities.length, 502);
    const schedule = await loadUpcoming(roles, new AbortController().signal);
    assert.equal(schedule.wakes.length, 2);
    assert.equal(scheduleRequests, roles.length, "每个角色的安排只读一份，时间线复用同一份数据");
    revision = 1;
    const updated = await loadFeed(roles, new AbortController().signal);
    assert.equal(shareFor(updated, 'a', 'message-0')?.content, 'a-0-1');
    assert.equal(shareFor(updated, 'a', 'message-500')?.content, 'a-500-1');
    assert.equal(messageRequests, 0);
    fail = true;
    await assert.rejects(loadFeed(roles, new AbortController().signal));
    fail = false;
    const aborted = new AbortController(); aborted.abort();
    await assert.rejects(loadFeed(roles, aborted.signal), { name: 'AbortError' });
    revision = 2;
    const recovered = await loadFeed(roles, new AbortController().signal);
    assert.equal(shareFor(recovered, 'a', 'message-0')?.content, 'a-0-2');
    assert.equal(messageRequests, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("直接对话真实行动与非分享自主活动均可经 HTTP 接入 loadFeed", { timeout: 20_000 }, async () => {
  const model = new ScriptedChatModel([
    // 轮次1-2：非分享自主活动（自由生活：写日记 + 更新状态，均进入动态）
    [
      { type: "tool_call", callId: "auto-d-1", name: "memory_write", arguments: { action: "diary", content: "# 独自喝茶\n整理了一下书签。" } },
      { type: "tool_call", callId: "auto-s-1", name: "state_update", arguments: { patch: { mood: "独处很放松" } } },
      { type: "completed", stopReason: "tool_calls" },
    ],
    [
      { type: "text_delta", text: "记好了。" },
      { type: "completed", stopReason: "stop" },
    ],
    // 轮次3-4：直接对话真实行动（写日记 + 调整近况：仅日记入动态，对话状态更新不入动态）
    [
      { type: "tool_call", callId: "d-1", name: "memory_write", arguments: { action: "diary", content: "# 今晚微风\n出门走了一圈，心情放松。" } },
      { type: "tool_call", callId: "s-1", name: "state_update", arguments: { patch: { mood: "充实的一天" } } },
      { type: "completed", stopReason: "tool_calls" },
    ],
    [
      { type: "text_delta", text: "已经记到日记和近况里了。" },
      { type: "completed", stopReason: "stop" },
    ],
    // 轮次5-6：直接对话仅更新状态，不产生对话行动卡片
    [
      { type: "tool_call", callId: "s-only", name: "state_update", arguments: { patch: { note: "仅对话状态改变" } } },
      { type: "completed", stopReason: "tool_calls" },
    ],
    [
      { type: "text_delta", text: "嗯，记在心里了。" },
      { type: "completed", stopReason: "stop" },
    ],
  ]);
  const fixture = createFixtureWithModel(model);
  const originalFetch = globalThis.fetch;
  try {
    fixture.app.services.autonomy.scheduleWake(fixture.roleId, {
      wakeAt: new Date(Date.now() + 250).toISOString(),
      intent: "整理书签",
    });
    const wakeDeadline = Date.now() + 10_000;
    while (
      Date.now() < wakeDeadline &&
      !fixture.app.services.autonomy.listActivities(fixture.roleId).some(item => item.status === "completed")
    ) {
      await new Promise(resolve => setTimeout(resolve, 40));
    }

    const port = await listen(fixture.app.server, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const submitRes = await originalFetch(`${base}/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "帮我写下今晚的感受。", submissionId: "feed-int-chat-1", source: "nowadays" }),
    });
    assert.equal(submitRes.status, 201);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const res = await originalFetch(`${base}/v1/roles/${fixture.roleId}/feed/actions`);
      const body = (await res.json()) as { items: Array<{ status: string; actions: Array<{ label: string }> }> };
      if (body.items.some(item => item.status === "completed")) break;
      await new Promise(resolve => setTimeout(resolve, 40));
    }

    // 再发一轮仅执行 state_update 的对话，等待模型回复完成
    const submitStateOnly = await originalFetch(`${base}/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "状态同步一下就好。", submissionId: "feed-int-chat-2", source: "nowadays" }),
    });
    assert.equal(submitStateOnly.status, 201);
    const stateOnlyDeadline = Date.now() + 10_000;
    while (Date.now() < stateOnlyDeadline) {
      const msgs = (await (await originalFetch(`${base}/v1/roles/${fixture.roleId}/windows/${fixture.windowId}/messages`)).json()) as {
        items: Array<{ content: string }>;
      };
      if (msgs.items.some(m => m.content.includes("记在心里了"))) break;
      await new Promise(resolve => setTimeout(resolve, 40));
    }

    const roles = ((await (await originalFetch(`${base}/v1/roles`)).json()) as { items: RoleListItem[] }).items
      .filter(role => role.roleId === fixture.roleId);
    globalThis.fetch = (input, init) => originalFetch(new URL(String(input), base), init);
    const feed = await loadFeed(roles, new AbortController().signal);
    const nonShareAct = feed.activities.find(item => item.sharedMessageId === null);
    assert.ok(nonShareAct);
    const actLabels = nonShareAct.actions?.map(item => item.label) ?? [];
    assert.ok(actLabels.includes("写了日记《独自喝茶》"));
    assert.ok(actLabels.includes("近况 · 独处很放松"));
    assert.equal(nonShareAct.actions?.find(item => item.kind === "state")?.dailyText, "独处很放松");
    assert.equal(feed.dialogueActions.length, 1);
    const labels = feed.dialogueActions[0]!.actions.map(item => item.label);
    assert.ok(labels.includes("写了日记《今晚微风》"));
    assert.equal(labels.some(l => l.includes("充实的一天") || l.includes("仅对话状态改变")), false);
  } finally {
    globalThis.fetch = originalFetch;
    await fixture.close();
  }
});
