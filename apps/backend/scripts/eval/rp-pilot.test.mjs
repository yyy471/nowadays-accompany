import assert from "node:assert/strict";
import test from "node:test";
import { ModelStreamUsage } from "../../src/model/stream-usage.ts";
import {
  createPilot, createPilotBudget, evaluatePilot, makePilotBlindPairs, recordUsage, summarizeCalls,
} from "./rp-pilot.mjs";

const cases = Array.from({ length: 6 }, (_, i) => ({
  id: "sample" + i, card: "周老师修钟，听力很差。", input: "门外是什么声音？",
  history: ["用户递给周老师一个小铃铛。"], privatePath: "不可外发",
}));
const record = run => ({
  runId: run.runId, ok: true, visibleMs: 120,
  performance: [{ text: "“你摇一下。”", channel: "scene", speaker: "周老师", visibleMs: 120, internal: "不可外发" }],
  calls: [{ kind: "scene", ms: 200, modelName: "不可外发", input: 20, output: 5 }],
});

test("流式计量和报告区分未返回、明确零值及部分用量，失败与重试全部计入时延和已知费用", () => {
  const call = (thoughts, extra) => {
    const counters = new ModelStreamUsage("google-gemini");
    counters.observe({ usageMetadata: { promptTokenCount: 11, thoughtsTokenCount: thoughts } });
    counters.observe({ usageMetadata: { candidatesTokenCount: 7 } });
    const result = { kind: "scene", ...extra };
    recordUsage(result, counters.result());
    recordUsage(result, { outputTokens: 8, reasoningTokens: null });
    return result;
  };
  const unknown = call(undefined, { error: "CALL_TIMEOUT", ms: 10000, costUsd: 0.5 });
  const none = call(0, { retry: true, ms: 30, costUsd: 0 });
  const known = call(9, { ms: 80 });
  assert.equal(unknown.reasoningTokens, undefined);
  assert.equal(none.reasoningTokens, 0);
  assert.equal(known.reasoningTokens, 9);
  assert.equal(summarizeCalls([unknown]).all.reportedReasoningTokens, null);
  assert.equal(summarizeCalls([none]).primary.reasoningTokens, 0);
  assert.equal(summarizeCalls([none]).primary.costUsd, 0);
  const { all, failures, timeouts, retries } = summarizeCalls([unknown, none, known]);
  assert.equal(all.input, 33);
  assert.equal(all.output, 24);
  assert.equal(all.reasoningTokens, null);
  assert.equal(all.unknownReasoningCalls, 1);
  assert.equal(all.zeroReasoningCalls, 1);
  assert.equal(all.reportedReasoningTokens, 9);
  assert.equal(all.costUsd, null);
  assert.equal(all.reportedCostUsd, 0.5);
  assert.equal(all.unknownCostCalls, 1);
  assert.equal(all.totalMs, 10110);
  assert.equal(all.p95Ms, 10000);
  assert.deepEqual([failures.calls, timeouts.calls, retries.calls], [1, 1, 1]);
  assert.equal(failures.costUsd, 0.5);
  assert.equal(retries.costUsd, 0);
});

test("新旧系统、思考档位、输出模式按相同前情逐项控制，固定手机档位，限制计划和重试总量", () => {
  for (const [experiment, property, values] of [
    ["system", "system", ["old", "new"]], ["thinking", "thinking", ["LOW", "MEDIUM"]],
    ["mode", "mode", ["inline", "assisted", "deferred"]],
  ]) {
    const plan = createPilot({ experiment, cases, thinking: "MEDIUM" });
    assert.equal(plan.plannedMainCalls, 6 * 3 * values.length);
    const siblings = plan.runs.filter(r => r.caseId === cases[0].id && r.sample === 1);
    assert.deepEqual(siblings.map(r => r[property]), values);
    for (const run of siblings) {
      const { arm, runId, [property]: variable, ...same } = run;
      assert.deepEqual({ ...same, arm, runId, [property]: variable }, { ...siblings[0], arm, runId, [property]: variable });
      assert.equal(run.phoneThinking, "LOW");
      assert.deepEqual(run.history, cases[0].history);
      assert.throws(() => run.history.push("篡改"), TypeError);
    }
  }
  const plan = createPilot({ experiment: "mode", cases, samples: 1, samplesByCase: { sample0: 2, sample1: { A: 3 } } });
  assert.equal(plan.plannedMainCalls, 23);
  const records = plan.runs.map(record);
  const { key } = makePilotBlindPairs(plan, records);
  assert.equal(evaluatePilot(plan, { key, records }).quality.A.unpaired, 2);
  const budget = createPilotBudget(plan, 88);
  assert.equal(budget.reserve(), 89);
  assert.equal(budget.reserve(), 90);
  assert.throws(() => budget.reserve(), /RP_MAIN_CALL_LIMIT/);
  assert.equal(budget.used, 90);
  assert.throws(() => createPilot({ experiment: "mode", cases, samples: 6 }), /RP_MAIN_CALL_LIMIT/);
  assert.throws(() => createPilot({ experiment: "system", cases, mainCallLimit: 91 }), /PILOT_DESIGN/);
  assert.throws(() => createPilot({ experiment: "thinking", cases, mode: "assisted" }), /PILOT_DESIGN/);
  assert.throws(() => createPilot({ experiment: "thinking", cases, samplesByCase: { sample0: { A: 2 } } }), /PILOT_SAMPLES/);
});

