import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HttpModelAdapter } from "../../src/model/protocols.ts";
import { scriptedProof } from "../../tests/fixtures/stage-proof.ts";

// 加载真实脚本和临时应用。先替换协议入口，所有路径都只能收到离线帧。
function fixture(t, { caseId = "boothPhone", response } = {}) {
  const before = { argv: process.argv, env: process.env, exitCode: process.exitCode };
  const reports = fs.mkdtempSync(path.join(os.tmpdir(), "rp-vertex-fixture-"));
  const primary = randomUUID(), auxiliary = randomUUID();
  const calls = [];
  t.mock.method(HttpModelAdapter.prototype, "stream", async function* (request) {
    const extracting = request.messages[0]?.content.includes('"sources":{');
    calls.push({ extracting, request, target: this.config.baseUrl, key: this.credential });
    yield { type: "usage", inputTokens: extracting ? 11 : 31, ...(extracting && { reasoningTokens: 0 }) };
    const text = response ? response(extracting, calls.filter(c => c.extracting === extracting).length, request) : extracting
      ? '{"changes":[{"field":"location","source":"R1","quote":"她走进车站","value":"车站"}]}'
      : request.system.includes("Verifier") ? '{"approved":false}'
      : '*她走进车站。*“到了。”[[nd:scene]]{"timeAndScene":{"location":"门厅"}}[[/nd:scene]]';
    yield { type: "text_delta", text };
    yield { type: "usage", outputTokens: extracting ? 12 : 32 };
    yield { type: "completed", stopReason: "stop" };
  });
  t.after(() => {
    Object.assign(process, before);
    fs.rmSync(reports, { recursive: true, force: true });
  });
  const invoke = async (flags, extra = {}) => {
    const batch = randomUUID();
    process.argv = [process.execPath, "rp-vertex.mjs", batch, caseId, ...flags];
    process.env = { ...before.env, RP_VERTEX_KEY: primary, RP_DEEPSEEK_KEY: auxiliary,
      RP_SRC: fileURLToPath(new URL("../../src", import.meta.url)),
      RP_REPORT_ROOT: reports, RP_PREFIX_BATCH: "", ...extra };
    calls.length = 0;
    await import("./rp-vertex.mjs?batch=" + batch);
    const text = fs.readFileSync(path.join(reports, batch, caseId + ".json"), "utf8");
    assert.equal(text.includes(primary) || text.includes(auxiliary), false);
    const run = JSON.parse(text);
    assert.equal(run.ok, true);
    return run;
  };
  return { invoke, calls, primary, auxiliary };
}

