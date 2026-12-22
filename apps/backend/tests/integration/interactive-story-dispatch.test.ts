import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { once } from "node:events";
import sharp from "sharp";
import { createFixture } from "../fixtures/story-models.js";
import { demoProject } from "../fixtures/story-fixture.js";
import { sceneImageSettingsSchema } from "../../src/domain/scene-image-settings.js";
import { worldbooksSchema } from "../../src/domain/worldbook.js";
import type { VisualInfo } from "../../src/domain/visual-library.js";

type RequestRecord = { path: string; prompt: string; images: Buffer[] };
async function host(t: TestContext) {
  const requests: RequestRecord[] = [];
  const pictures = await Promise.all(["red", "blue", "green", "yellow"].map(background =>
    sharp({ create: { width: 128, height: 128, channels: 3, background } }).png().toBuffer()));
  let reject = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const bytes of req) chunks.push(bytes as Buffer);
    const body = Buffer.concat(chunks);
    const type = req.headers["content-type"]!;
    const form = type.includes("multipart") ? await new Response(body, { headers: { "Content-Type": type } }).formData() : undefined;
    requests.push({ path: req.url!, prompt: form ? String(form.get("prompt")) : JSON.parse(body.toString()).prompt,
      images: form ? await Promise.all(form.getAll("image[]").map(async file => Buffer.from(await (file as File).arrayBuffer()))) : [] });
    res.writeHead(reject ? 400 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ b64_json: pictures[0]!.toString("base64") }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const f = createFixture([]);
  t.after(async () => { server.close(); await f.close(); });
  const { imageServices, modelDirectory, stories, sceneImageSettings, roles } = f.app.services;
  const modelName = "custom-image-model";
  const { serviceId } = imageServices.create({ name: "本机兼容", config: { protocol: "openai-images",
    baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelName } });
  const model = { resourceId: serviceId, modelName,
    endpoint: modelDirectory.list().services.find(s => s.resourceId === serviceId)!.endpoint };
  const limit = (n: 0 | 1 | 2 | 3) => modelDirectory.update({ action: "save", model, kind: "image", referenceLimit: n });
  return { model, requests, pictures, limit, fail: () => { reject = true; }, stories, roles, serviceId,
    sceneImageSettings, roleId: f.roleId, signal: new AbortController().signal };
}

test("陪伴预览按全局档位附零到三图，仅附已知且匹配的条目，纯背景没有人像，拒绝后不追加请求", async t => {
  const { roleId, roles, pictures, requests, limit, sceneImageSettings, serviceId, model, fail } = await host(t);
  const entry = (title: string, kind: VisualInfo["kind"], i: number) => ({
    title, id: randomUUID(), content: "可见档案", keywords: [title], visibility: "known", enabled: true,
    visuals: [{ id: randomUUID(), version: "初版", origin: "上传", kind, permission: "cloud", current: true,
      image: { mediaType: "image/png", data: pictures[i]!.toString("base64") } }],
  });
  roles.putWorldbooks(roleId, 0, worldbooksSchema.parse([{ id: "world", name: "世界", enabled: true, entries: [
    { ...entry("白鸟", "creature", 3), visibility: "author_only" }, { ...entry("树", "item", 3), enabled: false },
    { ...entry("钟", "item", 3), channels: ["phone"] }, entry("秦青", "person", 0),
    entry("橘猫", "creature", 1), entry("北站", "place", 2),
  ] }]));
  sceneImageSettings.save(roleId, sceneImageSettingsSchema.parse({ serviceId, modelPath: model.modelName,
    modelType: "text2img", useVisualDirector: true }));
  assert.equal(sceneImageSettings.source.getSettings(roleId)?.useVisualDirector, true);
  const prompt = "北站，秦青抱起橘猫，树上有白鸟与钟";
  for (const n of [0, 1, 2, 3] as const) {
    limit(n);
    const preview = await sceneImageSettings.preview(roleId, { prompt });
    const req = requests.at(-1)!;
    assert.equal(req.path, n ? "/v1/images/edits" : "/v1/images/generations");
    assert.deepEqual(req.images, pictures.slice(0, n));
    assert.equal(req.prompt.replaceAll("\r", ""), preview.prompt);
    assert.equal(req.prompt.match(/参考图 \d/g)?.length ?? 0, n);
    assert.equal(req.prompt.includes("每份人像只属于"), n > 0);
  }
  await sceneImageSettings.preview(roleId, { prompt, layer: "background" });
  assert.deepEqual(requests.at(-1)!.images, [pictures[2]]);
  assert.doesNotMatch(requests.at(-1)!.prompt, /每份人像只属于/);
  fail();
  await assert.rejects(sceneImageSettings.preview(roleId, { prompt }), { code: "IMAGE_REFERENCE_REJECTED" });
  assert.equal(requests.length, 6);
});

