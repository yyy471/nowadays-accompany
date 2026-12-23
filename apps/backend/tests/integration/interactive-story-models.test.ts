import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createFixture, disableResourceDirect, updateResourceConfigDirect } from "../fixtures/conversation-fixture.js";
import { directoryEdit, identity } from "../../src/domain/model-directory.js";
import { start, api } from "../fixtures/fixture-http.js";

test("各功能读取服务清单时仅收到当前连接的文字候选，停用或更换地址后不再列出", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const base = await start(f);
  const { modelDirectory: directory } = f.app.services;
  const { resourceId, endpoint } = directory.list().services[0]!;
  const read = async () => {
    const result = await api(base, "GET", "/v1/resources?kind=model");
    assert.equal(result.status, 200);
    const rows = result.body.items as Array<{ resourceId: string; textModels?: string[] }>;
    return rows.find(row => row.resourceId === resourceId)?.textModels;
  };
  for (const kind of ["text", "image"] as const) {
    directory.update({ action: "save", kind, model: { resourceId, endpoint, modelName: "saved-" + kind }, referenceLimit: 0 });
  }
  assert.deepEqual(await read(), ["saved-text"]);
  updateResourceConfigDirect(f, resourceId, { protocol: "openai-chat", baseUrl: "http://offline.invalid/changed", modelName: "next" });
  assert.deepEqual(await read(), ["next"]);
  disableResourceDirect(f, resourceId);
  assert.equal(await read(), undefined);
});

test("全局目录区分地址、服务、用途和完整型号。仅显式选择支持图片，服务停用后不再派发", t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { modelDirectory: directory, stories, imageServices } = f.app.services;
  assert.deepEqual(stories.list().models, []);
  const { resourceId, endpoint } = directory.list().services[0]!;
  const image = imageServices.create({ name: "图像", config: { protocol: "openai-images", baseUrl: "https://example.invalid/v1",
    modelName: "gpt-image-alias" } });
  const defaultModel = stories.list().models[0]!;
  assert.equal(defaultModel.resourceId, image.serviceId);
  assert.equal(defaultModel.referenceLimit, 0);
  assert.equal(defaultModel.kind, "image");
  const model = { resourceId, endpoint, modelName: "gpt-image-alias" };
  const visual = { ...model, modelName: "painter-local-alias" };
  directory.update({ action: "save", model: visual, kind: "image", referenceLimit: 3 });
  directory.update({ action: "save", model, kind: "image", referenceLimit: 1 });
  assert.equal(directory.require("image", model).referenceLimit, 1);
  assert.equal(directory.require("image", visual).referenceLimit, 3);
  assert.equal(directory.require("image", identity(defaultModel)).referenceLimit, 0);
  assert.throws(() => directory.require("text", model), /型号/);
  assert.throws(() => directory.update({ action: "director", model }), /型号/);
  directory.update({ action: "save", model, kind: "text", referenceLimit: 0 });
  directory.update({ action: "director", model });
  assert.equal(directory.director()?.resourceId, resourceId);
  assert.equal(directoryEdit.safeParse({ action: "save", model, kind: "image", referenceLimit: 4 }).success, false);
  assert.doesNotMatch(JSON.stringify(directory.list()), /https?:|credential|secret/);
  updateResourceConfigDirect(f, resourceId, { protocol: "openai-chat", baseUrl: "http://offline.invalid/second" });
  assert.equal(directory.director(), undefined);
  assert.throws(() => directory.require("image", visual), /型号/);
  assert.throws(() => directory.update({ action: "save", model, kind: "image", referenceLimit: 2 }), /型号/);
  const second = { ...model, endpoint: directory.list().services[0]!.endpoint };
  directory.update({ action: "save", model: second, kind: "text", referenceLimit: 0 });
  directory.update({ action: "director", model: second });
  disableResourceDirect(f, resourceId);
  assert.equal(directory.director(), undefined);
  assert.ok(stories.list().models.every(m => m.resourceId !== resourceId));
});

test("已有故事升级按确切型号保留原授权，用户改为纯文字后重复启动不会恢复旧授权", async t => {
  const f = createFixture([]);
  t.after(() => f.close());
  const { modelDirectory: directory, stories } = f.app.services;
  const { appStore } = f.app;
  const { resourceId, endpoint } = directory.list().services[0]!;
  const painter = { resourceId, modelName: "gpt-image-previous" };
  const { demoProject } = await import("../fixtures/story-fixture.js");
  stories.project(0, demoProject({ painter }));
  appStore.db.prepare("DELETE FROM app_meta WHERE key=?").run("model-directory-v1");
  const { StoryLibrary } = await import("../../src/storage/story/story-library.js");
  const library = new StoryLibrary(appStore.db, f.root);
  try {
    directory.migrate(library);
    assert.equal(directory.require("image", painter).origin, "legacy");
    assert.equal(directory.require("image", painter).referenceLimit, 2);
    directory.update({ action: "save", model: { ...painter, endpoint }, kind: "image", referenceLimit: 0 });
    directory.migrate(library);
    assert.equal(directory.require("image", painter).referenceLimit, 0);
    assert.equal(directory.require("image", painter).origin, "custom");
  } finally { library.close(); }
});
