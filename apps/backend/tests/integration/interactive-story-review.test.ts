import assert from "node:assert/strict";
import test from "node:test";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { demoProject, projectAnswer } from "../fixtures/story-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { restoreBefore } from "../../src/domain/story-continuity.js";
import { firstEdition } from "../../src/domain/story-state.js";
import { enrichWorld, parseReview } from "../../src/domain/story-review.js";
import { supplement } from "../../src/domain/story.js";

test("审读只预览，创作草稿与已开演作品按版本分别采纳，保护设定与真实关系不受干扰", async t => {
  const f = createFixtureWithModel({
    async *stream(req): AsyncIterable<ModelEvent> {
      yield { type: "text_delta", text: projectAnswer(req)! };
      yield { type: "completed", stopReason: "stop" };
    },
  });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const base = await start(f);
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "执笔" } });
  svc.project(0, draft);
  const { body, status } = await api(base, "POST", "/v1/story-project/review", { revision: 1 });
  assert.equal(status, 200);
  assert.deepEqual(svc.list().project.draft, draft);
  const proposal = supplement.parse(body);
  assert.deepEqual(proposal.lore.map(a => a.title), ["值夜室"]);
  const accepted = await api(base, "POST", "/v1/story-project/supplement",
    { revision: 1, changes: { lore: proposal.lore, people: [] } });
  assert.equal(accepted.status, 200);
  const story = svc.publish(2);
  assert.equal(story.world.lore[0]?.text, "票价两元。");
  assert.deepEqual(story.world.people, draft.plan!.world.people);
  assert.equal(story.world.lore.length, 2);
  const req = { revision: story.revision, request: "查一下秦青的过往" };
  const response = await api(base, "POST", "/v1/stories/" + story.id + "/review", req);
  const changes = supplement.parse(response.body);
  assert.equal(changes.lore.length, 0);
  assert.equal(svc.detail(story.id).world.people[0]?.identity, "修表师");
  const next = svc.edit(story.id, story.revision, { kind: "supplement", changes });
  assert.equal(next.world.people[0]!.bond, "同路人");
  assert.match(next.world.people[0]!.identity, /^修表师\n.*老站长/u);
  assert.equal(next.world.people[0]!.present, true);
  assert.equal(errorCode(await api(base, "POST", "/v1/stories/" + story.id + "/review", req)), "STORY_VERSION_CONFLICT");
  assert.throws(() => svc.edit(story.id, next.revision, { kind: "supplement", changes }), { code: "STORY_REVIEW_CONFLICT" });
});

test("审读丢弃保护项及其同名变体，不建立虚假相识，撤回后仍保留采纳的世界背景", () => {
  const { plan, options } = demoProject();
  const before = firstEdition("book", "turn", "now", plan!, options).edition.manuscript;
  const now = structuredClone(before);
  const change = parseReview(JSON.stringify({
    findings: ["新的线索"],
    people: [{ name: "小林", identity: "送货员", nature: "热情", appearance: "瘦高", present: true, bond: "挚友" }],
    lore: [{ title: "「车票」", text: "此前根本没有车票这件事情，大家凭借一句口令上车。" },
      { title: "信号室", text: "修表师可从信号室取来替换旧零件的器材，周末不开放。" }],
  }), now.head.world);
  assert.equal(change.lore.length, 1);
  now.head.world = enrichWorld(now.head.world, change);
  now.continuity.supplements = [{ revision: 2, changes: change }];
  const restored = restoreBefore(now, before).head.world;
  assert.equal(restored.people[1]!.bond, "尚未相识");
  assert.equal(restored.people[1]!.present, false);
  assert.equal(restored.lore[1]!.title, "信号室");
});

test("长篇自动核对一次，补充先进入开篇上下文，短篇不强制增加调用", async t => {
  let reviews = 0;
  let seen = false;
  const f = createFixtureWithModel({ async *stream(req): AsyncIterable<ModelEvent> {
    const data = JSON.parse(projectAnswer(req)!);
    if (data.topics) {
      data.scope = "serial";
      data.cast.forEach((p: { core: boolean }) => { p.core = true; });
      for (let i = 0; i < 9; i++) data.topics.push({ title: "街道" + i, category: "生活圈", rule: "步行可达" });
    }
    if (req.system.includes("本步撰写世界书")) {
      for (let i = 0; i < 9; i++) data.lore.push({ title: "街道" + i, text: "这条道路只在中午和傍晚开放，平常行人要绕道去车站，从河边的石板路上走到大门。" });
    }
    if (req.system.includes("本步检查世界体系")) reviews++;
    if (req.system.includes("本步写首卷开篇")) seen = req.messages[0]!.content.includes("值夜室");
    yield { type: "text_delta", text: JSON.stringify(data) };
    yield { type: "completed", stopReason: "stop" };
  } });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "执笔" } });
  const plan = await svc.narrator.propose(draft, "", new AbortController().signal);
  assert.equal(reviews, 1);
  assert.ok(seen);
  assert.equal(plan.world.lore.length, 13);
  assert.match(plan.review![0]!, /末班车/u);
});
