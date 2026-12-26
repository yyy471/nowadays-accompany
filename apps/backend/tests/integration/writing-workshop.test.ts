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

test("阶段三 #12：原作时间线将事件裁决与事实校对路由至独立分析模型并输出阶段进度，异常时安全回退执笔", async t => {
  let failDirector = false;
  const { submit, service, model, mock } = await prepare(t, req => {
    if (req.modelName === "offline-director" && failDirector) {
      throw new DOMException("timeout", "TimeoutError");
    }
    if (req.system?.includes("只核对原作事件")) {
      const ids = (JSON.parse(req.messages[0]!.content).本批必须逐项回答的id ?? []) as string[];
      return JSON.stringify({ decisions: ids.map(id => ({ id, decision: "wait", via: null })) });
    }
    if (req.system?.includes("只负责本次小说控拍")) return "保持现场紧张与克制。";
    if (req.system?.includes("只校对待发稿")) return '{"issues":[]}';
    if (projectAnswer(req) !== undefined) return undefined;
    return '【旁白】码头灯影微微晃动。\n@@\n{"beat":"观察码头。","minutes":5}';
  });
  const result = (await submit("/extract", { ...options, model, requestId: randomUUID(), calls: 3 })).result as Extraction;
  const directorModel = { resourceId: model.resourceId, modelName: "offline-director" };
  const draft = {
    ...demoProject({ writer: model, director: directorModel, checkNovelFacts: true, fallback: true }),
    novel: result.story!.ref,
    plan: result.story!.plan,
  };
  const book = service.publish(service.project(0, draft).revision);

  const events1: Array<{ type: string; message?: string }> = [];
  const beforeCount = mock.requests.length;
  await service.turn(book.id, { kind: "speak", text: "我等十分钟，站在渡口边看水。", advanceMinutes: 10, requestId: randomUUID(), revision: book.revision },
    e => events1.push(e as { type: string; message?: string }), AbortSignal.timeout(5000));
  const turnReqs = mock.requests.slice(beforeCount);
  const eventReq = turnReqs.find(r => r.system?.includes("只核对原作事件"));
  const writeReq = turnReqs.find(r => r.system?.includes("这是可改写的原作分支"));
  const checkReq = turnReqs.find(r => r.system?.includes("只校对待发稿"));
  assert.equal(eventReq?.modelName, "offline-director");
  assert.equal(checkReq?.modelName, "offline-director");
  assert.equal(writeReq?.modelName, model.modelName);
  const notices1 = events1.filter(e => e.type === "notice").map(e => e.message ?? "");
  assert.ok(notices1.some(m => m.includes("核对原作时间线")));
  assert.ok(notices1.some(m => m.includes("正在执笔本轮剧情")));
  assert.ok(notices1.some(m => m.includes("核对本轮事实")));

  // 独立分析模型超时且允许回退时，自动切回执笔模型完成核对而不阻断原作回合
  failDirector = true;
  const events2: Array<{ type: string; message?: string }> = [];
  const beforeFallback = mock.requests.length;
  await service.turn(book.id, { kind: "speak", text: "我再等十分钟。", advanceMinutes: 10, requestId: randomUUID(), revision: service.detail(book.id).revision },
    e => events2.push(e as { type: string; message?: string }), AbortSignal.timeout(5000));
  const fallbackReqs = mock.requests.slice(beforeFallback);
  assert.ok(fallbackReqs.some(r => r.system?.includes("只核对原作事件") && r.modelName === model.modelName));
  assert.ok(fallbackReqs.some(r => r.system?.includes("只校对待发稿") && r.modelName === model.modelName));
  assert.ok(events2.some(e => e.type === "notice" && e.message?.includes("切换为执笔模型")));
});

