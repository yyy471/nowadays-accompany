import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";
import type { Extraction, Metered, TrialResult, WritingStep } from "../../src/domain/writing-workshop.js";
import { builtinWritingStyles } from "../../src/domain/writing-style.js";
import { projectAnswer, demoProject } from "../fixtures/story-fixture.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/story-models.js";
import { api, errorCode, start } from "../fixtures/fixture-http.js";

const path = "/v1/writing-styles";
const options = { mode: "separate", focus: ["all"], entry: { from: 1, start: 2, through: 3, role: "阿黎", identity: "native" } };
const fixtureText = "第一章 车票\n阿黎的车票掉在了码头。\n第二章 月台\n钟声已经响了。\n第三章 清晨\n北岸收到了夜航暗号。\n第四章 船\n不得读取本章节。";
const stream = (text: string): ModelEvent[] => [{ type: "text_delta", text }, { type: "usage", inputTokens: 40, outputTokens: 10 },
  { type: "completed", stopReason: "stop" }];
async function prepare(t: TestContext, answer: (req: ModelRequest) => string | undefined = () => undefined) {
  const mock = new ScriptedChatModel(Array.from({ length: 40 }, () => (req: ModelRequest) => stream(answer(req) ?? projectAnswer(req) ?? "{}")));
  const fixture = createFixtureWithModel(mock);
  t.after(() => fixture.close());
  const base = await start(fixture);
  const service = fixture.app.services.stories;
  const model = { resourceId: service.list().models[0]!.resourceId, modelName: "offline-chat" };
  const submit = async (url: string, data: object, text = fixtureText) => {
    const form = new FormData();
    form.append("books", new Blob([text]), "海边.md");
    form.append("options", JSON.stringify(data));
    const trial = url === "/trial";
    const response = await fetch(base + path + url, { method: "POST",
      ...(trial ? { body: JSON.stringify(data), headers: { "Content-Type": "application/json" } } : { body: form }) });
    const raw = await response.text();
    const events = raw.trim().split("\n").map(row => JSON.parse(row) as { type?: string; result?: unknown; step?: WritingStep });
    return { status: response.status, raw, events, result: events.at(-1)?.result };
  };
  return { base, service, model, submit, mock, roleId: fixture.roleId };
}

test("文风池保护预置与修订，删除副本不改角色，重设可回到原卡，预览不调模型", async t => {
  const { mock, base, roleId } = await prepare(t);
  const list = await api(base, "GET", path);
  assert.equal(list.status, 200);
  assert.equal((list.body.cards as unknown[]).length, builtinWritingStyles.length);
  const preset = "/v1/roles/" + roleId + "/dialogue-preset";
  const character = await api(base, "GET", "/v1/roles/" + roleId + "/writing-context?mode=short");
  assert.equal(character.status, 200);
  assert.match(String(character.body.text), /阿澄/);
  assert.doesNotMatch(character.raw, /payload|windowId|progression/);
  const edit = { action: "save", revision: 0, cards: [builtinWritingStyles[0]] };
  assert.equal(errorCode(await api(base, "PUT", path, edit)), "WRITING_BUILTIN");
  const card = { ...builtinWritingStyles[0]!, id: randomUUID(), name: "海边" };
  const save = { ...edit, cards: [card] };
  assert.equal((await api(base, "PUT", path, save)).body.revision, 1);
  assert.equal(errorCode(await api(base, "PUT", path, save)), "WRITING_VERSION_CONFLICT");
  const writing = { card, extra: "禁止模糊描写" };
  assert.deepEqual((await api(base, "PUT", preset, { writing })).body.writing, writing);
  assert.equal((await api(base, "PUT", path, { action: "remove", revision: 1, id: card.id })).status, 200);
  assert.deepEqual((await api(base, "GET", preset)).body.writing, writing);
  assert.equal((await api(base, "PUT", preset, { writing: null })).body.writing, undefined);
  assert.equal(mock.requests.length, 0);
});

