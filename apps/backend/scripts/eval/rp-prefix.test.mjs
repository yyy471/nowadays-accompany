import assert from "node:assert/strict";
import test from "node:test";
import { RoomSharedPrefixExperiment } from "../../src/application/conversation/room-shared-prefix-experiment.ts";
import { comparePrefixes, prefixFixture, refreshProjection } from "./rp-prefix.mjs";

test("实验默认完全旁路，显式对照用原演员投影，换人不共享卡片与私人历史", () => {
  assert.equal(comparePrefixes(null).reason, "disabled");
  for (const p of ["openai-chat", "openai-responses"]) {
    const trial = prefixFixture(p);
    trial.actors[0].independent.sessionId = "a/port";
    trial.actors[1].independent.sessionId = "b/port";
    trial.actors[0].input.history[0].preSeat = { subtext: "仅限本人" };
    const before = structuredClone(trial);
    const result = new RoomSharedPrefixExperiment(true).evaluate(trial);
    assert.equal(result.mode, "shared");
    const { actor, shared } = result.report;
    assert.equal(shared.switches, 3);
    assert.ok(shared.cacheablePrefixChars > actor.cacheablePrefixChars);
    assert.ok(shared.switchPrefixReuseRate > actor.switchPrefixReuseRate);
    assert.equal(shared.providerCacheReadTokens, null);
    assert.doesNotMatch(JSON.stringify(result.report), /日记|阿澄|晓枫/);
    const a = result.requestFor("a"), b = result.requestFor("b");
    assert.equal(a.sessionId, "a/port");
    assert.equal(b.sessionId, "b/port");
    assert.deepEqual(a.messages[0], b.messages[0]);
    assert.match(a.messages[0].content, /玩家.*阿澄.*晓枫/);
    assert.doesNotMatch(a.messages[0].content, /作者卡|密封日记|仅限本人/);
    assert.match(a.turnContext, /当前演员：阿澄.*\n阿澄的作者卡.*\n密封日记-a\n接续第三棒/);
    assert.doesNotMatch(JSON.stringify(a), /密封日记-b|晓枫的作者卡/);
    assert.doesNotMatch(JSON.stringify(b), /密封日记-a|阿澄的作者卡/);
    assert.equal(result.requestFor("c"), undefined);
    assert.deepEqual(trial, before);
  }
});

test("供应商、协议、范围、见证、改写、私有背景、身份和工具逐项否决，失败在本次实验内不可逆", () => {
  for (const change of [
    a => { a.route.provider = "xai"; }, a => { a.route.protocol = "google-gemini"; },
    a => { a.route.shareable = false; }, a => { a.route.cacheScope = "other"; }, a => { a.independent.modelName = "other"; },
    a => { a.input.history[0].witnesses = ["b"]; }, a => { a.input.history[0].witnesses.push("c"); },
    a => { a.input.history[0].revision++; }, a => { a.input.history[0].content = "不同原话"; },
    a => { a.input.turn.witnesses = ["a"]; }, a => { a.input.history[0].rewrittenFor = "a"; },
    a => { a.input.history[1].content = "[第2棒] [阿澄 对 玩家] 等退潮。"; },
    a => { a.identity.ownerId = "b"; }, a => { a.identity.privateHistory[0].ownerId = "b"; },
    a => { a.independent.turnContext += "密封日记-b"; }, a => { a.independent.system += "密封日记-b"; },
    a => { a.independent.tools[0].name = "read"; }, a => { a.input.pendingTask = {}; },
  ]) {
    const trial = prefixFixture();
    change(trial.actors[0]);
    refreshProjection(trial.actors[0]);
    const experiment = new RoomSharedPrefixExperiment(true);
    assert.equal(experiment.evaluate(trial).mode, "actor", String(change));
    assert.equal(experiment.evaluate(prefixFixture()).mode, "actor");
  }
  const unsafe = prefixFixture();
  for (const a of unsafe.actors) a.route.provider = "deepseek";
  assert.equal(comparePrefixes(unsafe, true).reason, "protocol_order");
  const continuation = prefixFixture();
  continuation.actors[0].independent.messages.push({ role: "tool", toolCallId: "x", content: "结果" });
  assert.equal(comparePrefixes(continuation, true).reason, "protocol_order");
});

test("私密内容混入双方相同的公共历史也中止，实测无收益或身份污染撤销在手候选", () => {
  const leak = prefixFixture();
  for (const a of leak.actors) { a.input.history[1].content = "密封日记-b"; refreshProjection(a); }
  assert.equal(comparePrefixes(leak, true).reason, "private_leak");
  const shared = { providerCacheReadTokens: 180, cacheCreationCost: 2, totalCost: 4, firstSentenceMs: 110,
    identityScore: 4, authorStyleScore: 4, speakerErrors: 0 };
  for (const [change, reason] of [
    [{ isolationViolations: 1 }, "private_leak"], [{ identityContamination: true }, "identity"],
    [{ speakerErrors: 1 }, "identity"], [{ identityScore: 3 }, "identity"], [{ authorStyleScore: 3 }, "identity"],
    [{ totalCost: 5 }, "no_gain"], [{ totalCost: 6 }, "no_gain"], [{ totalCost: NaN }, "invalid_measurement"],
  ]) {
    const test = new RoomSharedPrefixExperiment(true), trial = prefixFixture();
    trial.measured = { actor: { ...shared, totalCost: 5 }, shared };
    const first = test.evaluate(trial);
    assert.equal(first.report.shared.providerCacheReadTokens, 180);
    assert.ok(first.requestFor("a"));
    trial.measured.shared = { ...shared, ...change };
    assert.equal(test.evaluate(trial).reason, reason);
    assert.equal(first.requestFor("a"), undefined);
  }
  const flat = prefixFixture();
  for (const a of flat.actors) a.independent.system = "相同稳定说明".repeat(300) + a.independent.system;
  assert.equal(comparePrefixes(flat, true).reason, "no_gain");
});

test("只有部分对照计量也须核实收益，不转发非法计量或以结构增益掩盖实测退化", () => {
  const compare = (actor, shared) => comparePrefixes({ ...prefixFixture(), measured: { actor, shared } }, true);
  assert.equal(compare({ firstSentenceMs: 70 }, { firstSentenceMs: 80 }).reason, "no_gain");
  assert.equal(compare({ firstSentenceMs: 70 }, { firstSentenceMs: 60 }).mode, "shared");
  assert.equal(compare({ providerCacheReadTokens: 12 }, { providerCacheReadTokens: 12 }).reason, "no_gain");
  assert.equal(compare({ totalCost: 10 }, {}).reason, "invalid_measurement");
  assert.equal(compare({ isolationViolations: 1 }, {}).reason, "private_leak");
  const bad = compare({}, { providerCacheReadTokens: "密封日记-b" });
  assert.equal(bad.reason, "invalid_measurement");
  assert.doesNotMatch(JSON.stringify(bad), /密封日记/);
});
