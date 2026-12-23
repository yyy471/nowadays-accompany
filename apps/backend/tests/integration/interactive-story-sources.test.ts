import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { createFixtureWithModel } from "../fixtures/story-models.js";
import { demoProject } from "../fixtures/story-fixture.js";
import type { ModelEvent } from "../../src/domain/model.js";
import { articleExcerpt, findCitation, originalWork } from "../../src/domain/story-research.js";
import { revisedArticle } from "../../src/domain/story.js";
import { parseBlueprint, readEntries } from "../../src/domain/story-blueprint.js";
import { parsePatch } from "../../src/domain/story-writing.js";
import { parseWebText, PublicStoryPages, resolveLink } from "../../src/mcp/story-pages.js";
import { webSearchTool } from "../../src/mcp/story-search.js";
import { WebPolicy } from "../../src/mcp/browser/network.js";
import { OutboundNetwork } from "../../src/model/outbound-network.js";
import { consult, type StorySources } from "../../src/application/story/research.js";

test("已有原作先查正文，创作材料、玩家改写和服务分离，复用来源并随本部留存", async t => {
  const searched: string[] = [];
  const record = { id: randomUUID(), url: "https://official.invalid", title: "远方人物介绍", work: "远方",
    content: "主城的正式名称是星湖。资料片另有分支。", images: [], retrieved: "2026-12-22" };
  let received = "";
  const storySources: StorySources = {
    catalog: () => [{ name: "公共检索", resourceId: "public" }],
    document: async () => record, picture: async () => { throw Error("UNEXPECTED_IMAGE"); },
    async search(name, id) { searched.push(name + "/" + id); return [record]; },
  };
  const f = createFixtureWithModel({ async *stream(req): AsyncIterable<ModelEvent> {
    received = req.system;
    yield { type: "text_delta", text: "资料片与本篇存在差异，想从哪个时期写起？\n@@\n沿用" };
    yield { type: "completed", stopReason: "stop" };
  } }, { storySources });
  t.after(() => f.close());
  const svc = f.app.services.stories;
  const draft = demoProject({ writer: { resourceId: svc.list().models[0]!.resourceId, modelName: "执笔" } });
  draft.message = "给我写一部《远方》的同人，主角是我的原创人物秦青，想改写时间线。";
  draft.research = { online: true, search: "public", sources: [] };
  const signal = new AbortController().signal;
  const reply = await svc.narrator.discuss(draft, signal);
  assert.deepEqual(searched, ["远方/public"]);
  assert.match(received, /主城的正式名称是星湖/u);
  assert.deepEqual(reply.research?.sources, [record]);
  draft.research = reply.research!;
  await svc.narrator.discuss(draft, signal);
  assert.equal(searched.length, 1);
  svc.project(0, draft);
  const book = svc.publish(1);
  assert.deepEqual(book.sources, [record]);
  assert.doesNotMatch(JSON.stringify(book.page), /official|公共检索|秦青，想改写/u);
  assert.equal(svc.list().project.draft, null);
  assert.equal(originalWork({ ...draft, message: "只借鉴《远方》的画风，在原创世界里旅行" }), "");
  assert.equal(originalWork({ ...draft, message: "我想写一部远方游戏二创" }), "远方");
  assert.equal(originalWork({ ...draft, message: "写一个《诡秘之主》同人" }), "诡秘之主");
  assert.equal(originalWork({ ...draft, message: "做海贼王二创" }), "海贼王");
  for (const prompt of ["有什么推荐的世界观", "给我几个不同的世界观灵感", "想玩一个奇幻世界观的故事", "有什么推荐的同人"]) {
    const clean = { ...draft, message: prompt, research: { online: true, sources: [] } };
    assert.equal(originalWork(clean), "", prompt);
    const untouched = await consult({ ...storySources, async search() { throw Error("UNEXPECTED_SEARCH"); } }, clean, signal);
    assert.deepEqual(untouched?.sources, []);
    assert.equal(untouched?.status, undefined);
  }
  assert.equal(originalWork({ ...draft, research: { online: false, sources: [] } }), "");
  const silentFailed = await consult({ ...storySources, search: async () => [] }, { ...draft, research: { online: true, sources: [] } }, signal);
  assert.equal(silentFailed?.status, undefined);
  assert.deepEqual(silentFailed?.sources, []);
  const explicitFailed = await consult({ ...storySources, search: async () => [] }, { ...draft, research: { online: true, work: "远方", sources: [] } }, signal);
  assert.match(explicitFailed!.status!, /未核实/u);
  assert.deepEqual(explicitFailed?.sources, []);
});