test("本地预览和成本校验，失败重试复用成功步骤，采纳前后都不向前端返回后台事件", async t => {
  let fail = true;
  const { model, submit, mock, base, service } = await prepare(t, req => {
    if (fail && req.system?.includes("只整理在后台保密")) { fail = false; return "{}"; }
    return undefined;
  });
  const preview = await submit("/inspect", options);
  assert.equal(preview.status, 200);
  assert.equal(JSON.parse(preview.raw).calls, 3);
  assert.doesNotMatch(preview.raw, /夜航暗号|阿黎的车票/);
  const input = { ...options, model, requestId: randomUUID(), calls: 3 };
  const wrong = await submit("/extract", { ...input, calls: 2 });
  assert.match(wrong.raw, /STORY_QUOTE_CHANGED/);
  assert.equal(mock.requests.length, 0);
  const failed = await submit("/extract", input);
  assert.match(failed.raw, /STORY_NOVEL_FORMAT/);
  assert.doesNotMatch(failed.raw, /夜航暗号|阿黎的车票/);
  const check = { ...options, model };
  const resumed = await submit("/inspect", check);
  assert.deepEqual(JSON.parse(resumed.raw).resume, { id: input.requestId, completed: 2, ready: false });
  assert.doesNotMatch(resumed.raw, /夜航暗号|阿黎的车票|目光移动|witnesses/);
  assert.equal(JSON.parse((await submit("/inspect", check, fixtureText + "异")).raw).resume, undefined);
  assert.equal(JSON.parse((await submit("/inspect", { ...check, focus: ["action"] })).raw).resume, undefined);
  assert.equal(JSON.parse((await submit("/inspect", { ...check, entry: { ...options.entry, through: 2 } })).raw).resume, undefined);
  assert.equal(JSON.parse((await submit("/inspect", { ...check, model: { ...model, modelName: "other" } })).raw).resume, undefined);
  const retry = await submit("/extract", input);
  assert.deepEqual(retry.events.filter(e => e.step).map(e => e.step!.reused), [true, true, false]);
  assert.doesNotMatch(retry.raw, /夜航暗号|第二天停运|witnesses|guard"/);
  assert.doesNotMatch(JSON.stringify(mock.requests), /不得读取本章节/);
  assert.doesNotMatch(JSON.stringify(mock.requests[1]), /夜航暗号/);
  const result = retry.result as Metered<Extraction>;
  assert.equal(result.costs.requests, 4);
  assert.equal(result.story!.ref.events, 1);
  assert.equal(result.cards.length, 1);
  assert.match(result.cards[0]!.sceneExample!, /铁皮饼干盒/);
  assert.doesNotMatch(JSON.stringify(mock.requests.slice(1)), /铁皮饼干盒/);
  const replay = await submit("/extract", input);
  assert.deepEqual(replay.result, result);
  assert.deepEqual(JSON.parse((await submit("/inspect", check)).raw).resume, { id: input.requestId, completed: 3, ready: true });
  assert.match((await submit("/extract", input, fixtureText + "异")).raw, /STORY_REQUEST_CONFLICT/);
  assert.equal(mock.requests.length, 4);
  const draft = { ...demoProject({ writer: model }), novel: result.story!.ref, plan: result.story!.plan };
  const route = "/v1/story-project";
  assert.equal(errorCode(await api(base, "PUT", route, { revision: 0, draft: { ...draft, novel: { ...draft.novel, events: 7 } } })), "STORY_IMPORT_MISSING");
  const saved = service.project(0, draft);
  assert.equal(JSON.parse((await submit("/inspect", check)).raw).resume, undefined);
  assert.match((await submit("/extract", input)).raw, /STORY_IMPORT_EXPIRED/);
  const book = service.publish(saved.revision);
  assert.ok(book.basedOnNovel);
  assert.doesNotMatch(JSON.stringify([service.detail(book.id), service.list()]), /夜航暗号|第二天停运|witnesses|guard"/);
  assert.equal(mock.requests.length, 4);
});

test("提前说出秘密的正文和场记都未流出，重新执笔不重做裁决，重发与撤回保留正确分支", async t => {
  let writes = 0;
  const { submit, service, model, mock } = await prepare(t, req => {
    if (projectAnswer(req) !== undefined) return undefined;
    ++writes;
    return writes === 1 ? '【旁白】夜航暗号。\n@@\n{"beat":"泄密"}' :
      writes === 2 ? '【旁白】钟声渐远。\n@@\n{"beat":"等了十分钟。","minutes":10}' :
        '【旁白】钟摆停了。\n@@\n{"beat":"夜航暗号","minutes":1}';
  });
  const result = (await submit("/extract", { ...options, model, requestId: randomUUID(), calls: 3 })).result as Extraction;
  const draft = { ...demoProject({ writer: model, writing: { card: result.cards[0]!, extra: "" } }),
    novel: result.story!.ref, plan: result.story!.plan };
  const book = service.publish(service.project(0, draft).revision);
  const first = { kind: "speak" as const, text: "我等十分钟。", advanceMinutes: 10, requestId: randomUUID(), revision: book.revision };
  const log: unknown[] = [];
  const send = (step: unknown) => { log.push(step); };
  await service.turn(book.id, first, send, AbortSignal.timeout(5000));
  const paid = service.detail(book.id).costs.requests;
  assert.equal(paid, 3);
  assert.equal(writes, 2);
  assert.match(JSON.stringify(log), /钟声渐远/);
  assert.match(JSON.stringify(log), /notice/);
  assert.doesNotMatch(JSON.stringify(log), /夜航暗号|泄密|第二天停运/);
  assert.match(JSON.stringify(mock.requests[3]), /夜航暗号/);
  assert.doesNotMatch(JSON.stringify(mock.requests.slice(4)), /夜航暗号|第二天停运/);
  assert.match(JSON.stringify(mock.requests[4]), /目光移动/);
  await service.turn(book.id, first, send, AbortSignal.timeout(5000));
  const detail = service.detail(book.id);
  assert.equal(detail.costs.requests, paid);
  assert.equal(detail.turns.length, 2);
  assert.match(detail.turns.at(-1)!.clock!, /5时10分/);
  const next = { ...first, text: "我去北岸。", requestId: randomUUID(), revision: detail.revision };
  await assert.rejects(service.turn(book.id, next, send, AbortSignal.timeout(5000)), { code: "STORY_EVENT_SPOILER" });
  assert.doesNotMatch(JSON.stringify(log), /钟摆停了|夜航暗号/);
  assert.deepEqual(service.detail(book.id).turns, detail.turns);
  await service.applyEdit(book.id, detail.revision, { kind: "undo" });
  assert.equal(service.detail(book.id).turns.length, 1);
});

test("小说撤回同时还原钟点和见闻，改道再走不带回旧摘要、场景和记忆", async t => {
  let branch = false;
  const { submit, service, model, mock } = await prepare(t, req => {
    if (req.system?.includes("只核对原作事件") && !branch) {
      return JSON.stringify({ decisions: [{ id: "b0_1", decision: "occur", via: 0 }] });
    }
    if (projectAnswer(req) !== undefined) return undefined;
    return branch ? '【旁白】水面漾起涟漪。\n@@\n{"beat":"仍在渡口。","minutes":1}' :
      '【旁白】空站台上没有车。\n@@\n{"beat":"走过废站","summary":"看到荒废的旧车站","visual":"铁锈斑驳","memory":"这条路不通了","minutes":10}';
  });
  const result = (await submit("/extract", { ...options, model, requestId: randomUUID(), calls: 3 })).result as Extraction;
  const draft = { ...demoProject({ writer: model }), novel: result.story!.ref, plan: result.story!.plan };
  const book = service.publish(service.project(0, draft).revision);
  const move = (text: string, advanceMinutes: number) => service.turn(book.id, { kind: "speak", text, advanceMinutes,
    requestId: randomUUID(), revision: service.detail(book.id).revision }, () => {}, AbortSignal.timeout(5000));
  await move("我花十分钟到北岸去找站台。", 10);
  const prior = service.detail(book.id);
  assert.equal(prior.elapsedMinutes, 10);
  assert.match(JSON.stringify(mock.requests.at(-1)), /空站台上没有车/);
  await service.applyEdit(book.id, prior.revision, { kind: "undo" });
  const restored = service.detail(book.id);
  assert.equal(restored.elapsedMinutes, 0);
  const size = mock.requests.length;
  branch = true;
  await move("我在渡口看水。", 1);
  const changed = service.detail(book.id);
  assert.equal(changed.elapsedMinutes, 1);
  assert.equal(changed.turns.length, 2);
  const writers = mock.requests.slice(size).filter(req => !req.system?.includes("只核对原作事件"));
  assert.equal(writers.length, 1);
  assert.doesNotMatch(JSON.stringify([writers, restored, changed]), /空站台上没有车|走过废站|荒废的旧车站|铁锈斑驳|这条路不通了|去找站台/);
});

test("按需校对只见执笔材料，发现错误时复用裁决，残稿与校对意见不对外发布", async t => {
  let writes = 0;
  const { submit, service, model, mock } = await prepare(t, req => {
    if (req.system?.includes("只校对待发稿")) return '{"issues":["时间应当是五时十分，不可写成六点。"]}';
    if (projectAnswer(req) !== undefined) return undefined;
    ++writes;
    return writes === 1 ? '【旁白】钟敲了六点。\n@@\n{"beat":"六点。","backstage":"作者私下记录"}'
      : '【旁白】表针指向五时十分。\n@@\n{"beat":"钟声渐远。","minutes":10}';
  });
  const result = (await submit("/extract", { ...options, model, requestId: randomUUID(), calls: 3 })).result as Extraction;
  const draft = { ...demoProject({ writer: model, checkNovelFacts: true }), novel: result.story!.ref, plan: result.story!.plan };
  const book = service.publish(service.project(0, draft).revision);
  const log: unknown[] = [];
  await service.turn(book.id, { kind: "speak", text: "等十分钟。", requestId: randomUUID(), revision: book.revision },
    item => log.push(item), AbortSignal.timeout(5000));
  const detail = service.detail(book.id);
  assert.equal(detail.costs.requests, 4);
  assert.equal(detail.costs.images, 0);
  assert.equal(writes, 2);
  assert.match(JSON.stringify(mock.requests[5]), /钟敲了六点/);
  assert.doesNotMatch(JSON.stringify(mock.requests[5]), /夜航暗号|作者私下记录|第二天停运/);
  assert.match(JSON.stringify(mock.requests[6]), /不可写成六点/);
  assert.doesNotMatch(JSON.stringify([log, detail]), /六点|作者私下记录/);
  assert.match(JSON.stringify(log), /表针指向五时十分/);
});

test("试写只给场景对话使用完整示例，纯台词和故事扩写不带入，示例不增加调用", async t => {
  const { submit, model, mock } = await prepare(t);
  const card = builtinWritingStyles.find(style => style.id === "daily")!;
  for (const mode of ["scene", "short", "story"]) {
    const response = await submit("/trial", { requestId: randomUUID(), model, mode, text: "来吃晚饭吗？",
      choices: [{ card, extra: "" }] });
    assert.equal((response.result as Metered<TrialResult>).costs.requests, 1);
    const data = JSON.parse(mock.requests.at(-1)!.messages[0]!.content);
    assert.equal(data.写作要求.includes(card.sceneExample), mode === "scene");
    assert.equal(data.写作要求.includes(card.storyExample), mode === "story");
  }
});

test("长篇对照共用计划和人物限制，保留下一幕，拒绝重复试写且不写入作品", async t => {
  const { submit, service, model, mock } = await prepare(t, req => req.system?.includes("分配连续的叙事任务") ?
    JSON.stringify({ parts: ["从门外走到窗台", "窗台发现信封", "收在船笛响起"] }) : undefined);
  const input = { model, requestId: randomUUID(), mode: "story", length: 6000,
    text: "旧屋里有一封信。", next: "小赵从窗户跳进来。", character: "小文是学生。",
    choices: [null, { card: builtinWritingStyles[0], extra: "不替玩家说话" }] };
  const before = service.list().project;
  const response = await submit("/trial", input);
  const result = response.result as Metered<TrialResult>;
  assert.equal(result.costs.requests, 7);
  assert.equal(result.texts.length, 2);
  assert.equal(mock.requests.length, 7);
  const rows = mock.requests.slice(1).map(r => JSON.parse(r.messages[0]!.content));
  assert.ok(rows.every(r => r.写作要求.includes("不替玩家说话") && r.人物与已知事实 === input.character));
  assert.deepEqual(rows.slice(0, 3).map(r => r.本段任务), rows.slice(3).map(r => r.本段任务));
  assert.equal(rows[2].下一段勿写, input.next);
  assert.equal(rows[5].下一段勿写, input.next);
  assert.equal(rows[3].已写末尾, undefined);
  assert.equal((await submit("/trial", input)).status, 409);
  assert.deepEqual(service.list().project, before);
});