test("Codex B8-1 & M12-2：跨卷旧事事实校对不外发给独立导演，且导演返回损坏事件/校对 JSON 时可回退执笔", async t => {
  let badDirectorJson = false;
  const { submit, service, model, mock } = await prepare(t, req => {
    if (req.modelName === "offline-director" && badDirectorJson) {
      if (req.system?.includes("只核对原作事件")) return "{not valid json";
      if (req.system?.includes("只校对待发稿")) return "{}";
    }
    if (req.system?.includes("只核对原作事件")) {
      const ids = (JSON.parse(req.messages[0]!.content).本批必须逐项回答的id ?? []) as string[];
      return JSON.stringify({ decisions: ids.map(id => ({ id, decision: "wait", via: null })) });
    }
    if (req.system?.includes("只负责本次小说控拍")) return "保持现场节奏。";
    if (req.system?.includes("只校对待发稿")) return '{"issues":[]}';
    if (projectAnswer(req) !== undefined) return undefined;
    return '【阿九】“钥匙在我兜里。”\n@@\n{"beat":"阿九保管红铜钥匙。","minutes":1}';
  });
  const result = (await submit("/extract", { ...options, model, requestId: randomUUID(), calls: 3 })).result as Extraction;
  const directorModel = { resourceId: model.resourceId, modelName: "offline-director" };
  const draft = {
    ...demoProject({ writer: model, director: directorModel, checkNovelFacts: true, fallback: true }),
    novel: result.story!.ref,
    plan: result.story!.plan,
  };
  const book = service.publish(service.project(0, draft).revision);

  // 第 1 卷留下跨卷可追溯输入
  await service.turn(book.id, {
    kind: "speak", text: "我把红铜钥匙交给阿九保管，只准周五动用。", advanceMinutes: 5,
    requestId: randomUUID(), revision: book.revision,
  }, () => {}, AbortSignal.timeout(5000));
  service.applyEdit(book.id, service.detail(book.id).revision, {
    kind: "volume", title: "第二卷", chronicle: "第一卷在渡口。", outline: "继续。",
  });

  // B8-1：第 2 卷追问第 1 卷红铜钥匙时，事实校对绑定执笔模型，独立导演绝不收到“只准周五动用”或“钥匙在我兜里”
  const beforeCross = mock.requests.length;
  await service.turn(book.id, {
    kind: "speak", text: "还记得第一卷我把红铜钥匙交给阿九时他怎么说的吗？", advanceMinutes: 5,
    requestId: randomUUID(), revision: service.detail(book.id).revision,
  }, () => {}, AbortSignal.timeout(5000));
  const crossReqs = mock.requests.slice(beforeCross);
  const directorCrossReqs = crossReqs.filter(r => r.modelName === "offline-director");
  assert.doesNotMatch(JSON.stringify(directorCrossReqs), /只准周五动用|钥匙在我兜里/, "执笔专属跨卷原话与原答复绝不得外发给独立导演");
  const checkCrossReq = crossReqs.find(r => r.system?.includes("只校对待发稿"));
  assert.equal(checkCrossReq?.modelName, model.modelName);

  // M12-2：导演返回损坏事件 JSON 与非法校对 JSON 时，开启 fallback 应成功切回执笔模型完成本轮
  badDirectorJson = true;
  const beforeBad = mock.requests.length;
  await service.turn(book.id, {
    kind: "speak", text: "我等五分钟看水面。", advanceMinutes: 5,
    requestId: randomUUID(), revision: service.detail(book.id).revision,
  }, () => {}, AbortSignal.timeout(5000));
  const badReqs = mock.requests.slice(beforeBad);
  assert.ok(badReqs.some(r => r.system?.includes("只核对原作事件") && r.modelName === model.modelName));
  assert.ok(badReqs.some(r => r.system?.includes("只校对待发稿") && r.modelName === model.modelName));
});

