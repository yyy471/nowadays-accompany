import assert from "node:assert/strict";
import test from "node:test";
import { createFixtureWithModel, deferred } from "../fixtures/conversation-fixture.js";
import { demoProject, projectAnswer } from "../fixtures/story-fixture.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";

test("Pi 自行查阅早期讨论和人物，保留协议续轮块与多工具回执，不提供工程及跨角色能力", async t => {
  const seen: ModelRequest[] = [];
  const continuation = { protocol: "google-gemini" as const, baseUrl: "https://offline.invalid",
    modelName: "搭档", items: [{ signature: "继续这一轮" }] };
  const f = createFixtureWithModel({
    async *stream(req): AsyncIterable<ModelEvent> {
      seen.push(req);
      if (seen.length === 1) {
        yield { type: "tool_call", callId: "a", name: "recall_choices", arguments: { query: "旧伞" } };
        yield { type: "tool_call", callId: "b", name: "read_dossier", arguments: { query: "秦青" } };
        yield { type: "tool_call", callId: "c", name: "storycraft", arguments: {} };
        yield { type: "completed", stopReason: "tool_calls", continuation };
      } else {
        yield { type: "text_delta", text: "旧伞在修表师那里。\n@@\n沿用" };
        yield { type: "completed", stopReason: "stop" };
      }
    },
  });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "搭档" } });
  draft.message = "还记得那件事吗？";
  draft.dialogue = [{ user: "旧伞藏在哪里", reply: "钟表铺" }, ...Array.from({ length: 30 }, () => ({ user: "听雨", reply: "嗯" }))];
  svc.project(0, draft);
  assert.match((await svc.narrator.discuss(draft, new AbortController().signal)).reply, /旧伞/u);
  assert.deepEqual(seen[0]!.tools.map(s => s.name), ["read_dossier", "storycraft", "recall_choices"]);
  assert.doesNotMatch(JSON.stringify(seen[0]!.messages), /旧伞/u);
  assert.equal(seen.length, 2);
  const round = seen[1]!.messages;
  assert.deepEqual(round.map(m => m.role), ["user", "assistant", "tool", "tool", "tool"]);
  assert.deepEqual(round[1]?.role === "assistant" && round[1].continuation, continuation);
  assert.match(round[2]!.content, /钟表铺/u);
  assert.match(round[3]!.content, /父亲的怀表/u);
  assert.match(round[4]!.content, /从选择得到可继续的生活/u);
  assert.doesNotMatch(JSON.stringify(round), /阿澄|credentialRef/u);
});

test("玩家更新构想后，拒绝过期草稿的同批工具与迟到写入", async t => {
  const ready = deferred<void>();
  const edited = deferred<void>();
  let count = 0;
  const f = createFixtureWithModel({
    async *stream(): AsyncIterable<ModelEvent> {
      count++;
      ready.resolve();
      await edited.promise;
      yield { type: "tool_call", callId: "stale", name: "read_dossier", arguments: { query: "" } };
      yield { type: "completed", stopReason: "tool_calls" };
    },
  });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "搭档" } });
  svc.project(0, draft);
  const work = svc.narrator.propose(draft, "", new AbortController().signal);
  await Promise.race([ready.promise, work]);
  svc.project(1, { ...draft, idea: "改去山里。" });
  edited.resolve();
  await assert.rejects(work, { code: "STORY_VERSION_CONFLICT" });
  assert.equal(count, 1);
  assert.equal(svc.list().project.draft?.idea, "改去山里。");
});

test("已确认的工作稿在开篇截断后只续开篇，不自动重试。另存不同构想会清空进度", async t => {
  const calls: string[] = [];
  let truncate = true;
  const f = createFixtureWithModel({
    async *stream(req): AsyncIterable<ModelEvent> {
      const opening = req.system.includes("本步写首卷开篇");
      calls.push(opening ? "开篇" : "资料");
      yield { type: "text_delta", text: projectAnswer(req)! };
      yield { type: "completed", stopReason: truncate && opening ? "length" : "stop" };
    },
  });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "搭档" } });
  const run = () => svc.narrator.propose(draft, "", new AbortController().signal);
  svc.project(0, draft);
  await assert.rejects(run(), { code: "STORY_INCOMPLETE" });
  assert.equal(calls.length, 4);
  svc.project(1, draft);
  truncate = false;
  assert.equal((await run()).world.lore.length, 3);
  assert.deepEqual(calls.slice(3), ["开篇", "开篇"]);
  truncate = true;
  await assert.rejects(run(), { code: "STORY_INCOMPLETE" });
  svc.project(2, { ...draft, idea: "另外一个故事" });
  svc.project(3, draft);
  truncate = false;
  await run();
  assert.equal(calls.length, 13);
});
