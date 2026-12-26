import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import { createFixtureWithModel, deferred, ScriptedChatModel } from "../fixtures/story-models.js";
import { demoProject } from "../fixtures/story-fixture.js";
import { stageTimeline } from "../../src/domain/story-stage.js";
import type { PaintTask } from "../../src/application/story/painter.js";
import type { PaintInput, StoryOptions } from "../../src/domain/story.js";

function setup(t: TestContext, options: Partial<StoryOptions> = {}, draw?: (task: PaintTask) => Promise<void>, model?: ScriptedChatModel) {
  const images: PaintTask[] = [];
  const writer = model ?? new ScriptedChatModel([[
    { type: "text_delta", text: '【旁白】旧桥断了。\n【秦青】“走吧。”\n【旁白】我们到了山脚。\n@@\n' +
      '{"beat":"到山脚","place":"山脚","arrival":3,"facts":[{"subject":"旧桥","detail":"损毁"}],"shots":[1,2,3,48],"keyframe":2,"major":true}' },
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
  return { id, opened, images, stories, done, paint, advance, detail, directory: fixture.app.services.modelDirectory };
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
  assert.match(images[1]!.prompt, /滨海站/u);
  assert.doesNotMatch(images[1]!.prompt, /山脚/u);
  assert.deepEqual([images[1]!.width, images[1]!.height], [2048, 1152]);
  paint({ frame: 1 });
  assert.equal((await done()).costs.images, 3);
  assert.equal(detail().costs.automatic, 2);
});

test("手动绘制的本幕在下一段仍然可见，另画下一段保留原图，到达新场景时退场", async t => {
  const { paint, advance, done, images } = setup(t);
  await advance();
  const first = paint({ frame: 0 });
  const story = await done();
  const turn = story.turns.at(-1)!;
  const timeline = stageTimeline(story.turns);
  const scene = story.artwork.find(a => a.id === first.requestId)!;
  assert.equal(timeline.valid(scene, turn, 1), true);
  assert.equal(timeline.valid(scene, turn, 2), false);
  const next = paint({ frame: 1 });
  const updated = await done();
  assert.deepEqual(updated.artwork.map(a => a.id), [first.requestId, next.requestId]);
  assert.equal(images.length, 2);
  assert.equal(updated.costs.automatic, 0);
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

test("分镜绘影按抵达行换景，未读镜头不能用作书架封面", async t => {
  const { id, images, paint, stories, advance, done } = setup(t);
  await advance();
  paint({ frame: 1 });
  await done();
  const final = paint({ frame: 2 });
  const saved = await done();
  assert.match(images[0]!.prompt, /滨海站/u);
  assert.doesNotMatch(images[0]!.prompt, /山脚/u);
  assert.match(images[1]!.prompt, /山脚/u);
  assert.doesNotMatch(images[1]!.prompt, /滨海站|走吧/u);
  const choose = () => stories.edit(id, saved.revision, { kind: "cover", asset: final.requestId });
  assert.throws(choose, { code: "STORY_COVER_INVALID" });
  stories.progress(id, saved.revision, { ...saved.progress, frame: 2 });
  assert.ok(choose().volumes[0]!.cover);
});

test("事实变化前的定妆和场景仅供回看，不能重新选用或当作调整底图", async t => {
  const { id, paint, stories, advance, done, images } = setup(t);
  const shot = paint();
  await done();
  const portrait = paint({ kind: "portrait", name: "秦青" });
  await done();
  await advance();
  const latest = stories.detail(id);
  assert.equal(latest.artwork.length, 2);
  assert.throws(() => stories.edit(id, latest.revision, { kind: "cover", asset: shot.requestId }), { code: "STORY_COVER_INVALID" });
  assert.throws(() => stories.edit(id, latest.revision, { kind: "portrait", asset: portrait.requestId }), { code: "STORY_PORTRAIT_INVALID" });
  assert.throws(() => paint({ kind: "portrait", name: "秦青", base: portrait.requestId }), { code: "STORY_REFERENCE_INVALID" });
  assert.equal(images.length, 2);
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

function answer(text: string) {
  return [{ type: "text_delta", text }, { type: "completed", stopReason: "stop" }] as const;
}
const handoff = "【旁白】列车开进东站。\n【旁白】秦青递给我一把铜钥匙。\n【旁白】我把钥匙装好。\n@@\n" +
  '{"beat":"递钥匙","place":"东站","arrival":1,"keyframe":2,"major":true,"present":["秦青"],"shots":[2]}';
const composition = '{"shots":[{"line":1,"kind":"environment","composition":"站台与车灯"},{"line":2,"kind":"moment","through":2,"subjects":["秦青"],"composition":"交接时站台仍清晰可见"}]}';

test("初到与交接同轮，关键帧只画交接，电影档一起规划，空镜无人物资料", async t => {
  for (const drawing of ["keyframes", "cinema", "places"] as const) {
    const writer = new ScriptedChatModel([[...answer(handoff)], [...answer(composition)]]);
    const { images, advance, done } = setup(t, { drawing }, undefined, writer);
    await done();
    await advance();
    const story = await done();
    const scenes = story.artwork.filter(a => a.kind === "scene");
    assert.deepEqual(scenes.map(a => a.frame), drawing === "cinema" ? [0, 1] : drawing === "places" ? [0] : [1]);
    assert.equal(writer.requests.length, 2);
    assert.match(writer.requests[1]!.system, /画面导演/);
    assert.equal(story.costs.requests, images.length + 2);
    assert.equal(story.costs.automatic, images.length, "文字规划不占本卷图片额度");
    if (drawing !== "keyframes") {
      assert.equal(scenes[0]!.display?.kind, "environment");
      const env = images[drawing === "places" ? 0 : 1]!;
      assert.deepEqual(env.references, []);
      assert.match(env.prompt, /站台与车灯/);
      assert.doesNotMatch(env.prompt, /秦青|阿黎|钥匙|红色大衣/);
    }
    if (drawing !== "places") {
      assert.deepEqual(scenes.at(-1)!.display, { kind: "moment", through: 1, subjects: ["秦青"] });
      assert.match(images.at(-1)!.prompt, /交接时站台仍清晰可见/);
      assert.doesNotMatch(images.at(-1)!.prompt, /装好/);
    }
  }
});

test("快读时撤掉未派发的普通旧图，手动与重要镜头保留，队列让出自动名额", async t => {
  const gate = deferred<void>();
  const writer = new ScriptedChatModel([
    [...answer(handoff.replace('"major":true', '"major":false'))],
    [...answer("【旁白】桥上炸起一道光。\n@@\n" + '{"beat":"闪光","keyframe":1,"major":true}')],
    [...answer('{"shots":[{"line":1,"kind":"tableau","composition":"桥面被照亮"}]}')],
  ]);
  const { done, images, paint, advance, detail } = setup(t, { drawing: "keyframes", imageLimit: 2 }, () => gate.promise, writer);
  await tick();
  await advance();
  const old = detail().turns[1]!;
  assert.equal(detail().painting, 2);
  paint({ turnId: old.id, frame: 2, direction: "手动保留" });
  await advance();
  assert.equal(detail().painting, 3);
  gate.resolve();
  const final = await done();
  assert.equal(writer.requests.length, 3);
  assert.equal(final.costs.automatic, 2);
  assert.equal(images.length, 3);
  assert.match(images[1]!.prompt, /手动保留/);
  assert.match(images[2]!.prompt, /桥面被照亮/);
  assert.equal(final.artwork.at(-1)?.display?.kind, "tableau");
  assert.equal(final.artwork.some(a => a.turnId === old.id && a.frame === 1), false);
});

test("规划异常只按原镜头绘制一次，零额度不发起规划", async t => {
  for (const imageLimit of [0, 1]) {
    const writer = new ScriptedChatModel([[...answer(handoff)], [...answer("未返回可用镜头")]]);
    const { done, advance, images } = setup(t, { drawing: "places", imageLimit }, undefined, writer);
    await advance();
    const final = await done();
    assert.equal(writer.requests.length, imageLimit + 1);
    assert.equal(images.length, imageLimit);
    if (imageLimit) {
      assert.match(final.imageError!, /规划不可用/);
      assert.match(images[0]!.prompt, /无人环境空镜/);
    }
  }
});

test("同轮经两地，未填抵达行也按实际位置分别取景，终点不重画沿途动作", async t => {
  const writer = new ScriptedChatModel([
    [...answer('【旁白】大钟敲了三下。\n【旁白】我到渡口，跳上船。\n【旁白】上岸，走进花店。\n@@\n' +
      '{"beat":"抵达花店","place":"花店","cuts":[{"line":2,"place":"渡口"},{"line":3,"place":"花店"}]}')],
    [...answer('{"shots":[]}')],
  ]);
  const { done, images, advance } = setup(t, { drawing: "cinema" }, undefined, writer);
  await done();
  await advance();
  const story = await done();
  assert.equal(story.turns.at(-1)!.arrival, 2);
  assert.equal(images.length, 4);
  assert.match(images[1]!.prompt, /滨海站/);
  assert.doesNotMatch(images[1]!.prompt, /渡口|花店/);
  assert.match(images[2]!.prompt, /渡口/);
  assert.doesNotMatch(images[2]!.prompt, /大钟|花店/);
  assert.match(images[3]!.prompt, /花店/);
  assert.doesNotMatch(images[3]!.prompt, /渡口|跳上船/);
});

const talking = '【秦青】“再等一会吧。”\n【旁白】风轻轻吹过。\n@@\n{"beat":"交谈"}';

test("手绘后换画风，同场续写无关键帧也补一个新画法空镜，后续闲谈复用", async t => {
  const writer = new ScriptedChatModel([[...answer(talking)], [...answer(talking)], [...answer(talking)]]);
  const { id, stories, paint, done, advance, images } = setup(t, { drawing: "keyframes" }, undefined, writer);
  await done();
  paint();
  const before = await done();
  stories.edit(id, before.revision, { kind: "settings", options: { ...before.options,
    artStyle: { preset: "custom", detail: "雨后澄澈的动画场景" } } });
  await advance();
  const next = await done();
  const art = next.artwork.at(-1)!;
  assert.equal(art.turnId, next.turns.at(-1)!.id);
  assert.equal(art.frame, 0);
  assert.equal(art.display?.kind, "environment");
  assert.match(images.at(-1)!.prompt, /雨后澄澈的动画场景/);
  await advance();
  await done();
  await advance();
  const story = await done();
  assert.equal(images.length, 3, "封面、手绘、补景各一张");
  assert.equal(story.costs.automatic, 2);
  assert.equal(writer.requests.length, 3, "补空镜不额外请求文字规划");
});

test("关键帧动作过期后补景，排队期间和补景完成后都不重复请求", async t => {
  const gate = deferred<void>();
  const writer = new ScriptedChatModel([[...answer(handoff)], [...answer(composition)],
    [...answer(talking)], [...answer(talking)], [...answer(talking)]]);
  const { done, advance, images, detail } = setup(t, { drawing: "keyframes" },
    async task => { if (task.prompt.includes("无人环境空镜")) await gate.promise; }, writer);
  await done();
  await advance();
  assert.equal((await done()).artwork.at(-1)!.display?.kind, "moment");
  await advance();
  await tick();
  assert.equal(detail().painting, 1);
  await advance();
  assert.equal(detail().painting, 1);
  gate.resolve();
  assert.equal((await done()).artwork.at(-1)!.display?.kind, "environment");
  await advance();
  assert.equal((await done()).costs.automatic, 3);
  assert.equal(images.length, 3);
});

test("同场无图时全手动、仅新地点和封面已用完额度的关键帧档均不补图", async t => {
  for (const drawing of ["manual", "places", "keyframes"] as const) {
    const writer = new ScriptedChatModel([[...answer(talking)]]);
    const { done, advance, images } = setup(t, { drawing, imageLimit: 1 }, undefined, writer);
    await done();
    await advance();
    const story = await done();
    assert.equal(story.artwork.some(art => art.kind === "scene"), false);
    assert.equal(images.length, drawing === "keyframes" ? 1 : 0);
    assert.equal(writer.requests.length, 1);
  }
});

test("电影档同地对白沿用仍有效的场面，不为下一句重复规划付费", async t => {
  const writer = new ScriptedChatModel([
    [...answer('【旁白】秦青在东站长椅上坐下。\n@@\n{"beat":"候车","place":"东站","arrival":1,"present":["秦青"]}')],
    [...answer('{"shots":[{"line":1,"kind":"tableau","subjects":["秦青"],"composition":"长椅候车"}]}')],
    [...answer('【秦青】“等车的时候，给你讲个故事。”\n@@\n{"beat":"交谈","present":["秦青"]}')],
  ]);
  const { done, advance, images } = setup(t, { drawing: "cinema" }, undefined, writer);
  await done();
  await advance();
  await done();
  await advance();
  const story = await done();
  assert.equal(story.turns.length, 3);
  assert.equal(writer.requests.length, 3);
  assert.equal(images.length, 2);
  assert.equal(story.costs.automatic, 2);
});

test("明确的物件特写不带出在场人物的定妆和档案，也不把空名单当成漏填", async t => {
  const writer = new ScriptedChatModel([
    [...answer('【秦青】“看看那个。”\n【旁白】桌上的灯熄灭了。\n@@\n' +
      '{"beat":"灯灭","present":["秦青"],"major":true,"keyframe":2}')],
    [...answer('{"shots":[{"line":2,"kind":"tableau","subjects":[],"composition":"只取熄灭的灯与桌面"}]}')],
  ]);
  const { id, stories, images, paint, done, detail, advance } = setup(t, { drawing: "keyframes" }, undefined, writer);
  await done();
  const portrait = paint({ kind: "portrait", name: "秦青" });
  await done();
  stories.edit(id, detail().revision, { kind: "portrait", asset: portrait.requestId });
  await advance();
  const story = await done();
  assert.ok(story.turns.at(-1)!.people.includes("秦青"));
  assert.deepEqual(story.artwork.at(-1)!.display?.subjects, []);
  assert.deepEqual(images.at(-1)!.references, []);
  assert.match(images.at(-1)!.prompt, /只取熄灭的灯与桌面/);
  assert.doesNotMatch(images.at(-1)!.prompt, /\["秦青",|定妆参考图/);
});

test("同部封面、定妆和场景沿用画法。改画风以后重绘早先场景仍使用当时画法，撤回不撤设置", async t => {
  const { id, stories, images, paint, done, detail, advance } = setup(t, {
    artStyle: { preset: "watercolor", detail: "细小纸纹" }, drawing: "keyframes", imageLimit: 1,
  });
  const opening = await done();
  paint({ kind: "portrait", name: "秦青" });
  await done();
  paint();
  await done();
  for (const img of images) {
    assert.match(img.prompt, /水彩绘本.*细小纸纹/);
    assert.doesNotMatch(img.prompt, /半厚涂|anime film|赛璐璐/);
  }
  stories.edit(id, detail().revision, { kind: "settings", options: { ...opening.options, artStyle: { preset: "model" } } });
  await advance();
  paint({ turnId: opening.turns[0]!.id });
  await done();
  assert.match(images.at(-1)!.prompt, /细小纸纹/);
  paint({ frame: 2 });
  await done();
  assert.doesNotMatch(images.at(-1)!.prompt, /水彩|半厚涂|anime film/);
  assert.equal(stories.edit(id, detail().revision, { kind: "undo" }).options.artStyle?.preset, "model");
});

test("空镜和画面规划共享画法。换卷不重设，模型切换不清空", async t => {
  const writer = new ScriptedChatModel([[...answer(handoff)], [...answer(composition)]]);
  const { images, advance, done, id, stories } = setup(t, { drawing: "places", artStyle: { preset: "cel" } }, undefined, writer);
  await advance();
  const story = await done();
  assert.match(images[0]!.prompt, /精致赛璐璐/);
  assert.match(JSON.stringify(writer.requests[1]!.messages), /精致赛璐璐/);
  const changed = stories.edit(id, story.revision, { kind: "settings", options: { ...story.options, painter: null } });
  const next = stories.edit(id, changed.revision, { kind: "volume", title: "下一站", chronicle: "已收好钥匙", outline: "继续旅程" });
  assert.equal(next.options.artStyle?.preset, "cel");
});

test("本部画面导演优先，改回执笔或型号失效时不借用其他作品的指定模型", async t => {
  for (const mode of ["selected", "removed", "writer"] as const) {
    const writer = new ScriptedChatModel([[...answer(handoff)], [...answer(composition)]]);
    const { advance, done, directory, stories, id, opened } = setup(t, { drawing: "places", useVisualDirector: true,
      writeReasoningEffort: "high", analysisReasoningEffort: "off", visualReasoningEffort: "low" }, undefined, writer);
    const { resourceId, endpoint } = directory.list().services[0]!;
    const shared = { resourceId, endpoint, modelName: "offline-director" };
    const local = { resourceId, endpoint, modelName: "test-writer" };
    directory.update({ action: "director", model: shared });
    stories.edit(id, opened.revision, { kind: "settings",
      options: { ...opened.options, visualDirector: mode === "writer" ? null : local } });
    if (mode === "removed") directory.update({ action: "remove", kind: "text", model: local });
    await advance();
    await done();
    assert.deepEqual(writer.requests.map(req => req.modelName), ["offline", mode === "selected" ? "test-writer" : "offline"]);
    assert.deepEqual(writer.requests.map(req => req.sampling?.reasoningEffort), ["high", mode === "selected" ? "low" : "off"]);
    assert.deepEqual(directory.list().director, shared);
  }
});

test("仅画面规划使用选定型号。全局未指定、停用或本部关闭时直接用执笔", async t => {
  for (const useVisualDirector of [true, false]) {
    for (const assigned of [true, false]) {
      const writer = new ScriptedChatModel([[...answer(handoff)], [...answer(composition)]]);
      const { advance, done, directory } = setup(t, { drawing: "places", useVisualDirector }, undefined, writer);
      const { resourceId, endpoint } = directory.list().services[0]!;
      if (assigned) directory.update({ action: "director", model: { resourceId, endpoint, modelName: "offline-director" } });
      await advance();
      await done();
      assert.deepEqual(writer.requests.map(req => req.modelName), ["offline", useVisualDirector && assigned ? "offline-director" : "offline"]);
    }
  }
});
