import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { createFixture } from "../fixtures/conversation-fixture.js";
import { start, api, errorCode } from "../fixtures/fixture-http.js";
import { demoProject } from "../fixtures/story-fixture.js";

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
