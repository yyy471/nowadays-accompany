import assert from "node:assert/strict";
import test from "node:test";
import { createFixtureWithModel, deferred } from "../fixtures/story-models.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { demoProject, projectAnswer } from "../fixtures/story-fixture.js";
import { activeLore } from "../../src/domain/story-continuity.js";
import { parsePlan } from "../../src/domain/story-writing.js";
import { parseDiscussion } from "../../src/domain/story-discussion.js";
import type { ProjectProgress } from "../../src/domain/story.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";

test("共创先讨论再确认，草稿能续聊，未采用的提议与模型配置不进入公开故事", async t => {
  const prompts: string[] = [];
  const f = createFixtureWithModel({
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      prompts.push(JSON.stringify(req.messages));
      const answer = ["A 看海，B 修钟。\n@@\n沿用", "好的。\n@@\n【主角】修钟匠", "缺少构想"];
      for (const text of answer[prompts.length - 1]!) yield { type: "text_delta", text };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  t.after(() => f.close());
  const base = await start(f);
  const svc = f.app.services.stories;
  const original = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "test-writer" } });
  const draft = { ...original, plan: null, idea: "", message: "给点灵感" };
  const url = "/v1/story-project";
  const first = await api(base, "POST", url + "/discuss", { draft });
  assert.deepEqual(first.body, { reply: "A 看海，B 修钟。", idea: "" });
  const followup = { ...draft, dialogue: [{ user: draft.message, reply: String(first.body.reply) }], message: "选第二个" };
  assert.equal((await api(base, "PUT", url, { revision: 0, draft: followup })).status, 200);
  assert.deepEqual(svc.list().project.draft, followup);
  const res = await fetch(base + url + "/discuss", {
    method: "POST", headers: { accept: "application/x-ndjson", "content-type": "application/json" }, body: JSON.stringify({ draft: followup }),
  });
  const lines = (await res.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines.at(-1).result.idea, "【主角】修钟匠");
  assert.equal(lines.at(-2).reply, "好的。");
  assert.doesNotMatch(JSON.stringify(lines.slice(0, -1)), /@|修钟匠/u);
  assert.match(prompts[1]!, /B 修钟.*选第二个/u);
  assert.doesNotMatch(prompts[1]!, /test-writer|resourceId/u);
  assert.equal(errorCode(await api(base, "POST", url + "/discuss", { draft: followup })), "STORY_DISCUSSION_FORMAT");
  assert.deepEqual(svc.list().project.draft, followup);
  assert.equal(svc.list().books.length, 0);
  assert.equal(errorCode(await api(base, "POST", url + "/propose", { draft: followup })), "STORY_IDEA_REQUIRED");
  const saved = svc.project(1, { ...original, dialogue: followup.dialogue });
  assert.doesNotMatch(JSON.stringify(svc.publish(saved.revision)), /B 修钟|给点灵感/u);
  assert.equal(prompts.length, 3);
});

test("按目录分稿，只补缺漏，开篇遵循锁定与实际在场名单，不采纳未选灵感", async t => {
  const requests: ModelRequest[] = [];
  let worlds = 0;
  const f = createFixtureWithModel({
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      requests.push(req);
      const answer = projectAnswer(req)!;
      const data = JSON.parse(answer);
      if (data.lore && ++worlds === 1) data.lore.pop();
      yield { type: "text_delta", text: JSON.stringify(data) };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "offline" } });
  draft.options.writeReasoningEffort = "high";
  draft.options.analysisReasoningEffort = "off";
  draft.dialogue = [{ user: "换一个", reply: "未选的飞船设定" }];
  const previews: ProjectProgress[] = [];
  const plan = await svc.narrator.propose(draft, "", new AbortController().signal, p => previews.push(p));
  assert.equal(worlds, 2);
  assert.equal(requests.length, 5);
  assert.deepEqual(requests.map(r => r.sampling?.reasoningEffort), ["off", "off", "off", "off", "high"]);
  assert.doesNotMatch(JSON.stringify(requests), /未选的飞船设定/u);
  assert.deepEqual(JSON.parse(String(requests.at(-2)!.messages[0]!.content)).本批指定, ["修钟人"]);
  assert.match(String(requests.at(-1)!.messages[0]!.content), /票价两元。/u);
  assert.deepEqual(plan.world.lore[0], draft.plan!.world.lore[0]);
  assert.equal(plan.world.lore.length, 3);
  assert.deepEqual(plan.world.people.map(p => [p.name, p.present]), [["秦青", true], ["林岚", false]]);
  const contents = previews.filter(p => p.samples);
  assert.deepEqual(contents[0]!.samples!.map(s => s.title), ["车票", "沿途住宿", "修钟人", "秦青", "林岚"]);
  assert.equal(contents[0]!.samples![2]!.excerpt, "修钟人要登记领料。");
  assert.equal(contents.at(-1)!.samples![2]!.excerpt, plan.world.lore[2]!.text);
  assert.doesNotMatch(JSON.stringify(contents), /未选的飞船设定/u);
  assert.equal(previews.at(-1)!.characters, 2);
  assert.equal(previews.at(-1)!.articles, 3);
  assert.equal(svc.list().project.draft, null);
  const minimal = { ...plan, world: { ...plan.world, people: [], lore: [] }, title: "新片名" };
  const edited = parsePlan(JSON.stringify(minimal), { ...draft, plan });
  assert.deepEqual(edited.world, plan.world);
});

