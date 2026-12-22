import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { chooseVisuals, referenceInstructions, type VisualInfo } from "../../src/domain/visual-library.js";
import { worldbooksSchema, parseImportedWorldbook } from "../../src/domain/worldbook.js";
import { validateWorldbookImages } from "../../src/infra/worldbook-images.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { demoProject } from "../fixtures/story-fixture.js";

async function png(background: string) {
  return (await sharp({ create: { width: 48, height: 48, channels: 3, background } }).png().toBuffer()).toString("base64");
}
const meta = (kind: VisualInfo["kind"], permission: VisualInfo["permission"]): VisualInfo => ({
  id: randomUUID(), kind, permission, current: true, origin: "本地上传", version: "初春",
});

test("选图先过滤权限再读图，地景不取人物，图号只覆盖确实附带的素材", () => {
  const loaded: string[] = [];
  const candidates = [["角色", "person", "cloud"], ["城门", "place", "local"], ["马", "creature", "cloud"],
    ["远山", "place", "display"], ["宝石", "item", "cloud"]].map(([subject, kind, permission]) => ({
    subject: subject!, objectId: subject!, info: meta(kind as VisualInfo["kind"], permission as VisualInfo["permission"]),
    load() { loaded.push(subject!); return subject === "马" ? undefined : subject; },
  }));
  const request = { text: "角色带着宝石骑马经过城门，背景是远山", limit: 3, local: false };
  assert.deepEqual(chooseVisuals(candidates, { ...request, limit: 0 }), []);
  assert.deepEqual(loaded, []);
  const chosen = chooseVisuals(candidates, { ...request, people: ["角色"] });
  assert.deepEqual(chosen.map(v => v.image), ["角色", "宝石"]);
  assert.deepEqual(loaded, ["角色", "马", "宝石"]);
  assert.match(referenceInstructions(chosen), /参考图 2 .*宝石/u);
  assert.deepEqual(chooseVisuals(candidates, { ...request, background: true, local: true }).map(v => v.image), ["城门"]);
});

test("陪伴条目关联多图与地点背景分开，改名保留图片，授权不经文件导入，移除后释放未使用图", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  t.after(() => f.close());
  const image = { mediaType: "image/png", data: await png("red") };
  const blue = { mediaType: "image/png", data: await png("blue") };
  const books = worldbooksSchema.parse([{ id: "a", name: "世界", enabled: true, entries: [
    { id: "b", title: "楼下的猫", keywords: ["花猫"], enabled: true, visibility: "known", content: "花猫每天来两次。",
      visuals: [{ ...meta("creature", "cloud"), image }, { ...meta("creature", "display"), image: blue, current: false }] },
    { id: "c", title: "码头", keywords: ["港"], enabled: true, visibility: "known", content: "红色码头", place: { image } },
  ] }]);
  await validateWorldbookImages(books);
  const roles = f.app.services.roles;
  const first = roles.putWorldbooks(f.roleId, 0, books);
  const runtime = roles.getWorldbookRuntime(f.roleId);
  assert.doesNotMatch(JSON.stringify(runtime), /base64|iVBOR/u);
  const refs = runtime.books[0]!.entries[0]!.visuals!;
  assert.equal(refs[0]!.image.imageId, runtime.books[0]!.entries[1]!.place!.image!.imageId);
  assert.ok(!runtime.books[0]!.entries[0]!.place);
  const imported = parseImportedWorldbook({ data: { format: "nowadays-worldbook-v2", book: books[0]! } });
  assert.equal(imported.book!.entries[0]!.visuals![0]!.permission, "display");
  first.books[0]!.entries[0]!.title = "花猫";
  const second = roles.putWorldbooks(f.roleId, 1, first.books);
  assert.equal(second.books[0]!.entries[0]!.visuals![1]!.image.data, blue.data);
  delete second.books[0]!.entries[0]!.visuals;
  roles.putWorldbooks(f.roleId, 2, second.books);
  assert.throws(() => roles.getWorldbookImage(f.roleId, refs[1]!.image.imageId), { code: "WORLDBOOK_IMAGE_NOT_FOUND" });
  assert.equal(roles.getWorldbookImage(f.roleId, refs[0]!.image.imageId).data, image.data);
});

test("故事视觉图从工作区转入单部作品。版本切换、现状失效与删除相互独立", async t => {
  const f = createFixtureWithModel(new ScriptedChatModel([]));
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "执笔" } });
  const signal = new AbortController().signal;
  svc.project(0, draft);
  const add = async (revision: number, color: string) => svc.projectVisual(revision, {
    action: "add", version: color, target: "person", subject: "秦青", kind: "person", permission: "local",
    input: { from: "upload", data: "data:image/png;base64," + await png(color) },
  }, signal);
  await add(1, "red");
  const next = await add(2, "blue");
  const rows = next.draft!.visuals!;
  assert.equal(rows[0]!.objectId, rows[1]!.objectId);
  assert.deepEqual(rows.map(r => r.current), [true, false]);
  const story = svc.publish(3);
  assert.equal(story.artwork.length, 0);
  assert.throws(() => svc.studioImage(rows[0]!.id), { code: "STORY_SAMPLE_MISSING" });
  assert.equal(svc.image(story.id, rows[0]!.id).media, "image/webp");
  const changed = svc.edit(story.id, story.revision, { kind: "fact", subject: "秦青", detail: "右手永久受损。" });
  assert.notEqual(changed.visualEpoch, rows[0]!.epoch);
  const other = svc.edit(story.id, changed.revision, { kind: "visual", edit: { action: "select", id: rows[1]!.id } });
  assert.deepEqual(other.visuals!.map(v => v.current), [false, true]);
  assert.equal(other.visuals![1]!.epoch, changed.visualEpoch);
  svc.edit(story.id, other.revision, { kind: "visual", edit: { action: "remove", id: rows[1]!.id } });
  assert.throws(() => svc.image(story.id, rows[1]!.id), { code: "STORY_IMAGE_MISSING" });
  const empty = svc.project(svc.list().project.revision, draft);
  const second = svc.publish(empty.revision);
  assert.throws(() => svc.image(second.id, rows[0]!.id), { code: "STORY_IMAGE_MISSING" });
  assert.equal(svc.image(story.id, rows[0]!.id).media, "image/webp");
});
