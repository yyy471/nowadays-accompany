import test from "node:test";
import assert from "node:assert/strict";
import { arms, createMatrix, decodeRatings, makeBlindPairs, scale, scripts, tiers, validateRuns } from "./rp-matrix.mjs";
import { costItems, decideDefault, deterministicGate, evaluateMatrix, performanceGate, qualityGate, redLines } from "./rp-gates.mjs";

function record(matrix, run) {
  return { runId: run.runId, controls: matrix.controls[run.controlId], armConfig: arms[run.arm],
    performance: [{ text: "我在这里。", speaker: "阿澄", voice: "温柔", playMs: 330, visibleMs: 123,
      background: { privatePath: "禁止外发" }, internal: "供应商", arm: run.arm }], reasoning: "绝密" };
}
function paired(matrix, tier = "main", arm = "C") {
  const rows = matrix.runs.filter(r => r.tier === tier && ["A", arm].includes(r.arm));
  return makeBlindPairs(matrix, rows.map(r => record(matrix, r)));
}
function score(n) { return Object.fromEntries(Object.keys(scale).map(k => [k, n])); }
function votes(key, delta = () => 0) {
  return key.pairs.map(({ id, left, right }) => {
    const value = name => name.endsWith("/A") ? 3 : 3 + delta(name);
    return { reviewer: "observer1", id, left: score(value(left)), right: score(value(right)) };
  });
}
function clearLines() {
  const fixed = {}, history = {};
  for (const [name, ids] of Object.entries(redLines)) {
    history[name] = { checked: 3, regressions: 0 };
    for (const id of ids) (fixed[id] ??= {})[name] = { checked: 1, violations: 0 };
  }
  return { fixed, history };
}
function metrics() {
  return { turns: 36, visibleMs: Array.from({ length: 36 }, (_, i) => i + 1), firstPlaybackMs: Array(36).fill(400),
    cost: { main: 90, extraction: 3, stageReview: 2, embedding: 1, memory: 2, retry: 2 },
    providerCache: { readTokens: 100, eligibleTokens: 200 }, cacheablePrefixChars: 320,
    tokenEventWrites: 100, incrementalWrites: 30, cachedClickUnrelatedWaits: 0, idleSse100msPolls: 0,
    extraCallsWithoutAux: 0, backlog: [0, 2, 1, 0] };
}
function okData(matrix, tier) {
  return { tier, designId: matrix.designId, modelVersion: matrix.controls[tier + "/RP-01"].modelVersion,
    config: { auxiliaryConfigured: true, presetCompatible: true, protocolStable: true, extractionErrors: 0 },
    A: metrics(), C: { ...metrics(), redLines: clearLines() } };
}

test("固定四组、十二剧本、三档及独立采样号可重建，控制变量逐项拒绝漂移或回退", () => {
  const m = createMatrix();
  assert.deepEqual(m, createMatrix());
  assert.deepEqual(Object.values(m.arms).map(a => a.mode), ["inline", "assisted", "deferred", "prose_experiment"]);
  assert.equal(m.arms.C.fieldOverlay, true);
  assert.equal(m.arms.D.comparisonEvaluation, true);
  assert.equal(scripts[1].actions.length, 30);
  assert.deepEqual(scripts.map(s => s.id), Array.from({ length: 12 }, (_, i) => "RP-" + String(i + 1).padStart(2, "0")));
  assert.equal(m.cells.length, 144);
  assert.equal(new Set(m.runs.map(r => r.runId)).size, 432);
  assert.equal(createMatrix({ samples: 5 }).runs.length, 720);
  for (const tier of tiers) assert.equal(m.runs.filter(r => r.tier === tier).length, 144);
  assert.throws(() => createMatrix({ samples: 0 }), /DESIGN_INVALID/);
  assert.throws(() => { m.controls["main/RP-01"].sampling.temperature = 1; }, TypeError);
  const sample = record(m, m.runs[0]);
  for (const field of Object.keys(sample.controls)) {
    const changed = structuredClone(sample);
    delete changed.controls[field];
    assert.throws(() => validateRuns(m, [changed]), /CONTROLS_MISMATCH/);
  }
  assert.throws(() => validateRuns(m, [{ ...sample, armConfig: arms.B }]), /CONTROLS_MISMATCH/);
  assert.throws(() => validateRuns(m, [sample, sample]), /RUN_INVALID/);
});

