import test, { type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import sharp from "sharp";
import { createFixtureWithModel, deferred, ScriptedChatModel } from "../fixtures/story-models.js";
import { start, api, errorCode } from "../fixtures/fixture-http.js";
import { demoProject } from "../fixtures/story-fixture.js";
import type { PaintTask } from "../../src/application/story/painter.js";

async function setup(t: TestContext, delay?: (task: PaintTask) => Promise<void>) {
  const images: PaintTask[] = [];
  const f = createFixtureWithModel(new ScriptedChatModel([]), { storyImageGenerator: async task => {
    images.push(task);
    await delay?.(task);
    task.usage(11, 22, 0.12);
    return { media: "image/png", data: Buffer.from("test-image-" + images.length) };
  } });
  t.after(() => f.close());
  const service = f.app.services.stories;
  const painter = { resourceId: service.list().models[0]!.resourceId, modelName: "gpt-image-2.6-sunburst" };
  const draft = demoProject({ painter, drawing: "keyframes", artStyle: { preset: "watercolor" }, imageLimit: 1 });
  const saved = service.project(0, draft);
  const base = await start(f);
  const signal = new AbortController().signal;
  const data = "data:image/png;base64," + (await sharp({ create: { width: 32, height: 32, channels: 3, background: "blue" } })
    .png().toBuffer()).toString("base64");
  async function paint(id: string) {
    const story = service.detail(id);
    service.paint(id, { kind: "scene", frame: 0, turnId: story.turns[0]!.id, name: "", direction: "",
      revision: story.revision, requestId: randomUUID() });
    for (let i = 0; i < 15 && service.detail(id).painting; i++) await tick();
    assert.equal(service.detail(id).painting, 0);
    return images.at(-1)!;
  }
  return { service, saved, draft, painter, images, base, signal, data, paint, directory: f.app.services.modelDirectory };
}

test("无企划可切换三种画法试画，只发送描述和画法，单独计费，不影响后续开演", async t => {
  const { service, base, painter, saved, images, draft, directory } = await setup(t);
  const initial = service.project(saved.revision, null);
  const model = { ...painter, endpoint: directory.require("image", painter).endpoint };
  const path = "/v1/story-project/style-trial";
  for (const [preset, name] of [["luminous", "通透动画电影"], ["painterly", "精致轻厚涂"], ["animationCel", "动画赛璐璐"]]) {
    const request = { requestId: randomUUID(), painter: model, artStyle: { preset, detail: "留出纸白" }, description: "  雨夜撑伞  " };
    const result = await api(base, "POST", path, request);
    assert.equal(result.status, 200, result.raw);
    assert.equal(result.body.data, "data:image/png;base64," + Buffer.from("test-image-" + images.length).toString("base64"));
    assert.equal((result.body.costs as { estimatedUsd: number }).estimatedUsd, 0.12);
    const task = images.at(-1)!;
    assert.deepEqual(task.model, model);
    assert.deepEqual(task.references, []);
    assert.ok(task.prompt.startsWith("雨夜撑伞\n画风：" + name));
    assert.match(task.prompt, /留出纸白$/);
    assert.doesNotMatch(task.prompt, /阿黎|秧秧|玄翎/);
    assert.equal(errorCode(await api(base, "POST", path, request)), "STORY_PROOF_SENT");
  }
  assert.equal(images.length, 3);
  assert.deepEqual(service.list().project, initial);
  const updated = service.project(initial.revision, { ...draft, options: { ...draft.options, artStyle: undefined, drawing: "manual" } });
  const book = service.publish(updated.revision);
  assert.equal(book.options.artStyle?.preset, "luminous");
  assert.equal(book.turns[0]!.artStyle?.preset, "luminous");
  assert.equal(book.costs.images, 0);
});

test("描述试画拒绝空描述和失效连接，停止后不补发，不替换封面或授权图片", async t => {
  const wait = deferred<void>();
  const { service, base, painter, saved, images, directory, data } = await setup(t, () => wait.promise);
  await service.reference(saved.revision, data);
  const before = service.list().project;
  const model = { ...painter, endpoint: directory.require("image", painter).endpoint };
  const input = { requestId: randomUUID(), painter: model, artStyle: { preset: "model" as const }, description: "夜空" };
  const path = "/v1/story-project/style-trial";
  for (const patch of [{ description: "   " }, { artStyle: { preset: "custom" } }, { references: [data] }, { painter }]) {
    assert.equal(errorCode(await api(base, "POST", path, { ...input, ...patch })), "INVALID_REQUEST");
  }
  const changed = { ...model, endpoint: "0".repeat(32) };
  assert.equal(errorCode(await api(base, "POST", path, { ...input, painter: changed })), "MODEL_CHOICE_UNAVAILABLE");
  assert.equal(images.length, 0);
  const controller = new AbortController();
  const request = service.styleTrial(input, controller.signal);
  assert.equal(errorCode(await api(base, "POST", path, { ...input, requestId: randomUUID() })), "STORY_PROOF_BUSY");
  controller.abort();
  wait.resolve();
  await assert.rejects(request, { code: "STORY_CANCELLED" });
  assert.equal(errorCode(await api(base, "POST", path, input)), "STORY_PROOF_SENT");
  assert.equal(images.length, 1);
  assert.deepEqual(images[0]!.references, []);
  assert.equal(images[0]!.prompt, "夜空");
  assert.deepEqual(service.list().project, before);
});

test("试画只计一次手动请求，开演复用首卷封面与独立代表图，不把草稿样图交给下一部", async t => {
  const { service, saved, images, signal, base, painter, paint } = await setup(t);
  assert.equal(images.length, 0);
  const requestId = randomUUID();
  const test = await api(base, "POST", "/v1/story-project/proof", { revision: saved.revision, requestId });
  assert.equal(test.status, 200);
  const project = service.list().project;
  const proof = project.draft!.proof!;
  assert.equal(proof.asCover, false);
  assert.equal(project.proofCosts!.estimatedUsd, 0.12);
  assert.match(images[0]!.prompt, /水彩绘本/);
  assert.match(images[0]!.prompt, /阿黎/);
  assert.equal((await (await fetch(base + "/v1/story-project/images/" + proof.asset)).text()), "test-image-1");
  await assert.rejects(service.proof(project.revision, requestId, signal), { code: "STORY_PROOF_SENT" });
  const picked = service.project(project.revision, { ...project.draft!, proof: { ...proof, asCover: true },
    options: { ...project.draft!.options, artReference: { asset: proof.asset, painter } } });
  const story = service.publish(picked.revision);
  assert.equal(story.painting, 0);
  assert.equal(story.costs.automatic, 0);
  assert.equal(story.costs.images, 1);
  assert.equal(story.costs.estimatedUsd, 0.12);
  assert.equal(story.artwork.length, 1);
  assert.equal(service.image(story.id, story.volumes[0]!.cover!).data.toString(), "test-image-1");
  assert.throws(() => service.studioImage(proof.asset), { code: "STORY_SAMPLE_MISSING" });
  assert.throws(() => service.project(service.list().project.revision, picked.draft), { code: "STORY_SAMPLE_MISSING" });
  const scene = await paint(story.id);
  assert.equal(scene.references[0]!.data.toString(), "test-image-1");
  assert.match(scene.prompt, /第 1 张是画风参考图/);
  assert.equal(images.length, 2);
  assert.equal(service.image(story.id, proof.asset).data.toString(), "test-image-1");
});

test("上传只收可解码的静态样图。换服务、型号或撤销授权后不再附图，成图不会自动取代代表图", async t => {
  const { service, painter, base, signal, data, paint } = await setup(t);
  const url = "/v1/story-project/reference";
  assert.equal(errorCode(await api(base, "POST", url, { revision: 1, data: "data:image/png;base64,AAAA" })), "STORY_SAMPLE_INVALID");
  assert.equal((await api(base, "POST", url, { revision: 1, data })).status, 200);
  const state = service.list().project;
  const original = state.draft!.options.artReference!;
  assert.equal(service.studioImage(original.asset).media, "image/webp");
  assert.doesNotMatch(JSON.stringify(state), /base64/);
  const trial = await service.proof(state.revision, randomUUID(), signal);
  assert.equal(trial.draft!.options.artReference!.asset, original.asset);
  const saved = service.project(trial.revision, { ...trial.draft!, options: { ...trial.draft!.options, drawing: "manual" } });
  const story = service.publish(saved.revision);
  assert.equal(story.artwork.length, 0);
  assert.equal((await paint(story.id)).references[0]!.media, "image/webp");
  const other = { ...painter, modelName: "gpt-image-different" };
  const changed = service.edit(story.id, story.revision, { kind: "settings", options: { ...story.options, painter: other } });
  const frame = await paint(story.id);
  assert.equal(frame.references.length, 0);
  assert.doesNotMatch(frame.prompt, /张是画风参考图/);
  assert.match(frame.prompt, /水彩绘本/);
  const upload = await api(base, "PATCH", "/v1/stories/" + story.id, { revision: changed.revision,
    edit: { kind: "settings", options: changed.options, referenceData: data } });
  assert.equal(upload.status, 200);
  const ref = service.detail(story.id).options.artReference!;
  assert.notEqual(ref.asset, original.asset);
  assert.equal((await paint(story.id)).references.length, 1);
  service.edit(story.id, changed.revision + 1, { kind: "settings", options: { ...story.options, artReference: undefined } });
  assert.throws(() => service.image(story.id, ref.asset), { code: "STORY_IMAGE_MISSING" });
  assert.equal((await paint(story.id)).references.length, 0);
});

test("试画中不能重复送出、替换草稿或开演。取消后保留原稿，重复编号不能再收费", async t => {
  const wait = deferred<void>();
  const { service, saved, images, signal } = await setup(t, () => wait.promise);
  const id = randomUUID();
  const controller = new AbortController();
  const request = service.proof(saved.revision, id, controller.signal);
  await assert.rejects(service.proof(saved.revision, randomUUID(), signal), { code: "STORY_PROOF_BUSY" });
  assert.throws(() => service.project(saved.revision, null), { code: "STORY_BUSY" });
  assert.throws(() => service.publish(saved.revision), { code: "STORY_BUSY" });
  controller.abort();
  wait.resolve();
  await assert.rejects(request, { code: "STORY_CANCELLED" });
  const state = service.list().project;
  assert.deepEqual(state.draft, saved.draft);
  await assert.rejects(service.proof(state.revision, id, signal), { code: "STORY_PROOF_SENT" });
  assert.equal(images.length, 1);
  assert.equal(state.proofCosts!.estimatedUsd, 0.12, "取消时模型已报告用量，仍按已发送的请求计量");
  assert.equal(state.proofCosts!.images, 1);
  assert.equal(state.proofCosts!.unknown, 0);
});

test("未启用绘影与失效版本不送试画。失败保留上一张，放弃后清理试画数据", async t => {
  let fail = false;
  const { service, images, draft, signal } = await setup(t, async () => { if (fail) throw Error("TEST_ERROR"); });
  const trial = await service.proof(1, randomUUID(), signal);
  fail = true;
  await assert.rejects(service.proof(1, randomUUID(), signal), { code: "STORY_VERSION_CONFLICT" });
  await assert.rejects(service.proof(trial.revision, randomUUID(), signal));
  assert.deepEqual(service.list().project.draft, trial.draft);
  assert.equal(service.list().project.proofCosts!.unknown, 1, "失败时模型没有返回价格");
  const disabled = service.project(trial.revision, { ...draft, options: { ...draft.options, painter: null } });
  await assert.rejects(service.proof(disabled.revision, randomUUID(), signal), { code: "STORY_PAINTER_REQUIRED" });
  service.project(disabled.revision, null);
  assert.equal(images.length, 2);
  assert.throws(() => service.studioImage(trial.draft!.proof!.asset), { code: "STORY_SAMPLE_MISSING" });
  assert.equal(service.list().project.proofCosts, undefined);
});

test("全局调回仅文生图，旧授权不再随试画或正式请求外发，型号名称不能反转选择", async t => {
  const { service, saved, painter, directory, images, data, signal, paint } = await setup(t);
  const bound = await service.reference(saved.revision, data);
  const model = { ...painter, endpoint: directory.list().services[0]!.endpoint };
  directory.update({ action: "save", model, kind: "image", referenceLimit: 0 });
  const proof = await service.proof(bound.revision, randomUUID(), signal);
  assert.equal(images[0]!.references.length, 0);
  const story = service.publish(proof.revision);
  const scene = await paint(story.id);
  assert.equal(scene.references.length, 0);
  assert.doesNotMatch(scene.prompt, /画风参考图/);
});

test("delete-artwork 退役场景图并清除对应卷封面，重复删除或不存在的画面返回 404 STORY_IMAGE_MISSING", async t => {
  const { service, saved, base, paint } = await setup(t);
  const manual = service.project(saved.revision, { ...saved.draft!, options: { ...saved.draft!.options, drawing: "manual" } });
  const story = service.publish(manual.revision);
  await paint(story.id);
  const painted = service.detail(story.id);
  const scene = painted.artwork.find(a => a.kind === "scene")!;
  assert.ok(scene);

  // 先删除普通场景图
  const removedScene = await api(base, "PATCH", "/v1/stories/" + story.id, {
    revision: painted.revision,
    edit: { kind: "delete-artwork", asset: scene.id },
  });
  assert.equal(removedScene.status, 200, removedScene.raw);
  assert.ok((removedScene.body.retired as string[]).includes(scene.id));

  // 重复删除同一张图应返回 404 STORY_IMAGE_MISSING
  const deletedAgain = await api(base, "PATCH", "/v1/stories/" + story.id, {
    revision: Number(removedScene.body.revision),
    edit: { kind: "delete-artwork", asset: scene.id },
  });
  assert.equal(deletedAgain.status, 404);
  assert.equal(errorCode(deletedAgain), "STORY_IMAGE_MISSING");

  // 删除不存在的 ID 应返回 404 STORY_IMAGE_MISSING
  const missing = await api(base, "PATCH", "/v1/stories/" + story.id, {
    revision: Number(removedScene.body.revision),
    edit: { kind: "delete-artwork", asset: randomUUID() },
  });
  assert.equal(missing.status, 404);
  assert.equal(errorCode(missing), "STORY_IMAGE_MISSING");

  // 再画一张并设为封面，删除封面图应同时清空 volume.cover 和书架封面
  await paint(story.id);
  const afterPaint = service.detail(story.id);
  const nextScene = afterPaint.artwork.find(a => a.kind === "scene" && a.id !== scene.id)!;
  const withCover = service.edit(story.id, afterPaint.revision, { kind: "cover", asset: nextScene.id });
  const coverId = withCover.volumes[0]!.cover!;
  assert.ok(coverId);
  assert.equal(service.list().books.find(b => b.id === story.id)?.cover, coverId);

  const removedCover = service.edit(story.id, withCover.revision, { kind: "delete-artwork", asset: coverId });
  assert.ok(removedCover.retired?.includes(coverId));
  assert.equal(removedCover.volumes[0]!.cover, null);
  assert.equal(service.list().books.find(b => b.id === story.id)?.cover, null);
});
