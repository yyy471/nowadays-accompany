import test from "node:test";
import { randomUUID } from "node:crypto";
import { StoryStore } from "../../src/storage/story/story-store.js";
import { storyPageSize, type StoryHit, type StoryTurn } from "../../src/domain/story.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { createFixture } from "../fixtures/story-models.js";
import { start, api, errorCode } from "../fixtures/fixture-http.js";
import { demoProject } from "../fixtures/story-fixture.js";
import { identity } from "../../src/domain/model-directory.js";

test("长篇按轮分页，读取和改写只返回一页，旧书签、回看和按人查脉络互不改写进度", async t => {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const base = await start(fixture);
  const service = fixture.app.services.stories;
  const writer = identity(service.list().models.find(row => row.modelName === "offline")!);
  service.project(0, demoProject({ writer }));
  const created = await api(base, "POST", "/v1/stories", { revision: 1 });
  const id = String(created.body.id);
  const route = "/v1/stories/" + id;
  const source = new StoryStore(path.join(fixture.root, "data", "stories", id), false);
  const turns = [source.latest()];
  const total = storyPageSize * 2 + 1;
  try {
    for (let sequence = 2; sequence <= total; sequence++) {
      const turn = { ...turns[0]!, id: randomUUID(), sequence,
        people: sequence % 3 === 0 ? ["旅人"] : [], frames: [{ speaker: "", text: "原文第" + sequence + "轮" }, { speaker: "旅人", text: "同轮对白" }] };
      turns.push(turn);
      source.addTurn(turn, null);
    }
  } finally { source.close(); }
  const mark = { ...service.detail(id).progress, turnId: turns.at(-1)!.id, frame: 1, offset: 1 };
  service.progress(id, 1, mark);
  const opened = await api(base, "POST", route + "/open");
  assert.deepEqual(opened.body.turns, turns.slice(-storyPageSize));
  assert.equal(opened.body.nextBefore, storyPageSize + 2);
  assert.equal(opened.body.nextAfter, null);
  assert.doesNotMatch(opened.raw, /原文第2轮/);
  const page = route + "/volumes/1";
  const earlier = await api(base, "GET", page + "?before=" + opened.body.nextBefore);
  const first = await api(base, "GET", page + "?before=" + earlier.body.nextBefore);
  assert.equal(first.body.nextBefore, null);
  assert.deepEqual([first, earlier, opened].flatMap(r => (r.body.items ?? r.body.turns) as StoryTurn[]), turns);
  const target = await api(base, "GET", page + "?after=2&limit=2");
  assert.deepEqual(target.body.items, turns.slice(2, 4));
  assert.equal(target.body.nextBefore, 3);
  assert.equal(target.body.nextAfter, 4);
  const thread = await api(base, "GET", route + "/thread?limit=2&person=" + encodeURIComponent("旅人"));
  assert.deepEqual((thread.body.items as StoryTurn[]).map(row => row.sequence), [21, 24]);
  assert.equal(thread.body.nextBefore, 21);
  assert.doesNotMatch(thread.raw, /同轮对白/);
  const find = (query: object) => api(base, "POST", route + "/search", { revision: 1, before: total, keyword: "原文", limit: 2, ...query });
  const hits = await find({ volume: 1, person: "旅人" });
  assert.deepEqual(hits.body.items, [24, 21].map(sequence => ({ sequence, frame: 0, speaker: "", volume: 1,
    id: turns[sequence - 1]!.id, excerpt: "原文第" + sequence + "轮" })));
  assert.equal(hits.body.nextBefore, 21);
  assert.doesNotMatch(hits.raw, /同轮对白|原文第25轮|frames/);
  const next = await find({ before: hits.body.nextBefore, keyword: "对白", person: "旅人", limit: 10 });
  const matches = next.body.items as StoryHit[];
  assert.deepEqual(matches.map(i => i.sequence), [18, 15, 12, 9, 6, 3]);
  assert.equal(matches[0]!.frame, 1);
  assert.equal(matches[0]!.speaker, "旅人");
  assert.equal(next.body.nextBefore, null);
  assert.deepEqual((await find({ keyword: "%_" })).body.items, []);
  assert.equal(((await find({ keyword: "", volume: 1 })).body.items as StoryHit[]).length, 2);
  assert.equal((await find({ before: 0 })).status, 400);
  assert.equal((await find({ keyword: "  " })).status, 400);
  assert.equal((await find({ volume: 99 })).status, 404);
  assert.deepEqual(service.detail(id).progress, mark);
  for (const query of ["?before=0", "?after=-1", "?before=3&after=1", "?limit=41"]) {
    assert.equal((await api(base, "GET", page + query)).status, 400);
  }
  assert.equal((await api(base, "GET", route + "/volumes/2")).status, 404);
  const edit = await api(base, "PATCH", route, { revision: 1, edit: { kind: "rename", title: "长篇" } });
  assert.deepEqual(edit.body.turns, turns.slice(-storyPageSize));
  assert.equal((await api(base, "GET", page + "?revision=1")).status, 409);
  assert.equal((await api(base, "GET", route + "/thread?revision=1")).status, 409);
  assert.equal((await find({})).status, 409);
  service.progress(id, 2, { ...mark, turnId: turns[1]!.id });
  const restored = service.detail(id);
  assert.equal(restored.turns[0]!.id, turns[1]!.id);
  assert.equal(restored.nextAfter, storyPageSize + 1);
  assert.equal(restored.nextBefore, 2);
  assert.deepEqual((await api(base, "GET", route + "/progress")).body, { sequence: 2, volume: 1, novel: mark.novel });
  const forward = service.history(id, 1, { revision: 2, after: restored.nextAfter });
  assert.deepEqual([...restored.turns, ...forward.items], turns.slice(1));
  assert.equal(forward.nextAfter, null);
  assert.equal(service.detail(id).progress.turnId, turns[1]!.id, "补页不移动旧书签");
});