test("世界书会按本轮动作别名找到目录末尾的条目，保留保护项", () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ title: "小巷" + i, text: "相邻街区".repeat(30), category: "旅途", locked: false }));
  const money = { title: "王国货币与金融", text: "可凭两枚银币住一晚。", category: "生计", locked: false, keywords: ["银币", "住宿"] };
  const result = activeLore([...items, money], "小巷1和小巷2", 500, "我掏出两枚银币。");
  assert.equal(result[0], money);
});

test("长篇按目录生成三批世界和两批群像，取消中断并发任务，续试不混入旧回包", async t => {
  const topics = Array.from({ length: 32 }, (_, i) => ({ title: "约定" + i, category: "地区" + i % 6, rule: "第" + i + "地的往来限制" }));
  const cast = Array.from({ length: 11 }, (_, i) => ({ name: "船员" + i, role: "第" + i + "班领航", core: i < 4 }));
  const batches: number[] = [];
  const abort = new AbortController();
  const ready = deferred<void>();
  let interrupt = true;
  let running = 0;
  let closed = 0;
  const f = createFixtureWithModel({
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      const system = req.system ?? "";
      const input = JSON.parse(String(req.messages[0]!.content));
      let result;
      if (system.includes("作品总纲")) {
        result = { ...demoProject().plan, scope: "serial", topics, cast, outline: "沿海岸走" };
      } else if (input.本批指定) {
        if (interrupt) {
          if (++running === 3) ready.resolve();
          await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
          closed++;
          req.signal!.throwIfAborted();
        }
        const names = (input.本批指定 as string[]).reverse();
        batches.push(names.length);
        result = system.includes("世界书正文") ? { lore: names.map(title => ({ title, keywords: ["领航"],
          text: title + "限制了领航员的轮班时间。码头上每位领航员交班要与接替的船员当面核对潮汐表，签字确认。" })) }
          : { people: names.map(name => ({ name, identity: "领航员", appearance: "毛呢大衣", nature: "守时", bond: "尚未相识" })) };
      } else {
        assert.equal(input.人物.length, cast.length);
        assert.equal(input.世界书.length, topics.length);
        result = { world: { place: "码头" }, opening: ["灯亮了。"], present: [cast[2]!.name] };
      }
      yield { type: "text_delta", text: JSON.stringify(result) };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = { ...demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "offline" } }), plan: null };
  svc.project(0, draft);
  const work = svc.narrator.propose(draft, "", abort.signal);
  await Promise.race([ready.promise, work]);
  abort.abort();
  await assert.rejects(work, /停止|abort/iu);
  assert.equal(closed, 3);
  assert.deepEqual(svc.list().project.draft, draft);
  assert.equal(svc.narrator.busy("project"), false);
  interrupt = false;
  const result = await svc.narrator.propose(draft, "", new AbortController().signal);
  assert.deepEqual(batches.sort((a, b) => a - b), [4, 5, 6, 14, 14]);
  assert.deepEqual(result.world.lore.map(a => a.title), topics.map(a => a.title));
  assert.deepEqual(result.world.people.map(a => a.name), cast.map(a => a.name));
  assert.deepEqual(result.world.people.filter(a => a.present).map(a => a.name), ["船员2"]);
  assert.equal(parseDiscussion("接着聊。\n@@沿用。", draft.idea).idea, draft.idea);
});

test("共创可单改画风，手选不被建议覆盖，画法不会挤进正文设定", () => {
  const answer = "可以保留纸纹。\n@@\n沿用\n【作品画风】精致轻厚涂｜保留细小纸纹";
  assert.deepEqual(parseDiscussion(answer, "向北旅行"), { reply: "可以保留纸纹。", idea: "向北旅行",
    artStyle: { preset: "painterly", detail: "保留细小纸纹", suggested: true } });
  assert.equal(parseDiscussion(answer.replace("精致轻厚涂", "水彩绘本"), "原稿").artStyle, undefined);
  const split = answer.replace("】精致", "】\r\n\r\n精致");
  assert.deepEqual(parseDiscussion(split, "原稿"), parseDiscussion(answer, "原稿"));
  assert.deepEqual(parseDiscussion(split, "原稿", { preset: "cel" }), { reply: "可以保留纸纹。", idea: "原稿" });
  assert.equal(parseDiscussion("好。\n@@\n新稿\n【作品画风】\n【开篇】出发", "").idea, "新稿\n【开篇】出发");
  assert.deepEqual(parseDiscussion(answer, "原稿", { preset: "model" }), { reply: "可以保留纸纹。", idea: "原稿" });
  assert.deepEqual(parseDiscussion("好。\n@@\n新稿\n【作品画风】未知档", "旧稿"), { reply: "好。", idea: "新稿" });
});
