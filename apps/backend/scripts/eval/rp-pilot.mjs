// 小样本只作诊断，不能替代 rp-gates 的全量门禁。真实调用方每次派发前都要 reserve，含重试。
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { arms, assertBlindText, blindPairs, decodeBlindPairs, freeze, scale, visible } from "./rp-matrix.mjs";
import { assessExperience, channels, experienceCases, validClassification } from "./rp-fidelity.mjs";
import { p95, summarizeCalls } from "./rp-call-stats.mjs";
export { recordUsage, summarizeCalls } from "./rp-call-stats.mjs";

const groups = freeze({
  system: ["old", "new"], thinking: ["LOW", "MEDIUM"], mode: ["A", "B", "C"], experience: ["first", "second"],
});
const modes = groups.mode.map(arm => arms[arm].mode);
const rubric = freeze({
  identity: scale.identity, prose: scale.prose, subtext: scale.subtext,
  initiative: scale.initiative, continuity: scale.continuity, freshness: "避免套话",
});
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const positive = n => Number.isSafeInteger(n) && n >= 1 && n <= 90;
const text = value => typeof value === "string" && !!value.trim();

// cases[i] 提供 id、供盲评的中立 card、input 和可选 history。额外的角色载入信息不进入盲包。
export function createPilot({ experiment, cases = [], samples = 3, samplesByCase = {}, thinking = "LOW",
  mode = "inline", mainCallLimit = 90 } = {}) {
  if (!Object.hasOwn(groups, experiment) || !positive(samples) || !positive(mainCallLimit) ||
      !groups.thinking.includes(thinking) || !modes.includes(mode) || (experiment === "thinking" && mode !== "inline") ||
      !Array.isArray(cases) || !samplesByCase || typeof samplesByCase !== "object" ||
      Array.isArray(samplesByCase)) throw Error("RP_PILOT_DESIGN_INVALID");
  const experience = experiment === "experience";
  if (experience && !cases.length) cases = experienceCases;
  if (!cases.length || new Set(cases.map(c => c.id)).size !== cases.length ||
      Object.keys(samplesByCase).some(id => !cases.some(c => c.id === id))) throw Error("RP_PILOT_CASE_INVALID");
  const variants = groups[experiment], runs = [];
  for (const entry of cases) {
    const { id, variants: histories, history = [], ...common } = structuredClone(entry);
    if (!text(id) || !text(entry.card) || !text(entry.input) || !Array.isArray(history) || !history.every(text) ||
        (entry.hours !== undefined && (!Number.isFinite(entry.hours) || entry.hours < 0)) ||
        (experience && (!Array.isArray(histories) || histories.length !== 2 || histories[0]?.text === histories[1]?.text ||
          histories.some(h => !text(h?.text) || !validClassification(h.expected))))) throw Error("RP_PILOT_CASE_INVALID");
    const counts = Object.hasOwn(samplesByCase, id) ? samplesByCase[id] : samples;
    if (!positive(counts) && (!counts || typeof counts !== "object" || Array.isArray(counts) ||
        Object.keys(counts).some(key => !variants.includes(key)))) throw Error("RP_PILOT_SAMPLES_INVALID");
    for (const [index, arm] of variants.entries()) {
      const count = typeof counts === "number" ? counts : counts[arm] ?? samples;
      if (!positive(count)) throw Error("RP_PILOT_SAMPLES_INVALID");
      for (let sample = 1; sample <= count; sample++) {
        runs.push({ ...common, caseId: id, controlId: id, sample, arm,
          system: experiment === "system" ? arm : "new",
          thinking: experiment === "thinking" ? arm : thinking, phoneThinking: "LOW",
          mode: experiment === "mode" ? arms[arm].mode : mode,
          history: experience ? [...history, histories[index].text] : history,
          ...(experience && { expected: histories[index].expected }),
        });
      }
    }
  }
  const plannedMainCalls = runs.length * (experience ? channels.length : 1);
  if (plannedMainCalls > mainCallLimit) throw Error("RP_MAIN_CALL_LIMIT");
  const designId = digest({ experiment, mainCallLimit, runs });
  // 同样的卡号和采样号换了前情，也不能混用上批记录。
  runs.forEach((run, i) => { run.runId = designId.slice(0, 16) + "-" + (i + 1); });
  return freeze({ designId, experiment, arms: variants, samples, mainCallLimit, plannedMainCalls, runs });
}