test("每套三档每次采样六对，盲包只含展示白名单，解盲键、原始评分和出戏标注可追溯", () => {
  const matrix = createMatrix();
  const records = matrix.runs.map(r => record(matrix, r));
  const { packet, key } = makeBlindPairs(matrix, records);
  assert.equal(packet.tasks.length, 648);
  assert.equal(packet.tasks.filter(t => t.participants?.length === 4).length, 54);
  assert.equal(new Set(packet.tasks.map(t => t.id)).size, 648);
  assert.doesNotMatch(JSON.stringify(packet), /runId|armConfig|privatePath|禁止外发|供应商|绝密|reasoning|offline-|RP-\d|"arm"|deferred|overlay/i);
  assert.deepEqual(Object.keys(packet.tasks[0].left[0]).sort(), ["playMs", "speaker", "text", "visibleMs", "voice"]);
  for (const dirty of ["[Arm D] 我在这里。", "C 组：你好", "正文<think>推理", "[[nd:scene]]", "<nd-continuity>草稿"]) {
    const rows = records.filter(r => r.runId.startsWith("main/RP-01/1/")).map(r => structuredClone(r));
    rows[0].performance[0].text = dirty;
    assert.throws(() => makeBlindPairs(matrix, rows), /BLIND_CONTAMINATION/);
  }
  const ratings = votes(key);
  ratings[0].breaks = [{ side: "left", position: "第三句", reason: "错叫称呼" }];
  const decoded = decodeRatings(matrix, key, ratings);
  assert.deepEqual(decoded[0].rating, ratings[0]);
  assert.equal(decoded[0].pair.left.runId, key.pairs[0].left);
  assert.throws(() => decodeRatings(matrix, key, [...ratings, ratings[0]]), /RATING_INVALID/);
  assert.throws(() => decodeRatings(createMatrix({ margin: 0.1 }), key, []), /DESIGN_MISMATCH/);
  const wrong = structuredClone(key);
  wrong.pairs[0].left = wrong.pairs.at(-1).left;
  assert.throws(() => decodeRatings(matrix, wrong, []), /PAIR_INVALID/);
  ratings[0].right.wait = 6;
  assert.throws(() => decodeRatings(matrix, key, ratings), /SCORE_INVALID/);
  ratings[0].right.wait = 4;
  ratings[0].breaks[0].reason = " ";
  assert.throws(() => decodeRatings(matrix, key, ratings), /BREAK_INVALID/);
});

test("按档位配对，左右顺序还原；重复评分不增加 n，区间跨非劣界时保留 A", () => {
  const m = createMatrix(), { key } = paired(m);
  const ratings = votes(key, id => id.includes("RP-01") ? -1 : 0);
  const first = key.pairs[0];
  ratings[0].breaks = [{ side: first.left.endsWith("/C") ? "left" : "right", position: "第一句", reason: "失去潜台词" }];
  const decoded = decodeRatings(m, key, [...ratings, { ...ratings[0], reviewer: "observer2" }]);
  const report = qualityGate(m, decoded, "main");
  assert.equal(report.status, "insufficient_evidence");
  const stats = report.metrics.identity;
  assert.equal(stats.n, 36);
  assert.equal(report.metrics.group.n, 6);
  assert.equal(report.metrics.group.clusters, 2);
  assert.equal(stats.clusters, 12);
  assert.equal(stats.difference, -1 / 12);
  assert.ok(stats.interval95[0] < -0.2 && stats.interval95[1] > -0.2);
  assert.equal(stats.failures[0].breaks[0].reason, "失去潜台词");
  assert.equal(qualityGate(m, decoded, "light").metrics.identity.n, 0);
  const all = d => qualityGate(m, decodeRatings(m, key, votes(key, () => d)), "main");
  assert.equal(all(1).metrics.prose.winRate, 1);
  assert.equal(all(0).status, "go");
  assert.equal(all(-1).status, "no_go");
  assert.equal(qualityGate(m, decoded.slice(0, 35), "main").status, "insufficient_evidence");
  const short = createMatrix({ samples: 2 }), small = paired(short);
  assert.equal(qualityGate(short, decodeRatings(short, small.key, votes(small.key)), "main").status, "insufficient_evidence");
});

