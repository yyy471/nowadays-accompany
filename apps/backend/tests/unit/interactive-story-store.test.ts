import test from "node:test";
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { StoryLibrary } from "../../src/storage/story/story-library.js";
import { AppStore } from "../../src/storage/core/app-store.js";
import { StoryCalls } from "../../src/storage/story/story-calls.js";
import { demoProject } from "../fixtures/story-fixture.js";

const now = "2026-12-21T00:00:00.000Z";

test("旧输入限本卷、限最近九十六段，不恢复残句、不越过改写位置", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nd-story-inputs-"));
  const app = new AppStore(path.join(root, "app.sqlite"));
  const library = new StoryLibrary(app.db, root);
  t.after(() => { library.close(); app.close(); rmSync(root, { force: true, recursive: true }); });
  const draft = demoProject();
  library.saveProject(0, draft);
  const store = library.get(library.publish(1, draft.plan!, draft.options, now));
  const opening = store.latest();
  const add = (sequence: number, action: string, text = action, speaker = "我", volume = 1) =>
    store.addTurn({ ...opening, id: randomUUID(), sequence, action, volume, frames: [{ speaker, text }] }, null);
  for (let i = 2; i < 100; i++) add(i, "原话" + i);
  add(100, "我交给你看，但不准拿走。", "我交给你看");
  add(101, "别人的话", "别人的话", "邻座");
  add(102, "长".repeat(361));
  add(103, "重写前");
  add(104, "下一卷", "下一卷", "我", 2);
  const rows = store.priorInputs(1, 103);
  assert.equal(rows.length, 96);
  assert.deepEqual(rows.slice(0, 4).map(t => t.action), ["", "", "", "原话99"]);
  assert.deepEqual(store.priorInputs(2, 105), [{ seq: 104, action: "下一卷" }]);
  assert.ok(!store.priorInputs(1, 105).some(t => t.seq === 104));
});

test("应用库 V23 升级保留旧数据，重复启动不重复建表，故事与呼叫独立归属", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nd-story-schema-"));
  const filename = path.join(root, "app.sqlite");
  let app = new AppStore(filename);
  t.after(() => { app.close(); rmSync(root, { force: true, recursive: true }); });
  app.setMeta("saved", "原有资料");
  app.db.exec("DROP TABLE story_library; DROP TABLE story_resource_refs; DROP TABLE story_calls; DROP TABLE story_project; PRAGMA user_version=23;");
  app.close();
  app = new AppStore(filename);
  const calls = new StoryCalls(app.db);
  calls.start("first", "project", 0, "plan", false, { resourceId: "id", modelName: "test" }, now);
  calls.settle("first", { status: "succeeded", firstMs: 30, elapsedMs: 70, usage: { inputTokens: 20 }, estimatedUsd: null, now });
  calls.settle("first", { status: "failed", firstMs: null, elapsedMs: 74, usage: null, estimatedUsd: null, now });
  assert.equal(calls.costs("project", 0).input, 20);
  assert.equal(calls.costs("project", 0).actualUsd, null);
  assert.equal(calls.costs("project", 0).unknown, 1);
  app.close();
  app = new AppStore(filename);
  assert.equal(app.getMeta("saved"), "原有资料");
  assert.equal(new StoryCalls(app.db).costs("project", 0).requests, 1);
  assert.equal(new StoryCalls(app.db).costs("other", 0).requests, 0);
});