test("分支联调区分触发当轮用卡、复核结果和下次承接，不提前展示任何分支设定", async t => {
  const { invoke, calls } = fixture(t, {
    caseId: "archiveOpen",
    response(_, turn, request) {
      if (request.system.includes("Verifier")) {
        const source = Number(request.messages[0].content.match(/#(\d+) 用户：/u)?.[1]);
        return JSON.stringify(scriptedProof(request.messages[0].content, [source]));
      }
      return turn === 1 ? "我接过授权书，逐项登记。" : "每份附一枚朱砂叶签。";
    },
  });
  const run = await invoke([]);
  assert.deepEqual(run.turns.map(step => [step.stageReceipt.used, step.stageReceipt.review, step.after]),
    [["stage_1", "applied", "stage_2"], ["stage_2", null, "stage_2"]]);
  assert.equal(run.turns[0].stageReceipt.appliedRule, "rule-1");
  const proof = run.turns[0].stageReceipt.diagnostics[0];
  assert.deepEqual([proof.step, proof.modelApproved, proof.hostSupported, proof.finalDecision], ["proof", 1, 1, "applied"]);
  assert.equal(run.calls.find(c => c.kind === "verifier").evidenceSequences.length, 1);
  const actor = calls.filter(c => !c.request.system.includes("Verifier"));
  assert.doesNotMatch(JSON.stringify(actor[0].request), /朱砂叶签|白铜日晷/u);
  assert.match(JSON.stringify(actor[1].request), /朱砂叶签/u);
  assert.doesNotMatch(JSON.stringify(actor[1].request), /白铜日晷/u);
  assert.deepEqual(run.calls.filter(c => c.kind === "scene").map(c => !!c.handoff), [false, true]);
});

test("辅助联调要求两项显式选择，拒绝缺少独立凭据、越界等待或转发旧批次", async t => {
  const { invoke, calls, primary } = fixture(t);
  const flags = ["--scene-extraction=shadow", "--scene-model=deepseek"];
  for (const args of [[flags[0]], [flags[1]], [...flags, flags[1]], [...flags, "--scene-timeout-ms=30001"]]) {
    await assert.rejects(invoke(args), /INVALID_SCENE_EXPERIMENT/);
  }
  for (const credential of ["", primary]) {
    await assert.rejects(invoke(flags, { RP_DEEPSEEK_KEY: credential }), /RP_DEEPSEEK_KEY_REQUIRED/);
  }
  await assert.rejects(invoke(flags, { RP_PREFIX_BATCH: "prior" }), /INCOMPATIBLE_SCENE_PREFIX/);
  assert.equal(calls.length, 0);
});

test("默认不转发，显式试验按用途分开统计同型号与 DeepSeek，短信不提取", { timeout: 20_000 }, async t => {
  const { invoke, calls, primary, auxiliary } = fixture(t);
  const baseline = await invoke([]);
  assert.equal(baseline.sceneExtraction, undefined);
  assert.equal(baseline.byPurpose.primary.reasoningTokens, null);
  assert.equal(baseline.byPurpose.primary.unknownReasoningCalls, 4);
  assert.equal(baseline.byPurpose.primary.zeroReasoningCalls, 0);
  assert.ok(calls.length && calls.every(c => !c.extracting && c.key === primary));
  for (const [mode, model] of [["shadow", "same"], ["assisted", "deepseek"], ["deferred", "deepseek"]]) {
    const run = await invoke(["--scene-extraction=" + mode, "--scene-model=" + model,
      ...(model === "same" ? [] : ["--scene-timeout-ms=20000"])]);
    assert.equal(run.sceneExtraction.timeoutMs, model === "same" ? 7000 : 20000);
    assert.equal(run.byPurpose.extraction.calls, 3);
    assert.equal(run.byPurpose.extraction.failed, 0);
    assert.equal(run.byPurpose.extraction.input, 33);
    assert.equal(run.byPurpose.extraction.output, 36);
    assert.equal(run.byPurpose.extraction.reasoningTokens, 0);
    assert.equal(run.byPurpose.extraction.zeroReasoningCalls, 3);
    assert.equal(run.byPurpose.extraction.unknownReasoningCalls, 0);
    assert.equal(run.byPurpose.extraction.costUsd, null);
    assert.equal(run.byPurpose.primary.calls, 4);
    assert.equal(run.turns[0].location, mode === "shadow" ? "门厅" : "车站");
    if (mode === "deferred") {
      assert.deepEqual(run.turns[0].deferred, { status: "applied", attempt: 1 });
      assert.equal(run.turns[2].deferred, null);
      assert.ok(run.turns.every(turn => turn.foregroundIdleMs <= turn.quiescentMs));
    }
    const extracted = run.calls.filter(call => call.kind === "scene_extraction");
    assert.deepEqual(extracted.map(call => call.turn), [1, 2, 4]);
    assert.equal(extracted[0].hasPatch, true);
    assert.deepEqual(extracted[0].candidateFields, ["location"]);
    assert.equal(JSON.stringify(extracted).includes("车站"), false);
    for (const call of calls) {
      const deepseek = call.extracting && model === "deepseek";
      assert.equal(call.key, deepseek ? auxiliary : primary);
      assert.equal(call.target, deepseek ? "https://api.deepseek.com" : "https://aiplatform.googleapis.com/v1/publishers/google");
      if (call.extracting) assert.deepEqual(call.request.tools, []);
    }
  }
});

test("目标联调分开统计候选与实际入账，过滤未知步骤和引文，复用旧目标不重复计数", { timeout: 20_000 }, async t => {
  const { invoke, calls } = fixture(t, {
    caseId: "clockWait",
    response(extracting, index) {
      if (!extracting) return index === 1
        ? '“我打算整理相册。”[[nd:scene]]{"upsertGoals":[{"title":"内联私密","progress":"等回复"}],"removeGoalTitles":["移除私密"]}[[/nd:scene]]'
        : '“嗯。”[[nd:scene]]{}[[/nd:scene]]';
      return JSON.stringify({ goals: index === 1 ? [
        { title: "整理相册", source: "R1", quote: "我打算整理相册。", step: "intent" },
        { title: "候选私密", source: "U1", quote: "引文私密", step: "步骤私密" },
      ] : [] });
    },
  });
  const baseline = await invoke([]);
  assert.equal(baseline.calls[0].proposedGoals[0].title, "内联私密");
  assert.deepEqual(baseline.calls[0].removedGoals, ["移除私密"]);
  assert.ok(Array.isArray(baseline.turns[0].goals));
  for (const mode of ["shadow", "assisted", "deferred"]) {
    const run = await invoke(["--scene-extraction=" + mode, "--scene-model=same"]);
    const extracted = run.calls.filter(c => c.kind === "scene_extraction");
    assert.ok(extracted.every(call => call.reasoningTokens === 0));
    assert.equal(extracted.length, run.turns.length);
    assert.equal(extracted.length, calls.filter(c => c.extracting).length);
    assert.equal(run.byPurpose.extraction.calls, extracted.length);
    assert.deepEqual(extracted[0].candidateGoalSteps, { intent: 1, invalid: 1 });
    assert.equal(extracted[0].rejectedCount, 1);
    assert.equal(extracted[0].hasPatch, true);
    assert.deepEqual(run.turns[0].recordedGoalSteps, mode !== "shadow" ? { intent: 1 } : {});
    for (const turn of run.turns.slice(1)) assert.deepEqual(turn.recordedGoalSteps, {});
    assert.ok(run.turns.every(turn => !("goals" in turn)));
    assert.doesNotMatch(JSON.stringify(run), /私密|proposedGoals|removedGoals/u);
    assert.doesNotMatch(JSON.stringify(extracted), /整理相册/u);
  }
});
