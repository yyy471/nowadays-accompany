import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import { createFixtureWithModel, deferred, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { demoProject } from "../fixtures/story-fixture.js";
import type { PaintTask } from "../../src/application/story/painter.js";
import type { PaintInput, StoryOptions } from "../../src/domain/story.js";

function setup(t: TestContext, options: Partial<StoryOptions> = {}, draw?: (task: PaintTask) => Promise<void>) {
  const images: PaintTask[] = [];
  const writer = new ScriptedChatModel([[
    { type: "text_delta", text: '【旁白】旧桥断了。\n【秦青】“走吧。”\n【旁白】我们到了山脚。\n@@\n' +
      '{"beat":"到山脚","place":"山脚","facts":[{"subject":"旧桥","detail":"损毁"}],"shots":[1,2,3,48],"keyframe":2,"major":true}' },
    { type: "completed", stopReason: "stop" },
  ]]);
  const fixture = createFixtureWithModel(writer, { storyImageGenerator: async task => {
    images.push(task);
    await draw?.(task);
    task.usage(123, 321, 0.123);
    return { media: "image/png", data: Buffer.from("picture-" + images.length) };
  } });
  t.after(() => fixture.close());
  const stories = fixture.app.services.stories;
  const resourceId = stories.list().models[0]!.resourceId;
  const project = demoProject({
    painter: { resourceId, modelName: "gpt-image-2.6-sunburst" },
    writer: { resourceId, modelName: "offline" }, drawing: "manual", ...options,
  });
  project.plan!.world.visual = "主角身穿红色大衣";
  const saved = stories.project(0, project);
  const opened = stories.publish(saved.revision);
  const id = opened.id;
  const detail = () => stories.detail(id);
  const paint = (v: Partial<PaintInput> = {}) => {
    const current = detail();
    const op: PaintInput = { requestId: randomUUID(), revision: current.revision, kind: "scene", turnId: current.turns.at(-1)!.id,
      frame: 0, name: "", direction: "", ...v };
    stories.paint(id, op);
    return op;
  };
  async function done() {
    for (let i = 0; i < 10; i++) {
      await tick();
      if (!detail().painting) return detail();
    }
    throw Error("PAINT_NOT_SETTLED");
  }
  const advance = () => stories.turn(id, { requestId: randomUUID(), kind: "continue", text: "", revision: detail().revision },
    () => {}, new AbortController().signal);
  return { id, opened, images, stories, done, paint, advance, detail };
}

test("开篇封面与电影分镜不阻塞正文，自动限额覆盖排队、手动画面单独计量", async t => {
  const gate = deferred<void>();
  const { images, advance, opened, done, paint, detail } = setup(t, { drawing: "cinema", imageLimit: 2 }, () => gate.promise);
  assert.equal(opened.painting, 1);
  await advance();
  assert.equal(detail().turns.length, 2);
  assert.equal(images.length, 1);
  assert.equal(detail().painting, 2);
  gate.resolve();
  const story = await done();
  assert.equal(story.costs.automatic, 2);
  assert.equal(story.volumes[0]!.cover, null, "改变事实之前的迟到封面不再应用");
  assert.deepEqual(story.artwork.map(art => art.kind), ["cover", "scene"], "完整返图保存在画册");
  assert.equal(images[1]!.quality, "high");
  assert.match(images[1]!.prompt, /旧桥.*损毁/u);
  assert.match(images[1]!.prompt, /红色大衣/u);
  assert.deepEqual([images[1]!.width, images[1]!.height], [2048, 1152]);
  paint({ frame: 1 });
  assert.equal((await done()).costs.images, 3);
  assert.equal(detail().costs.automatic, 2);
});

test("重画不影响手选封面，同一请求不二次收费，失败不吞旧图", async t => {
  let fail = false;
  const { paint, id, stories, images, done, detail } = setup(t, {}, async () => { if (fail) throw new Error("OFFLINE"); });
  const first = paint();
  stories.paint(id, first);
  assert.throws(() => paint(), { code: "STORY_PAINT_BUSY" });
  await done();
  stories.paint(id, first);
  const edited = stories.edit(id, 1, { kind: "cover", asset: first.requestId });
  const cover = edited.volumes[0]!.cover!;
  assert.notEqual(cover, first.requestId);
  const second = paint();
  await done();
  assert.equal(images.length, 2);
  assert.doesNotMatch(images[1]!.prompt, /它又亮了/);
  assert.equal(stories.image(id, cover).data.toString(), "picture-1");
  assert.equal(stories.image(id, second.requestId).data.toString(), "picture-2");
  assert.throws(() => stories.image(id, first.requestId), { code: "STORY_IMAGE_MISSING" });
  fail = true;
  paint();
  assert.ok((await done()).imageError);
  assert.equal(detail().costs.images, 3);
  assert.equal(detail().costs.unknown, 1);
  assert.equal(detail().artwork.length, 2);
});

test("定妆候选手选后才进入绘影参考，回画旧事沿用当时状态", async t => {
  const { id, stories, images, paint, done, detail, advance } = setup(t);
  const portrait = paint({ kind: "portrait", name: "秦青" });
  const first = await done();
  assert.equal(first.artwork[0]!.selected, false);
  assert.ok(images[0]!.height > images[0]!.width);
  stories.edit(id, 1, { kind: "portrait", asset: portrait.requestId });
  paint();
  await done();
  assert.equal(images[1]!.references.length, 1);
  await advance();
  paint();
  await done();
  assert.match(images[2]!.prompt, /损毁/);
  assert.equal(images[2]!.references.length, 0);
  paint({ turnId: detail().turns[0]!.id });
  await done();
  assert.doesNotMatch(images[3]!.prompt, /损毁/);
  assert.equal(detail().artwork.length, 3);
});

test("修正事实、撤回和整部删除后均不会发布在途旧图", async t => {
  for (const kind of ["fact", "undo", "delete"] as const) {
    const gate = deferred<void>();
    const { advance, stories, id, paint, detail } = setup(t, {}, () => gate.promise);
    await advance();
    paint();
    await tick();
    if (kind === "delete") stories.remove(id, 2);
    else if (kind === "undo") stories.edit(id, 2, { kind });
    else stories.edit(id, 2, { kind, subject: "秦青", detail: "双手均已缺失" });
    gate.resolve();
    await tick();
    if (kind === "delete") assert.equal(stories.list().books.length, 0);
    else assert.equal(detail().artwork.length, 0);
  }
});

test("迟到的场景保留在原分镜，不穿过新事实的复用界限", async t => {
  const gate = deferred<void>();
  const { opened, paint, advance, done, images } = setup(t, {}, () => gate.promise);
  const input = paint();
  await tick();
  assert.equal(images.length, 1);
  await advance();
  gate.resolve();
  const story = await done();
  assert.equal(story.validFrom, 2);
  assert.equal(story.artwork[0]!.id, input.requestId);
  assert.equal(story.artwork[0]!.turnId, opened.turns[0]!.id);
  assert.equal(story.volumes[0]!.cover, null);
});

test("只在首访地点绘影时，开卷不另收封面次数", async t => {
  const { opened, images, advance, done } = setup(t, { drawing: "places", imageLimit: 1 });
  assert.equal(opened.painting, 0);
  await advance();
  const story = await done();
  assert.equal(images.length, 1);
  assert.equal(story.artwork[0]!.kind, "scene");
  assert.equal(story.costs.automatic, 1);
});

test("手改永久事实后撤回一轮，修正仍在且新时间线不复用矛盾旧图", async t => {
  const { id, advance, paint, done, detail, stories } = setup(t);
  const earlier = paint();
  await done();
  await advance();
  stories.edit(id, detail().revision, { kind: "fact", subject: "秦青", detail: "左臂戴着固定支架" });
  const restored = stories.edit(id, detail().revision, { kind: "undo" });
  assert.deepEqual(restored.world.facts, [{ subject: "秦青", detail: "左臂戴着固定支架" }]);
  assert.ok(restored.retired?.includes(earlier.requestId));
  const next = paint();
  assert.equal((await done()).artwork[0]!.id, next.requestId);
});
