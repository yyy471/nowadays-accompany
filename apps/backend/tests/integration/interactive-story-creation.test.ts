import assert from "node:assert/strict";
import test from "node:test";
import { createFixtureWithModel } from "../fixtures/conversation-fixture.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";
import { demoProject } from "../fixtures/story-fixture.js";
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