test("双库中断恢复、重复开演与损坏隔离，删除只影响一部", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nd-story-recovery-"));
  const app = new AppStore(path.join(root, "app.sqlite"));
  const library = new StoryLibrary(app.db, root);
  t.after(() => { library.close(); app.close(); rmSync(root, { force: true, recursive: true }); });
  const draft = demoProject();
  library.saveProject(0, draft);
  const a = library.publish(1, draft.plan!, draft.options, now);
  assert.throws(() => library.publish(1, draft.plan!, draft.options, now), { code: "STORY_VERSION_CONFLICT" });
  const b = library.publish(2, draft.plan!, draft.options, now);
  const store = library.get(a);
  const requestId = randomUUID();
  store.start(requestId, "turn", "digest", now);
  store.checkpoint(requestId, "未正式发布的分镜");
  library.close();
  const book = library.get(a);
  assert.equal(book.request(requestId)?.status, "interrupted");
  assert.equal(book.request(requestId)?.checkpoint, null);
  assert.equal(book.turnPage(1).items.length, 1);
  const id = book.latest().id;
  book.start(id, "turn", "done", now);
  library.close();
  assert.equal(library.get(a).request(id)?.status, "published");
  writeFileSync(path.join(root, "stories", b, "business.sqlite"), "损坏的测试副本");
  assert.throws(() => library.get(b), { code: "STORY_NEEDS_REPAIR" });
  assert.equal(library.list()[0]!.needsRepair, true);
  assert.equal(library.get(a).latest().id, id);
  assert.throws(() => library.remove("../roles", 1), { code: "STORY_NOT_FOUND" });
  library.remove(b, 1);
  assert.equal(existsSync(path.join(root, "stories", b)), false);
  assert.equal(library.list().length, 1);
  app.db.prepare("UPDATE story_library SET phase='deleting' WHERE story_id=?").run(a);
  library.close();
  library.recover();
  assert.equal(existsSync(path.join(root, "stories", a)), false);
  assert.equal(library.list().length, 0);
});

test("故事库 V1 升级保留原图，场景期限重开后仍生效，复制为封面不继承动作", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nd-story-illustration-"));
  const app = new AppStore(path.join(root, "app.sqlite"));
  const library = new StoryLibrary(app.db, root);
  t.after(() => { library.close(); app.close(); rmSync(root, { force: true, recursive: true }); });
  const draft = demoProject();
  library.saveProject(0, draft);
  const id = library.publish(1, draft.plan!, draft.options, now);
  const item = { id: randomUUID(), turnId: library.get(id).latest().id, kind: "scene" as const, frame: 0,
    selected: false, name: "", created: now, volume: 1 };
  const image = { media: "image/png", data: Buffer.from("old") };
  library.get(id).insertImage(item, image);
  library.close();
  const legacy = new Database(path.join(root, "stories", id, "business.sqlite"));
  try { legacy.exec("ALTER TABLE artwork DROP COLUMN display; PRAGMA user_version=1"); }
  finally { legacy.close(); }
  const book = library.get(id);
  assert.deepEqual(book.image(item.id), image);
  assert.equal(book.artwork()[0]!.display, undefined);
  const next = { ...item, frame: 1, id: randomUUID(), display: { kind: "moment" as const, through: 1 } };
  book.insertImage(next, image);
  const cover = book.asCover(next);
  library.close();
  const art = library.get(id).artwork();
  assert.deepEqual(art.find(a => a.id === next.id)?.display, next.display);
  assert.equal(art.find(a => a.id === cover)?.display, undefined);
  assert.deepEqual(library.get(id).image(cover), image);
});

test("应用库 V24 开启已有草稿后可保存试画，重开仍在，放弃草稿时清理", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nd-story-brush-"));
  const filename = path.join(root, "app.sqlite");
  let app = new AppStore(filename);
  t.after(() => { app.close(); rmSync(root, { force: true, recursive: true }); });
  const draft = demoProject();
  new StoryLibrary(app.db, root).saveProject(0, draft);
  app.db.exec("DROP TABLE story_studio_images; PRAGMA user_version=24;");
  app.close();
  app = new AppStore(filename);
  const library = new StoryLibrary(app.db, root);
  assert.deepEqual(library.project().draft, draft);
  const saved = library.saveSample(1, draft, "proof", { media: "image/png", data: Buffer.from("proof") });
  const asset = saved.draft!.proof!.asset;
  app.close();
  app = new AppStore(filename);
  const reopened = new StoryLibrary(app.db, root);
  assert.equal(reopened.studioImage(asset).data.toString(), "proof");
  reopened.saveProject(2, null);
  assert.throws(() => reopened.studioImage(asset), { code: "STORY_SAMPLE_MISSING" });
});
