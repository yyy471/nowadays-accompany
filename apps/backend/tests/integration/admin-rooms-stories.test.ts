import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { PendingAction } from "../../src/application/role/admin-delegation.js";
import { createRoomsTool } from "../../src/application/role/admin-rooms.js";
import { createStoriesTool } from "../../src/application/role/admin-stories.js";
import { createRoomFixture } from "../fixtures/room-fixture.js";
import { demoProject } from "../fixtures/story-fixture.js";
import { createFixture } from "../fixtures/story-models.js";

function context({ roleId, windowId }: { roleId: string; windowId: string }) {
  return { roleId, windowId, executionId: randomUUID(), taskId: null, toolCallId: randomUUID(), signal: new AbortController().signal };
}

function pending(action: unknown) {
  assert.ok(action instanceof PendingAction);
  assert.doesNotMatch(action.summary, /[\r\n\u2028\u2029]/u);
  return action;
}

test("管理群聊先核对成员、版本与渠道，点名只发邀请，直聊不返回群原话或背景", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { roles, rooms } = f.app.services;
  const tool = createRoomsTool(rooms, id => roles.getRole(id).displayName, id => f.app.services.resources.listBindings(id));
  const run = async (args: Record<string, unknown>) => tool.prepare(args, context(f));
  assert.equal(tool.inputSchema.type, "object");
  await assert.rejects(run({ action: "list", roleIds: [f.roleId] }), { name: "ZodError" });
  const create = { action: "create", roleIds: [f.roleId, f.secondId], channel: "phone", name: "驿站", premise: "群内背景\n仅在群内" };
  await assert.rejects(run({ ...create, roleIds: [f.roleId, f.roleId] }), { code: "ROOM_DUPLICATE_MEMBER" });
  const preview = pending(await run(create));
  assert.match(preview.summary, /群消息.*晓枫.*群内背景/u);
  assert.deepEqual(rooms.list(), []);
  assert.doesNotMatch(JSON.stringify(await preview.run(context(f))), /群内背景/u);
  const { roomId, metadataRevision } = rooms.list()[0]!;
  const original = rooms.view(roomId);
  assert.equal(original.stageEvidencePolicy, "isolated");
  assert.equal(original.premise, create.premise);
  assert.equal(original.channel, "phone");
  const rename = { action: "rename", roomId, metadataRevision, name: "末班车" };
  const renaming = pending(await run(rename));
  assert.equal(rooms.view(roomId).name, create.name);
  await renaming.run(context(f));
  assert.match(JSON.stringify(await run({ action: "list" })), /末班车/u);
  await assert.rejects(run(rename), { code: "ROOM_STATE_CHANGED" });
  const nominate = { action: "nominate", roomId, roleId: f.secondId, expectedVersion: original.version };
  await assert.rejects(run({ ...nominate, roleId: randomUUID() }), { code: "ROOM_STATE_CHANGED" });
  const invite = pending(await run(nominate));
  assert.match(invite.summary, /群消息.*晓枫.*费用/u);
  assert.doesNotMatch(invite.summary, /自动绘影/u);
  assert.deepEqual(rooms.view(roomId).turns, []);
  const receipt = await invite.run(context(f));
  assert.match(JSON.stringify(receipt), new RegExp(f.secondId));
  assert.ok(rooms.view(roomId).version > original.version);
  await assert.rejects(run(nominate), { code: "ROOM_STATE_CHANGED" });
  const state = await run({ action: "get", roomId });
  assert.doesNotMatch(JSON.stringify(state), /群内背景|听见了|turns|ledger|history|premise|directorResourceId/u);
});

test("现场点名绑定独立的阶段策略和服务配置，确认行说明群内容、服饰图和额外费用", t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { roles, rooms } = f.app.services;
  const room = rooms.create("海湾", [f.roleId]);
  const { roomId, version, policyRevision } = room;
  let referenceLimit = 0;
  const tool = createRoomsTool(rooms, id => roles.getRole(id).displayName, id => ({ id, referenceLimit, key: "PRIVATE" }));
  const nominate = () => pending(tool.prepare({ action: "nominate", roomId, roleId: f.roleId, expectedVersion: version }, context(f)));
  const isolated = nominate();
  assert.match(isolated.summary, /不推进主线阶段.*自动绘影.*群内内容.*服饰参考图.*已授权的世界书参考图.*计费/u);
  assert.doesNotMatch(isolated.summary, /PRIVATE/u);
  const review = rooms.setStagePolicy(roomId, "allow_main_review", policyRevision);
  assert.equal(rooms.view(roomId).version, version);
  const changed = nominate();
  assert.notEqual(changed.version, isolated.version);
  assert.match(changed.summary, /需人工复核/u);
  rooms.setStagePolicy(roomId, "allow_main_auto_apply", review.policyRevision);
  const automatic = nominate();
  assert.match(automatic.summary, /自动推进主线阶段/u);
  assert.notEqual(automatic.version, changed.version);
  referenceLimit = 2;
  assert.notEqual(nominate().version, automatic.version);
  assert.equal(rooms.view(roomId).pending, null);
});