test("创作设置单独保存本部画面导演，草稿和开演后都保护服务引用，改回执笔后释放", async t => {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const base = await start(fixture);
  const { resources, modelDirectory, stories } = fixture.app.services;
  const writer = identity(stories.list().models.find(row => row.modelName === "offline")!);
  const { resourceId } = resources.create({ kind: "model", name: "本部画面规划",
    config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/plan", modelName: "plan" } });
  const visualDirector = identity(stories.list().models.find(row => row.resourceId === resourceId)!);
  const draft = demoProject({ writer });
  const save = await api(base, "PUT", "/v1/story-project", { revision: 0,
    draft: { ...draft, options: { ...draft.options, visualDirector } } });
  assert.equal(save.status, 200);
  assert.deepEqual(stories.list().project.draft?.options.visualDirector, visualDirector);
  assert.equal(resources.references(resourceId).canDelete, false);
  const created = await api(base, "POST", "/v1/stories", { revision: 1 });
  assert.equal(created.status, 201);
  const story = stories.detail(String(created.body.id));
  assert.deepEqual(story.options.visualDirector, visualDirector);
  assert.equal(resources.references(resourceId).canDelete, false);
  assert.equal(modelDirectory.list().director, null);
  const edit = { kind: "settings", options: { ...story.options, visualDirector: null } };
  assert.equal((await api(base, "PATCH", "/v1/stories/" + story.id, { revision: story.revision, edit })).status, 200);
  assert.equal(resources.references(resourceId).canDelete, true);
});

test("独立接口处理草稿、书架、恢复、修订冲突与直接删除，不向陪伴角色授予故事或配置", async t => {
  const fixture = createFixture([]);
  t.after(() => fixture.close());
  const base = await start(fixture);
  const { services, appStore } = fixture.app;
  const before = appStore.listRoleIndexes();
  const { resourceId } = services.resources.create({
    kind: "model", name: "独立故事来源",
    config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
  });
  const draft = demoProject({ writer: { resourceId, modelName: "test" } });
  const save = await api(base, "PUT", "/v1/story-project", { revision: 0, draft });
  assert.equal(save.status, 200);
  assert.equal(services.resources.references(resourceId).canDelete, false);
  assert.equal(errorCode(await api(base, "PUT", "/v1/story-project", { revision: 0, draft: null })), "STORY_VERSION_CONFLICT");
  const created = await api(base, "POST", "/v1/stories", { revision: 1 });
  assert.equal(created.status, 201);
  const id = String(created.body.id);
  assert.ok(existsSync(path.join(fixture.root, "data", "stories", id, "business.sqlite")));
  const single = services.stories.detail(id);
  const route = "/v1/stories/" + id;
  const mark = { ...single.progress, frame: 1, offset: 1, draft: "未发送原文", novel: true };
  assert.equal((await api(base, "PUT", route + "/progress", { mark, revision: 1 })).status, 200);
  assert.equal((await api(base, "PUT", route + "/progress", { mark: { ...mark, offset: 100 }, revision: 1 })).status, 409);
  const listing = await api(base, "GET", "/v1/stories");
  assert.doesNotMatch(listing.raw, /offline.invalid|credential|secret|未发送原文|continuity/u);
  assert.equal(services.stories.list().project.draft, null);
  const edit = { kind: "lore", article: { title: "车票", category: "交通", text: "只认纸票。" } };
  const patch = await api(base, "PATCH", route, { edit, revision: 1 });
  assert.equal(patch.status, 200);
  assert.equal(services.stories.detail(id).world.lore[0]!.locked, true);
  assert.equal((await api(base, "PATCH", route, { edit, revision: 1 })).status, 409);
  const read = await api(base, "POST", route + "/open");
  assert.deepEqual(read.body.progress, mark);
  assert.doesNotMatch(read.raw, /continuity|corrections|backstage|credential|secret/u);
  assert.equal((await api(base, "DELETE", route, { revision: 2 })).status, 400);
  assert.equal((await api(base, "DELETE", route, { revision: 2, confirm: true })).status, 200);
  assert.equal((await api(base, "GET", route)).status, 404);
  assert.ok(services.resources.references(resourceId).canDelete);
  assert.deepEqual(appStore.listRoleIndexes(), before);
});
