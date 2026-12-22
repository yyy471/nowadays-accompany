import assert from "node:assert/strict";
import test from "node:test";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { demoProject, projectAnswer } from "../fixtures/story-fixture.js";
import { activeLore } from "../../src/domain/story-continuity.js";
import { parsePlan } from "../../src/domain/story-writing.js";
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
  draft.dialogue = [{ user: "换一个", reply: "未选的飞船设定" }];
  const previews: ProjectProgress[] = [];
  const plan = await svc.narrator.propose(draft, "", new AbortController().signal, p => previews.push(p));
  assert.equal(worlds, 2);
  assert.equal(requests.length, 5);
  assert.doesNotMatch(JSON.stringify(requests), /未选的飞船设定/u);
  assert.deepEqual(JSON.parse(String(requests.at(-2)!.messages[0]!.content)).本批指定, ["修钟人"]);
  assert.match(String(requests.at(-1)!.messages[0]!.content), /票价两元。/u);
  assert.deepEqual(plan.world.lore[0], draft.plan!.world.lore[0]);
  assert.equal(plan.world.lore.length, 3);
  assert.deepEqual(plan.world.people.map(p => [p.name, p.present]), [["秦青", true], ["林岚", false]]);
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