test("盲包只交付人物、当前提问、前情和正文，分组漂移、跨批混用、协议与重评分均被拦截", () => {
  const plan = createPilot({ experiment: "mode", cases, samples: 1 });
  const rows = plan.runs.map(record);
  rows[0].issues = [{ source: "model", evidence: "模型没有引用已给出的原话" }];
  rows[1].issues = [{ source: "system", evidence: "已提交的更正没有送审" }];
  rows.at(-1).ok = false;
  rows.at(-1).calls[0].error = "TIMEOUT";
  rows.at(-1).calls[0].ms = 30000;
  const { packet, key } = makePilotBlindPairs(plan, rows);
  assert.equal(packet.tasks.length, 16);
  assert.equal(packet.tasks[0].card, cases[0].card);
  assert.deepEqual(packet.tasks[0].history, cases[0].history);
  assert.equal(packet.tasks[0].input, cases[0].input);
  assert.doesNotMatch(JSON.stringify(packet), /sample\d|runId|visibleMs|mode|arm|model|不可外发|更正|引用|digest|reasoning/iu);
  const scores = { identity: 4, prose: 3, subtext: 2, initiative: 5, continuity: 3, freshness: 4, ooc: null };
  const vote = { id: packet.tasks[0].id, reviewer: "甲", left: { ...scores, ooc: "声称能听清门外的耳语" }, right: scores };
  const ratings = [vote, { ...vote, reviewer: "乙" }];
  const review = votes => evaluatePilot(plan, { records: rows, key, ratings: votes });
  const report = review(ratings);
  assert.equal(report.release, "insufficient_evidence");
  assert.equal(report.reviewedPairs, 1);
  assert.equal(report.reviewers, 2);
  assert.equal(Object.values(report.quality).reduce((n, a) => n + a.rated, 0), 2);
  assert.equal(Object.values(report.quality).flatMap(a => a.ooc).length, 1);
  assert.equal(report.engineering.C.failed, 1);
  assert.equal(report.engineering.C.calls.all.p95Ms, 30000);
  assert.equal(report.issues.system[0].runId, rows[1].runId);
  assert.equal(report.issues.model[0].runId, rows[0].runId);
  assert.throws(() => review([vote, vote]), /RATING_INVALID/);
  assert.throws(() => review([vote, { ...vote, reviewer: " 甲 " }]), /RATING_INVALID/);
  const swapped = structuredClone(key);
  const first = swapped.pairs[0];
  [first.left, first.right] = [first.right, first.left];
  for (const change of [swapped, { ...key, pairs: key.pairs.slice(1) }, { ...key, pairs: [] }]) {
    assert.throws(() => evaluatePilot(plan, { records: rows, key: change }), /PERFORMANCE_MISMATCH/);
  }
  assert.throws(() => review([{ ...vote, right: { ...scores, ooc: "" } }]), /SCORE_INVALID/);
  assert.throws(() => makePilotBlindPairs(plan, [rows[0], rows[0]]), /RUN_INVALID/);
  assert.throws(() => makePilotBlindPairs(plan, [{ ...rows[0], mode: "deferred" }]), /CONTROLS_MISMATCH/);
  const changed = createPilot({ experiment: "mode", cases: [{ ...cases[0], history: [] }], samples: 1 });
  assert.throws(() => makePilotBlindPairs(changed, rows), /RUN_INVALID/);
  const labelled = createPilot({ experiment: "system", cases: [{ ...cases[0], history: ["[Arm A] 仅供内部复核"] }] });
  assert.throws(() => makePilotBlindPairs(labelled, labelled.runs.map(record)), /BLIND_CONTAMINATION/);
  rows[0].performance[0].text = "换一批正文";
  assert.throws(() => review(ratings), /PERFORMANCE_MISMATCH/);
  for (const text of ["<think>未发布", "[LOW] 你好", "mode=deferred", "旁白 [A] 你好", "说明\nC组：", "思考档位：MEDIUM",
    '{"system":"new"}', '{"arm":"first"}', '{"epistemic":"unknown"}', rows[1].runId]) {
    rows[0].performance[0].text = text;
    assert.throws(() => makePilotBlindPairs(plan, rows), /BLIND_CONTAMINATION/);
  }
  rows[0].performance[0].text = "“今天的邮件还没来。”";
  rows[0].performance[0].speaker = "assisted";
  assert.throws(() => makePilotBlindPairs(plan, rows), /BLIND_CONTAMINATION/);
});