test("十一条红线逐条核对固定集和历史新增失败；缺失、未执行不按零违规计", () => {
  assert.equal(Object.keys(redLines).length, 11);
  assert.deepEqual(new Set(Object.values(redLines).flat()), new Set(scripts.map(s => s.id)));
  assert.equal(deterministicGate(clearLines()).status, "go");
  assert.equal(deterministicGate({ ...clearLines(), unexpected: ["exit"] }).status, "no_go");
  assert.equal(deterministicGate({ ...clearLines(), incomplete: ["skipped"] }).status, "insufficient_evidence");
  const extra = clearLines();
  extra.fixed["RP-09"].unwitnessed = { checked: 1, violations: 1 };
  assert.deepEqual(deterministicGate(extra).failed, ["RP-09/unwitnessed"]);
  for (const [rule, ids] of Object.entries(redLines)) {
    const data = clearLines();
    data.history[rule].checked = 0;
    assert.equal(deterministicGate(data).status, "insufficient_evidence");
    data.history[rule] = { checked: 1, regressions: 1 };
    assert.equal(deterministicGate(data).status, "no_go");
    for (const id of ids) {
      const bad = clearLines();
      bad.fixed[id][rule].violations++;
      assert.deepEqual(deterministicGate(bad).failed, [id + "/" + rule]);
    }
  }
});

test("实际缓存和可缓存长度不互代；按 P95、写入边界、成本全项及后台行为逐项拦截", () => {
  const base = metrics();
  const report = patch => performanceGate(base, { ...metrics(), ...patch });
  assert.equal(report({}).baseline.visibleP95, 35);
  assert.equal(report({}).status, "go");
  const absent = report({ providerCache: undefined, cacheablePrefixChars: 999999 });
  assert.equal(absent.status, "insufficient_evidence");
  assert.equal(absent.candidate.providerHitRate, null);
  assert.equal(absent.candidate.providerCacheReadTokens, null);
  assert.equal(absent.candidate.cacheablePrefixChars, 999999);
  assert.equal(report({ cost: { ...base.cost, main: 100 } }).status, "go");
  for (const field of costItems) {
    assert.equal(report({ cost: { ...base.cost, [field]: undefined } }).status, "insufficient_evidence");
    assert.equal(report({ cost: { ...base.cost, [field]: base.cost[field] + 11 } }).status, "no_go");
  }
  for (const patch of [{ incrementalWrites: 31 }, { cachedClickUnrelatedWaits: 1 }, { idleSse100msPolls: 1 },
    { extraCallsWithoutAux: 1 }, { backlog: [0, 1, 1, 2] }, { visibleMs: Array(36).fill(36) },
    { firstPlaybackMs: Array(36).fill(401) }, { providerCache: { readTokens: 99, eligibleTokens: 200 } }]) {
    assert.equal(report(patch).status, "no_go", JSON.stringify(patch));
  }
  for (const patch of [{ backlog: [] }, { visibleMs: [1] }, { turns: 0 }, { firstPlaybackMs: [NaN] },
    { providerCache: { readTokens: 1, eligibleTokens: 0 } }]) assert.equal(report(patch).status, "insufficient_evidence");
});

test("只有已验证档位的 C 候选能通过，轻量违规、缺辅助、自定义预设、D 及跨档证明均保留 A", () => {
  const m = createMatrix(), { key } = paired(m, "light");
  const data = okData(m, "light"), ratings = votes(key);
  const evaluate = () => evaluateMatrix(m, { key, ratings, evidence: { light: data, flagship: okData(m, "flagship") } });
  for (const patch of [{ tier: "main" }, { designId: "old" }, { modelVersion: "unknown" }]) {
    assert.throws(() => evaluateMatrix(m, { key, ratings, evidence: { light: { ...data, ...patch } } }), /EVIDENCE_MISMATCH/);
  }
  const all = evaluate();
  assert.equal(all.light.decision.defaultArm, "C");
  assert.equal(all.main.decision.defaultArm, "A");
  assert.equal(all.flagship.decision.status, "insufficient_evidence");
  assert.equal(all.light.decision.D, "experimental");
  for (const patch of [{ auxiliaryConfigured: false }, { presetCompatible: false }, { extractionErrors: 1 }, { protocolStable: false }]) {
    assert.equal(decideDefault("light", all.light.comparisons.C, { ...data.config, ...patch }).defaultArm, "A");
  }
  assert.equal(decideDefault("main", all.light.comparisons.C, data.config).defaultArm, "A");
  assert.equal(decideDefault("light", all.light.comparisons.D, data.config).defaultArm, "A");
  data.C.redLines.history.privateLeak.regressions++;
  assert.equal(evaluate().light.decision.defaultArm, "A");
  data.C.redLines = clearLines();
  delete data.C.providerCache;
  assert.equal(evaluate().light.decision.status, "insufficient_evidence");
  assert.equal(evaluateMatrix(m, {}).main.decision.status, "insufficient_evidence");
});
