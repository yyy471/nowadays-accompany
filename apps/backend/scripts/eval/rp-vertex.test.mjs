import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HttpModelAdapter } from "../../src/model/protocols.ts";

// 加载真实脚本和临时应用。先替换协议入口，所有路径都只能收到离线帧。
function fixture(t) {
  const before = { argv: process.argv, env: process.env, exitCode: process.exitCode };
  const reports = fs.mkdtempSync(path.join(os.tmpdir(), "rp-vertex-fixture-"));
  const primary = randomUUID(), auxiliary = randomUUID();
  const calls = [];
  t.mock.method(HttpModelAdapter.prototype, "stream", async function* (request) {
    const extracting = request.messages[0]?.content.includes('"sources":{');
    calls.push({ extracting, request, target: this.config.baseUrl, key: this.credential });
    yield { type: "usage", inputTokens: extracting ? 11 : 31 };
    const text = extracting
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
    process.argv = [process.execPath, "rp-vertex.mjs", batch, "boothPhone", ...flags];
    process.env = { ...before.env, RP_VERTEX_KEY: primary, RP_DEEPSEEK_KEY: auxiliary,
      RP_SRC: fileURLToPath(new URL("../../src", import.meta.url)),
      RP_REPORT_ROOT: reports, RP_PREFIX_BATCH: "", ...extra };
    calls.length = 0;
    await import("./rp-vertex.mjs?batch=" + batch);
    const text = fs.readFileSync(path.join(reports, batch, "boothPhone.json"), "utf8");
    assert.equal(text.includes(primary) || text.includes(auxiliary), false);
    const run = JSON.parse(text);
    assert.equal(run.ok, true);
    return run;
  };
  return { invoke, calls, primary, auxiliary };
}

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
  assert.ok(calls.length && calls.every(c => !c.extracting && c.key === primary));
  for (const [mode, model] of [["shadow", "same"], ["assisted", "deepseek"]]) {
    const run = await invoke(["--scene-extraction=" + mode, "--scene-model=" + model,
      ...(model === "same" ? [] : ["--scene-timeout-ms=20000"])]);
    assert.equal(run.sceneExtraction.timeoutMs, model === "same" ? 7000 : 20000);
    assert.equal(run.byPurpose.extraction.calls, 3);
    assert.equal(run.byPurpose.extraction.failed, 0);
    assert.equal(run.byPurpose.extraction.input, 33);
    assert.equal(run.byPurpose.extraction.output, 36);
    assert.equal(run.byPurpose.primary.calls, 4);
    assert.equal(run.turns[0].location, mode === "shadow" ? "门厅" : "车站");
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