test("共享书只列本群成员可见条目数量，重新选择要核对来源、整库修订和房间版本", async t => {
  const f = createRoomFixture();
  t.after(() => f.close());
  const { roles, rooms } = f.app.services;
  const tool = createRoomsTool(rooms, id => roles.getRole(id).displayName, id => f.app.services.resources.listBindings(id));
  const run = async (args: Record<string, unknown>) => tool.prepare(args, context(f));
  const book = { id: "dock", name: "港志", enabled: true, entries: [
    { id: "jetty", title: "栈桥", content: "凭票上船", keywords: ["码头"], visibility: "known" as const, enabled: true },
    { id: "secret", title: "内幕", content: "作者私密", keywords: ["暗号"], visibility: "author_only" as const, enabled: true },
  ] };
  for (const id of [f.roleId, f.secondId]) roles.putWorldbooks(id, 0, [book]);
  const { roomId, version } = rooms.create("渡口", [f.roleId]);
  const selected = { roleId: f.roleId, bookId: book.id, revision: 1 };
  assert.deepEqual(await run({ action: "worldbooks", roomId }), { version, total: 1, nextOffset: null,
    items: [{ ...selected, name: book.name, entryCount: 1 }] });
  const share = { action: "set_worldbook", roomId, sharedWorldbook: selected, expectedVersion: version };
  await assert.rejects(run({ ...share, sharedWorldbook: { ...selected, roleId: f.secondId } }), { code: "ROOM_WORLDBOOK_UNAVAILABLE" });
  pending(await run(share));
  assert.equal(rooms.view(roomId).sharedWorldbook, null);
  roles.putWorldbooks(f.roleId, 1, [book]);
  await assert.rejects(run(share), { code: "ROOM_WORLDBOOK_UNAVAILABLE" });
  const preview = pending(await run({ ...share, sharedWorldbook: { ...selected, revision: 2 } }));
  assert.match(preview.summary, /港志.*全群/u);
  const receipt = await preview.run(context(f));
  assert.doesNotMatch(JSON.stringify(receipt), /凭票上船|作者私密|暗号/u);
  assert.equal(rooms.view(roomId).sharedWorldbook?.revision, 2);
  await assert.rejects(run({ ...share, sharedWorldbook: null }), { code: "ROOM_STATE_CHANGED" });
  const remove = pending(await run({ ...share, expectedVersion: rooms.view(roomId).version, sharedWorldbook: null }));
  await remove.run(context(f));
  assert.equal(rooms.view(roomId).sharedWorldbook, null);
});

test("构想须完整核对，不能在共创过程中覆盖草稿，超长时引导桌面保存", async t => {
  const f = createFixture([[
    { type: "text_delta", text: "我们可以继续。\n@@\n沿用" },
    { type: "completed", stopReason: "stop" },
  ]]);
  t.after(() => f.close());
  const { stories } = f.app.services;
  const tool = createStoriesTool(stories);
  const ctx = context(f);
  const writer = { resourceId: stories.list().models[0]!.resourceId, modelName: "offline-chat" };
  const draft = { ...demoProject({ writer }), message: "继续聊聊。" };
  const { revision } = stories.project(0, draft);
  const idea = "潮".repeat(499) + "🌊";
  const prepare = (value: string) => tool.prepare({ action: "save_draft", revision, idea: value }, ctx);
  const discussing = stories.narrator.discuss(draft, ctx.signal);
  assert.partialDeepStrictEqual(tool.prepare({ action: "project" }, ctx), { busy: true });
  assert.throws(() => prepare(idea), { code: "STORY_BUSY" });
  await discussing;
  assert.throws(() => prepare(idea + "尾"), { code: "ADMIN_STORY_IDEA_TOO_LONG", message: /桌面/u });
  assert.deepEqual(stories.list().project.draft, draft);
  const action = pending(prepare(idea));
  assert.ok(action.summary.includes(idea));
  assert.match(action.summary, /清除.*恢复点/u);
  await action.run(ctx);
  assert.equal(stories.list().project.draft?.idea, idea);
});