export function createPilotBudget(plan, used = 0) {
  const limit = plan.mainCallLimit;
  if (!positive(limit) || !Number.isSafeInteger(used) || used < 0 || used > limit) throw Error("RP_MAIN_CALL_LIMIT");
  return {
    get used() { return used; },
    reserve() {
      if (used >= limit) throw Error("RP_MAIN_CALL_LIMIT");
      return ++used;
    },
  };
}

function indexRecords(plan, records) {
  const runs = new Map(plan.runs.map(r => [r.runId, r])), byId = new Map();
  for (const record of records) {
    const run = runs.get(record.runId);
    if (!run || byId.has(run.runId) || typeof record.ok !== "boolean" ||
        (record.calls != null && !Array.isArray(record.calls))) throw Error("RP_RUN_INVALID");
    for (const key of ["caseId", "sample", "arm", "system", "thinking", "phoneThinking", "mode", "card", "input", "history", "hours"]) {
      if (Object.hasOwn(record, key) && !isDeepStrictEqual(record[key], run[key])) throw Error("RP_CONTROLS_MISMATCH");
    }
    byId.set(run.runId, record);
  }
  return byId;
}

const groupLabel = /[【\[]\s*(?:[ABC](?:组)?|LOW|MEDIUM|inline|assisted|deferred|old|new|first|second)\s*[】\]]|(?:^|\s)[ABC]\s*组(?:$|[\s：:])/iu;
const controlLabel = /(?:\b(?:reasoningEffort|thinking|arm|mode|system)|思考档位|输出模式|组别)["']?\s*[:：=]\s*["']?(?:[ABC]|LOW|MEDIUM|inline|assisted|deferred|old|new|first|second)\b/iu;
const privateLabel = /\b(?:runId|designId|caseId|modelName|expected|epistemic)["']?\s*[:：=]|\bknown_verified\b/iu;
const armName = /^(?:[ABC]|LOW|MEDIUM|inline|assisted|deferred|old|new|first|second)$/iu;

function publicRuns(plan, byId) {
  const ready = new Map();
  for (const run of plan.runs) {
    const record = byId.get(run.runId);
    if (!record?.ok) continue;
    const view = visible({ performance: record.performance?.map(({ text, speaker, channel }) => ({ text, speaker, channel })) });
    const context = [run.card, run.input, ...run.history];
    context.forEach(assertBlindText);
    const values = [...context, ...view.flatMap(row => Object.values(row))];
    if (values.some(value => groupLabel.test(value) || controlLabel.test(value) || privateLabel.test(value) ||
        value.includes(plan.designId.slice(0, 16))) ||
        view.some(row => [row.speaker, row.channel].some(v => armName.test(v?.trim())))) {
      throw Error("RP_BLIND_CONTAMINATION");
    }
    ready.set(run.runId, { run, view });
  }
  return ready;
}
const performanceDigest = (ready, pairs) => digest([
  [...ready.values()].map(({ run, view }) => [run.runId, view]),
  pairs.map(({ id, left, right }) => [id, left, right]),
]);

// 只盲评文风和选择，首可见等待另报。经历实验两侧的既有证据必须跟随正文一起洗牌。
export function makePilotBlindPairs(plan, records) {
  const ready = publicRuns(plan, indexRecords(plan, records));
  const result = blindPairs(plan, ready, rubric, (left, right) => {
    const { card, input, history, hours } = left.run;
    return { card, input, ...(hours !== undefined && { hours }),
      ...(plan.experiment === "experience" ? { leftHistory: history, rightHistory: right.run.history } : { history }),
      left: left.view, right: right.view };
  });
  result.key.performanceDigest = performanceDigest(ready, result.key.pairs);
  result.packet.instructions = "逐侧按六项各评 1～5 分，越高越好。ooc 填具体出戏引文和理由，无则填 null。每条提交 id、reviewer、left、right。";
  return result;
}

const mean = xs => xs.length ? xs.reduce((sum, n) => sum + n, 0) / xs.length : null;

// 一组指同一卡同一次采样。A/B/C 两两都有评分才进入三组可比集，保留其余单侧观察。
function coverage(plan, byId, decoded) {
  const groups = new Map(), reviewed = new Set(), matched = new Set();
  for (const run of plan.runs) {
    const id = JSON.stringify([run.controlId, run.sample]);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(run.runId);
  }
  const pairId = (x, y) => [x, y].sort().join("/");
  for (const { pair } of decoded) reviewed.add(pairId(pair.left.runId, pair.right.runId));
  let planned = 0, available = 0, incompleteDesign = 0;
  for (const ids of groups.values()) {
    let complete = ids.length === plan.arms.length;
    if (!complete) incompleteDesign++;
    for (const [i, id] of ids.entries()) for (const other of ids.slice(i + 1)) {
      planned++;
      if (byId.get(id)?.ok && byId.get(other)?.ok) available++;
      if (!reviewed.has(pairId(id, other))) complete = false;
    }
    if (complete) for (const id of ids) matched.add(id);
  }
  return { matched, pairs: { planned, available, reviewed: reviewed.size },
    groups: { planned: groups.size, incompleteDesign, fullyReviewed: matched.size / plan.arms.length } };
}

function summarizeScores(runs, votes) {
  const average = metric => mean(runs.map(run => mean(votes.get(run.runId).map(score => score[metric]))));
  const ooc = runs.flatMap(({ runId }) => {
    const reasons = votes.get(runId).map(s => s.ooc).filter(Boolean);
    return reasons.length ? [{ runId, reasons }] : [];
  });
  return { rated: runs.length, ooc, oocRate: runs.length ? ooc.length / runs.length : null,
    scores: Object.fromEntries(Object.keys(rubric).map(metric => [metric, average(metric)])) };
}

// 多位评分人或 A/B/C 的重复出场先按同一次生成取均值，不能增加独立样本数。
export function evaluatePilot(plan, { records = [], key, ratings = [] } = {}) {
  const byId = indexRecords(plan, records), votes = new Map();
  const engineering = {}, quality = {}, issues = { model: [], system: [], unknown: [] };
  const decoded = decodeBlindPairs(plan, key ?? { designId: plan.designId, pairs: [] },
    ratings.map(r => typeof r.reviewer === "string" ? { ...r, reviewer: r.reviewer.trim() } : r));
  const { matched, pairs, groups } = coverage(plan, byId, decoded);
  const paired = new Set(key?.pairs.flatMap(({ left, right }) => [left, right]) ?? []);
  if (key) {
    const ready = publicRuns(plan, byId);
    if (pairs.available !== key.pairs.length || [...paired].some(id => !ready.has(id)) ||
        key.performanceDigest !== performanceDigest(ready, key.pairs)) {
      throw Error("RP_PERFORMANCE_MISMATCH");
    }
  }
  for (const { pair, rating } of decoded) for (const side of ["left", "right"]) {
    const { runId } = pair[side], scores = rating[side];
    if (Object.keys(rubric).some(k => !Number.isInteger(scores?.[k]) || scores[k] < 1 || scores[k] > 5) ||
        !(scores.ooc === null || text(scores.ooc))) throw Error("RP_SCORE_INVALID");
    if (!votes.has(runId)) votes.set(runId, []);
    votes.get(runId).push(scores);
  }
  for (const arm of plan.arms) {
    const runs = plan.runs.filter(run => run.arm === arm);
    const results = runs.map(run => byId.get(run.runId)).filter(Boolean);
    for (const record of results) for (const issue of record.issues ?? []) {
      if (!Object.hasOwn(issues, issue.source) || !text(issue.evidence)) throw Error("RP_ISSUE_INVALID");
      issues[issue.source].push({ runId: record.runId, evidence: issue.evidence });
    }
    const missingCallLogs = results.filter(r => !r.calls || (r.ok && !r.calls.length)).length;
    const calls = summarizeCalls(results.flatMap(r => r.calls ?? []));
    // 未交回调用清单时，保留已报告的小计，不能将其当作覆盖整组的总量。
    if (missingCallLogs) for (const part of Object.values(calls)) {
      part.costUsd = part.reasoningTokens = part.totalMs = part.p95Ms = null;
    }
    engineering[arm] = {
      planned: runs.length, missing: runs.length - results.length, failed: results.filter(r => !r.ok).length,
      visibleP95Ms: p95(runs.map(r => byId.get(r.runId)?.visibleMs)),
      calls, missingCallLogs,
    };
    const rated = runs.filter(r => votes.has(r.runId));
    quality[arm] = { planned: runs.length, unpaired: results.filter(r => r.ok && !paired.has(r.runId)).length,
      ...summarizeScores(rated, votes), matched: summarizeScores(rated.filter(r => matched.has(r.runId)), votes),
    };
  }
  return { designId: plan.designId, experiment: plan.experiment, engineering, quality, issues,
    pairs: { ...pairs, issued: key?.pairs.length ?? 0 }, groups,
    reviewedPairs: pairs.reviewed, reviewers: new Set(decoded.map(r => r.rating.reviewer)).size,
    ...(plan.experiment === "experience" && { experience: assessExperience(plan.runs, byId) }),
    release: "insufficient_evidence" };
}