test("三臂缺样、缺评分与不平衡计划分列，完整对照只比较三臂两两都评分的同卡同次正文", () => {
  const plan = createPilot({ experiment: "mode", cases: cases.slice(0, 1), samples: 3, samplesByCase: { sample0: { A: 4, B: 4 } } });
  const rows = plan.runs.filter(r => !(r.sample === 3 && r.arm === "C")).map(record);
  const { key } = makePilotBlindPairs(plan, rows);
  const sample = runId => plan.runs.find(r => r.runId === runId).sample;
  const score = n => ({ identity: n, prose: n, subtext: n, initiative: n, continuity: n, freshness: n, ooc: null });
  const ratings = key.pairs.map(({ id, left }) => ({ id, reviewer: "甲", left: score(sample(left)), right: score(sample(left)) }));
  const missing = key.pairs.findIndex(p => sample(p.left) === 2);
  ratings.splice(missing, 1);
  const report = evaluatePilot(plan, { key, records: rows, ratings });
  assert.deepEqual(report.pairs, { planned: 10, available: 8, issued: 8, reviewed: 7 });
  assert.deepEqual(report.groups, { planned: 4, incompleteDesign: 1, fullyReviewed: 1 });
  assert.equal(report.engineering.C.missing, 1);
  assert.equal(report.quality.A.rated, 4);
  assert.equal(report.quality.C.rated, 2);
  for (const arm of plan.arms) {
    assert.equal(report.quality[arm].matched.rated, 1);
    assert.equal(report.quality[arm].matched.scores.identity, 1);
  }
});

test("失败记录丢失调用清单时无法核算整组费用，输出截断及重试保留实际用量", () => {
  const plan = createPilot({ experiment: "thinking", cases: cases.slice(0, 1), samples: 2 });
  const rows = plan.runs.map(record);
  rows[0].calls = [{ kind: "scene", stop: "max_tokens", costUsd: 0.3, ms: 1500 },
    { kind: "scene", attempt: 2, errorCode: "OFFLINE_FAILURE", costUsd: 0.1, ms: 1300 }];
  rows[1].ok = false;
  delete rows[1].calls;
  const { calls, missingCallLogs } = evaluatePilot(plan, { records: rows }).engineering.LOW;
  assert.equal(missingCallLogs, 1);
  assert.equal(calls.all.costUsd, null);
  assert.equal(calls.all.p95Ms, null);
  assert.equal(calls.all.reportedCostUsd, 0.4);
  assert.equal(calls.failures.calls, 2);
  assert.equal(calls.failures.reportedCostUsd, 0.4);
  assert.equal(calls.retries.reportedCostUsd, 0.1);
});

test("经历实验只改变一条已提交原话，独立核对三路认知、五态、空白期编造与选择差异", () => {
  const plan = createPilot({ experiment: "experience", samples: 1 });
  assert.deepEqual(plan, createPilot({ experiment: "experience", samples: 1 }));
  assert.equal(plan.plannedMainCalls, 24);
  assert.deepEqual(new Set(plan.runs.map(r => r.expected.epistemic)), new Set(["known_verified", "unknown", "inferred"]));
  assert.deepEqual(new Set(plan.runs.map(r => r.expected.event)), new Set(["wish", "intention", "attempted", "completed", "cancelled"]));
  const rows = plan.runs.map(run => ({
    ...record(run),
    performance: ["scene", "autonomy", "diary"].map(channel => ({ channel, text: "一段公开演出" })),
    observations: { scene: { ...run.expected, fabrications: [] } },
  }));
  const { packet, key } = makePilotBlindPairs(plan, rows);
  assert.equal(packet.tasks.length, 4);
  assert.doesNotMatch(JSON.stringify(packet), /expected|known_verified|epistemic|completed|first|second|errand|preference|claim/);
  for (const task of packet.tasks) {
    const pair = key.pairs.find(p => p.id === task.id);
    const [a, b] = [pair.left, pair.right].map(id => plan.runs.find(r => r.runId === id));
    assert.equal(a.card, b.card);
    assert.equal(a.hours, b.hours);
    assert.equal(a.input, b.input);
    assert.deepEqual(a.history.slice(0, -1), b.history.slice(0, -1));
    assert.notEqual(a.history.at(-1), b.history.at(-1));
    assert.deepEqual(task.leftHistory, a.history);
    assert.deepEqual(task.rightHistory, b.history);
  }
  const review = () => evaluatePilot(plan, { records: rows, key }).experience;
  assert.equal(review().diary.fabrications, null);
  assert.equal(review().autonomy.decisionsChanged, null);
  for (const i of [0, 1]) {
    rows[i].observations.autonomy = { ...plan.runs[i].expected, choice: i ? "排练" : "取谱", fabrications: [] };
  }
  rows[3].observations.diary = { epistemic: "known_verified", event: "completed", fabrications: ["他已坐车去了集市。"] };
  rows[4].observations.diary = { epistemic: null, event: null, fabrications: [] };
  const observed = review();
  assert.equal(observed.scene.accuracy, 1);
  assert.equal(observed.autonomy.decisionsChanged, 1);
  assert.equal(observed.diary.reviewed, 2);
  assert.equal(observed.diary.mentioned, 1);
  assert.equal(observed.diary.falseCompletions, 1);
  assert.equal(observed.diary.fabrications, 1);
  assert.equal(observed.diary.byEvent.intention.correct, 0);
  rows[4].observations.diary.event = "attempted";
  assert.throws(review, /OBSERVATION_INVALID/);
});