test("共创草稿只改构想，保留企划、锁定原文和未发送输入，试画复核参考图并只计一次费用", async t => {
  const sent: number[] = [];
  const f = createFixture([], { storyImageGenerator: async task => {
    sent.push(task.references.length);
    task.usage(11, 22, 0.12);
    return { media: "image/png", data: Buffer.from("test-image") };
  } });
  t.after(() => f.close());
  const { stories } = f.app.services;
  const tool = createStoriesTool(stories);
  const run = async (args: Record<string, unknown>) => tool.prepare(args, context(f));
  assert.equal(tool.inputSchema.type, "object");
  const first = pending(await run({ action: "save_draft", revision: 0, idea: "初稿" }));
  assert.equal(stories.list().project.draft, null);
  await first.run(context(f));
  await assert.rejects(run({ action: "proof", revision: 1 }), { code: "STORY_PLAN_REQUIRED" });
  const painter = { resourceId: stories.list().models[0]!.resourceId, modelName: "gpt-image-2.6-sunburst" };
  const draft = { ...demoProject({ painter }), message: "未发的共创输入" };
  const saved = stories.project(1, draft);
  const idea = "寄信到港口。";
  const update = { action: "save_draft", revision: saved.revision, idea };
  await assert.rejects(run({ ...update, plan: null }), { name: "ZodError" });
  const result = await pending(await run(update)).run(context(f));
  assert.deepEqual(stories.list().project.draft, { ...draft, idea });
  assert.doesNotMatch(JSON.stringify([result, await run({ action: "project" })]), /票价两元|未发的共创输入|寄信到港口/u);
  await assert.rejects(run(update), { code: "STORY_VERSION_CONFLICT" });
  const data = await sharp({ create: { width: 32, height: 32, channels: 3, background: "blue" } }).png().toBuffer();
  const { revision } = await stories.reference(saved.revision + 1, "data:image/png;base64," + data.toString("base64"));
  const preview = await run({ action: "proof_preview", revision });
  assert.doesNotMatch(JSON.stringify(preview), /base64|未发的共创输入|endpoint|票价两元/u);
  const proof = pending(await run({ action: "proof", revision }));
  assert.match(proof.summary, /参考图.*试画一张.*计费/u);
  assert.deepEqual(sent, []);
  const processing = proof.run(context(f));
  assert.throws(() => tool.prepare({ ...update, revision }, context(f)), { code: "STORY_BUSY" });
  const receipt = await processing;
  assert.deepEqual(sent, [1]);
  assert.deepEqual(receipt, await run({ action: "project" }));
  assert.equal(stories.list().project.draft?.proof?.asCover, false);
  assert.equal(stories.list().project.proofCosts?.requests, 1);
  await assert.rejects(run({ action: "proof", revision }), { code: "STORY_VERSION_CONFLICT" });
});

test("故事续写从最新正文追加一轮，不发送玩家输入，遇到选择交还玩家，不重复生成", async t => {
  const f = createFixture([[
    { type: "text_delta", text: '【船长】“你们两个，只有一个名额。”\n@@\n{"beat":"船长拒绝加人","invite":true}' },
    { type: "completed", stopReason: "stop" },
  ]]);
  t.after(() => f.close());
  const { stories } = f.app.services;
  const tool = createStoriesTool(stories);
  const run = async (args: Record<string, unknown>) => tool.prepare(args, context(f));
  const writer = { resourceId: stories.list().models[0]!.resourceId, modelName: "offline-chat" };
  const book = stories.publish(stories.project(0, demoProject({ writer })).revision);
  stories.progress(book.id, book.revision, { ...book.progress, draft: "玩家未发送输入" });
  assert.match(JSON.stringify(await run({ action: "list" })), /小镇末班车/u);
  const args = { action: "continue", storyId: book.id, revision: book.revision };
  await assert.rejects(run({ ...args, text: "替玩家回答" }), { name: "ZodError" });
  const first = pending(await run(args));
  stories.progress(book.id, book.revision, { ...book.progress, offset: 1, draft: "玩家未发送输入" });
  const plan = pending(await run(args));
  assert.notEqual(plan.version, first.version);
  assert.match(plan.summary, /移动书签.*offline-chat.*计费/u);
  assert.equal(stories.detail(book.id).costs.requests, 0);
  const receipt = await plan.run(context(f));
  const after = stories.detail(book.id);
  assert.equal(after.progress.draft, "玩家未发送输入");
  assert.equal(after.progress.turnId, after.turns.at(-1)!.id);
  assert.equal(after.awaitingChoice, true);
  assert.deepEqual(receipt, await run({ action: "get", storyId: book.id }));
  assert.doesNotMatch(JSON.stringify(receipt), /未发送输入|只有一个名额|锁定|票价两元|endpoint|world/u);
  await assert.rejects(run(args), { code: "STORY_VERSION_CONFLICT" });
  await assert.rejects(run({ ...args, revision: after.revision }), { code: "STORY_CHOICE_REQUIRED" });
  assert.equal(stories.detail(book.id).costs.requests, 1);
});