test("公网阅读只接收正文和待选图片链接，阻止跳转到未授权环境，MCP 仅放行检索", async t => {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/redirect") { res.writeHead(302, { location: "http://127.0.0.1:1/hidden" }); res.end(); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end('<title>远方 &amp; 风</title><nav>无关导航</nav><p>' + "星湖的风向和轮船有关。".repeat(20) +
      '</p><script>不执行脚本</script><img alt="渡口" src="/photo.jpg"><img src="file:///temp.png">');
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const network = new OutboundNetwork({ env: {} });
  network.setSettings({ mode: "off", noProxy: null, proxyUrl: null });
  t.after(async () => { server.close(); await network.close(); });
  // 同一来源脱离夹具授权时，即使全局策略允许直连，统一出口也不能绕开公网判定。
  await assert.rejects(new PublicStoryPages(network).document(base, "远方", new AbortController().signal),
    { code: "STORY_SOURCE_UNAVAILABLE" });
  assert.deepEqual(hits, []);
  const routes: string[] = [];
  const client = new PublicStoryPages({ routeFor: async url => {
    routes.push(url);
    return network.routeFor(url);
  } }, new WebPolicy(base));
  const signal = new AbortController().signal;
  const page = await client.document(base, "远方", signal);
  assert.equal(page.title, "远方 & 风");
  assert.doesNotMatch(page.content, /导航|脚本/u);
  assert.deepEqual(page.images, [{ url: base + "/photo.jpg", label: "渡口" }]);
  assert.deepEqual(hits, ["/"]);
  assert.deepEqual(routes, [base + "/"]);
  await assert.rejects(client.document(base + "/redirect", "远方", signal), { code: "STORY_SOURCE_UNAVAILABLE" });
  assert.equal(resolveLink("file:///secret"), undefined);
  assert.equal(resolveLink("https://private:credential@target.invalid"), undefined);
  const tool = { description: "检索", inputSchema: { properties: { query: { type: "string" } } }, name: "web_search" };
  assert.equal(webSearchTool([{ ...tool, name: "search_files" }, { ...tool, readOnlyHint: false }]), undefined);
  assert.equal(webSearchTool([tool])?.key, "query");
});

test("世界书出处只能来自本作真实短句，删除资料、越界和改写不沿用旧出处", () => {
  const quote = "山口的班车每天六时出发。";
  const record = { id: randomUUID(), title: "山口站告示", work: "远方", content: "通告。" + quote, images: [], retrieved: "2026-12-22" };
  const topics = [1, 2, 3].map(i => ({ title: "车站" + i, category: "地区" + i, rule: "搭车" }));
  const seed = parseBlueprint(JSON.stringify({ ...demoProject().plan, outline: "旅行", topics, scope: "small", cast: [] }));
  const entry = { title: "车站1", text: quote + "本篇补充：寒暑假需提前排队，站长会提前来清点乘客人数。" };
  const raw = JSON.stringify({ lore: [{ ...entry, sourceQuote: quote },
    { ...entry, title: "车站2", sourceQuote: "城里班车每天两趟。", citation: { sourceId: record.id, offset: 3, length: quote.length } }] });
  const [a, b] = readEntries(raw, "world", seed, [record]);
  assert.ok(a && "title" in a && b && "title" in b);
  assert.equal(articleExcerpt(a, [record])?.quote, quote);
  assert.equal(b.citation, undefined);
  assert.equal(articleExcerpt(a, []), undefined);
  assert.equal(articleExcerpt(a, [{ ...record, content: "变更" }]), undefined);
  assert.equal(findCitation("车站", [record]), undefined);
  assert.equal(revisedArticle(a, { ...a, text: "明日停运。" }).citation, null);
  assert.deepEqual(revisedArticle(a, { ...a, locked: true }).citation, a.citation);
  assert.equal(parsePatch(JSON.stringify({ beat: "离开", lore: [a] })).lore[0]?.citation, undefined);
});

test("公开目录可辨认官站候选，带凭据、跟踪参数或非网页地址不进入候选", async () => {
  const data = await parseWebText('<meta name="description" content="公开简介"><title>夜航</title>' +
    '<li>官方网站：<span><a href="https://example.org/region">地区一</a></span></li>' +
    '<a href="https://example.org/site">夜航官方网站</a><a href="https://example.org/site?x=a">官網</a>' +
    '<a href="file:///night">官网</a><a href="https://user:pass@host.invalid/">官网</a>', "https://example.org/");
  assert.deepEqual(data.sites, ["https://example.org/region", "https://example.org/site"]);
  assert.match(data.content, /公开简介/u);
});