test("同一个独立生图服务可用于故事。试画参考按顺序传送，撤销授权立刻影响下一张", async t => {
  const { stories, requests, pictures, limit, model, signal } = await host(t);
  limit(3);
  const draft = demoProject({ painter: model, drawing: "manual" });
  draft.plan!.world.lore.push({ title: "滨海站", category: "地点", text: "候车室", locked: false });
  let state = stories.project(0, draft);
  for (const [i, target] of (["person", "hero", "lore"] as const).entries()) {
    state = await stories.projectVisual(state.revision, { action: "add", target,
      subject: ["秦青", "主角", "滨海站"][i]!, version: "第一卷", kind: target === "lore" ? "place" : "person",
      permission: "local", input: { from: "upload", data: "data:image/png;base64," + pictures[i]!.toString("base64") } }, signal);
  }
  const ids = state.draft!.visuals!;
  const info = stories.proofPreview(state.revision);
  assert.deepEqual(info.attachments.map(a => a.label), ["秦青", "主角", "滨海站"]);
  const approved = info.attachments.map(a => a.id);
  assert.deepEqual(approved, ids.map(a => a.id));
  assert.equal(info.quality, "medium");
  limit(1);
  await assert.rejects(stories.proof(state.revision, randomUUID(), signal, approved), { code: "STORY_PROOF_CHANGED" });
  assert.equal(requests.length, 0);
  limit(3);
  state = await stories.proof(state.revision, randomUUID(), signal, approved);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.images, ids.map(asset => stories.studioImage(asset.id).data));
  assert.match(requests[0]!.prompt, /参考图 1 .*秦青.*\r?\n参考图 2 .*主角.*\r?\n参考图 3 .*滨海站/);
  assert.doesNotMatch(requests[0]!.prompt, /没有人像参考/);
  state = await stories.projectVisual(state.revision, { action: "permission", id: ids[0]!.id, permission: "display" }, signal);
  state = await stories.proof(state.revision, randomUUID(), signal);
  assert.equal(requests[1]!.images.length, 2);
  assert.match(requests[1]!.prompt, /参考图 1 .*主角/);
  assert.match(requests[1]!.prompt, /仅「主角」有人像参考。.*「秦青」没有人像参考/);
  limit(0);
  await stories.proof(state.revision, randomUUID(), signal);
  assert.equal(requests[2]!.images.length, 0);
  assert.doesNotMatch(requests[2]!.prompt, /参考图 \d|每份人像只属于|没有人像参考/);
  limit(3);
  const opened = stories.publish(stories.list().project.revision);
  const edited = stories.edit(opened.id, opened.revision, { kind: "fact", subject: "主角", detail: "左手永久缺失。" });
  stories.paint(edited.id, { revision: edited.revision, kind: "scene", turnId: edited.turns[0]!.id, requestId: randomUUID(),
    name: "", direction: "", frame: 0 });
  for (let i = 0; i < 200 && stories.detail(edited.id).painting; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(requests.length, 4);
  assert.equal(requests[3]!.images.length, 0);
  assert.match(requests[3]!.prompt, /左手永久缺失/);
});