test("Codex R2/R3 回归：B8-1 嵌套先前所得转述不向独立导演泄露，M12-2 直接命中秘密事件缺失/越界下标与独立 fact-check 失败均回退执笔", async t => {
  let mode: "normal" | "empty-direct-event" | "invalid-via-event" | "bad-fact-only" = "normal";
  let learnedCopper = false;
  let writeTurns = 0;
  const { submit, service, model, mock } = await prepare(t, req => {
    if (req.system?.includes("只整理在后台保密")) {
      return JSON.stringify({
        events: [
          {
            id: "e_copper", chapter: 2, kind: "secret", minute: 5, condition: "在滨海站查问铜牌", place: "滨海站",
            outcome: "铜牌线索暴露", guard: ["铜牌"], cues: ["铜牌"],
            clues: [{ kind: "trace", source: "滨海站", text: "铜牌收据线索", cues: ["铜牌"] }],
          },
          {
            id: "e_harbor", chapter: 2, kind: "event", minute: 120, condition: "在北岸等潮水", place: "北岸",
            outcome: "第二天停运", guard: ["停航密令"],
            clues: [{ kind: "trace", source: "北岸", text: "空站台上没有车。" }],
          },
          {
            id: "e_badge", chapter: 2, kind: "secret", minute: 999, condition: "寻找银质徽章", place: "滨海站",
            outcome: "银质徽章现身", guard: ["暗格密码"], cues: ["银质徽章"],
            clues: [{ kind: "trace", source: "滨海站", text: "银质徽章藏在石缝里。", cues: ["银质徽章"] }],
          },
        ],
      });
    }
    if (req.modelName === "offline-director" && mode === "empty-direct-event" && req.system?.includes("只核对原作事件")) {
      return JSON.stringify({ decisions: [] });
    }
    if (req.modelName === "offline-director" && mode === "invalid-via-event" && req.system?.includes("只核对原作事件")) {
      const payload = JSON.parse(req.messages[0]!.content) as { 本批必须逐项回答的id?: string[] };
      const ids = payload.本批必须逐项回答的id ?? [];
      return JSON.stringify({ decisions: ids.map(id => ({ id, decision: "learn", via: 99 })) });
    }
    if (req.modelName === "offline-director" && mode === "bad-fact-only" && req.system?.includes("只校对待发稿")) {
      return "{}";
    }
    if (req.system?.includes("只核对原作事件")) {
      const payload = JSON.parse(req.messages[0]!.content) as {
        本批必须逐项回答的id?: string[];
        候选?: Array<{ id: string; outcome?: string }>;
      };
      const ids = payload.本批必须逐项回答的id ?? [];
      return JSON.stringify({
        decisions: ids.map(id => {
          const ev = payload.候选?.find(e => e.id === id);
          if (!learnedCopper && ev?.outcome === "铜牌线索暴露") {
            learnedCopper = true;
            return { id, decision: "learn", via: 0, present: [] };
          }
          return { id, decision: "wait", via: null };
        }),
      });
    }
    if (req.system?.includes("只负责本次小说控拍")) return "保持现场紧张。";
    if (req.system?.includes("只校对待发稿")) return '{"issues":[]}';
    if (projectAnswer(req) !== undefined) return undefined;
    writeTurns += 1;
    if (writeTurns === 1) {
      return '【旁白】我低头看清了铜牌收据线索，秦青站在一旁。\n@@\n{"beat":"查看铜牌收据。","present":["秦青"],"minutes":5}';
    }
    return '【旁白】秦青点点头，目光落在窗外。\n@@\n{"beat":"继续观察。","present":["秦青"],"minutes":5}';
  });
  const result = (await submit("/extract", { ...options, model, requestId: randomUUID(), calls: 3 })).result as Extraction;
  const directorModel = { resourceId: model.resourceId, modelName: "offline-director" };
  const draft = {
    ...demoProject({ writer: model, director: directorModel, checkNovelFacts: true, fallback: true }),
    novel: result.story!.ref,
    plan: result.story!.plan,
  };
  const book = service.publish(service.project(0, draft).revision);

  // 第 1 卷先获得 e_copper 线索，再向秦青转述含“红箱子”的秘密
  await service.turn(book.id, {
    kind: "speak", text: "我在滨海站查看铜牌收据。", advanceMinutes: 5,
    requestId: randomUUID(), revision: book.revision,
  }, () => {}, AbortSignal.timeout(5000));
  assert.equal(learnedCopper, true, "第 1 卷应先获得铜牌线索以产生后续转述记录");
  await service.turn(book.id, {
    kind: "speak", text: "我对秦青说：“铜牌的收据我锁在红箱子里了。”", advanceMinutes: 5,
    requestId: randomUUID(), revision: service.detail(book.id).revision,
  }, () => {}, AbortSignal.timeout(5000));

  // 翻入第 2 卷后普通输入（同时推进 120 分钟触发 e_harbor 事件裁决与事实校对）
  service.applyEdit(book.id, service.detail(book.id).revision, {
    kind: "volume", title: "第二卷", chronicle: "第一卷在滨海站。", outline: "继续。",
  });
  const beforeVol2 = mock.requests.length;
  await service.turn(book.id, {
    kind: "speak", text: "我看着窗外。", advanceMinutes: 120,
    requestId: randomUUID(), revision: service.detail(book.id).revision,
  }, () => {}, AbortSignal.timeout(5000));
  const vol2Reqs = mock.requests.slice(beforeVol2);
  const directorVol2Reqs = vol2Reqs.filter(r => r.modelName === "offline-director");
  assert.doesNotMatch(JSON.stringify(directorVol2Reqs), /红箱子/, "B8-1：第 1 卷嵌套转述原话绝不得通过 event 或 fact-check 外发给独立导演");
  assert.ok(vol2Reqs.some(r => r.system?.includes("只校对待发稿") && r.modelName === model.modelName), "含先前转述原话时事实校对须走执笔模型");

  // M12-2a：直接命中秘密事件 e_badge（minute=999 未到期），导演返回空 decisions 时必须重试并回退执笔
  mode = "empty-direct-event";
  const beforeDirect = mock.requests.length;
  await service.turn(book.id, {
    kind: "speak", text: "我在滨海站寻找银质徽章。", advanceMinutes: 1,
    requestId: randomUUID(), revision: service.detail(book.id).revision,
  }, () => {}, AbortSignal.timeout(5000));
  const directReqs = mock.requests.slice(beforeDirect);
  assert.ok(directReqs.some(r => r.system?.includes("只核对原作事件") && r.modelName === "offline-director"));
  assert.ok(directReqs.some(r => r.system?.includes("只核对原作事件") && r.modelName === model.modelName), "直接命中秘密事件被导演遗漏时必须回退执笔");

  // M12-2c：合法事件 ID 搭配越界证据下标 via=99 时也必须补问并回退执笔（Codex R3）
  mode = "invalid-via-event";
  const beforeInvalidVia = mock.requests.length;
  await service.turn(book.id, {
    kind: "speak", text: "我在滨海站继续翻找银质徽章。", advanceMinutes: 1,
    requestId: randomUUID(), revision: service.detail(book.id).revision,
  }, () => {}, AbortSignal.timeout(5000));
  const invalidViaReqs = mock.requests.slice(beforeInvalidVia);
  assert.ok(invalidViaReqs.some(r => r.system?.includes("只核对原作事件") && r.modelName === "offline-director"));
  assert.ok(invalidViaReqs.some(r => r.system?.includes("只核对原作事件") && r.modelName === model.modelName), "越界证据下标 via=99 不得静默放行，须回退执笔");

  // M12-2b：独立验证 event 在导演成功时，仅 fact-check 返回非法结构仍单独回退执笔（使用不带历史转述的新书）
  mode = "bad-fact-only";
  const result2 = (await submit("/extract", { ...options, model, requestId: randomUUID(), calls: 3 })).result as Extraction;
  const book2 = service.publish(service.project(service.list().project.revision, {
    ...demoProject({ writer: model, director: directorModel, checkNovelFacts: true, fallback: true }),
    novel: result2.story!.ref,
    plan: result2.story!.plan,
  }).revision);
  const beforeFactOnly = mock.requests.length;
  await service.turn(book2.id, {
    kind: "speak", text: "我在滨海站再看看银质徽章。", advanceMinutes: 1,
    requestId: randomUUID(), revision: book2.revision,
  }, () => {}, AbortSignal.timeout(5000));
  const factOnlyReqs = mock.requests.slice(beforeFactOnly);
  const eventModels = factOnlyReqs.filter(r => r.system?.includes("只核对原作事件")).map(r => r.modelName);
  assert.ok(eventModels.length > 0 && eventModels.every(m => m === "offline-director"), "event 应在独立导演上正常完成");
  assert.ok(factOnlyReqs.some(r => r.system?.includes("只校对待发稿") && r.modelName === "offline-director"));
  assert.ok(factOnlyReqs.some(r => r.system?.includes("只校对待发稿") && r.modelName === model.modelName), "独立 fact-check 非法 JSON 必须单独回退执笔");
});
