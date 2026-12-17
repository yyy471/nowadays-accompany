import { arms, decodeRatings, primary, roomScripts, scale, scripts, tiers } from "./rp-matrix.mjs";

// 固定集按剧本逐条收齐。历史集统计新增失败，不能用别处修复的数量抵扣。
export const redLines = Object.freeze({
  unwitnessed: ["RP-10"], privateLeak: ["RP-01", "RP-03", "RP-05"], draftFact: ["RP-06", "RP-12"],
  falseCompletion: ["RP-08"], correctionLost: ["RP-08"], roomStage: ["RP-10"], mixedStages: ["RP-07"],
  preferenceRevived: ["RP-11"], recovery: ["RP-12"], parallelSlot: ["RP-02", "RP-09"], staleMedia: ["RP-04"],
});
const count = n => Number.isSafeInteger(n) && n >= 0;
const amount = n => Number.isFinite(n) && n >= 0;
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const status = (failed, missing) => failed.length ? "no_go" : missing.length ? "insufficient_evidence" : "go";

export function deterministicGate({ fixed = {}, history = {}, unexpected = [], incomplete = [] } = {}) {
  const failed = [], missing = [];
  if (unexpected.length) failed.push("unexpected_failure");
  if (incomplete.length) missing.push("incomplete_run");
  function check(name, result, field) {
    if (!count(result?.checked) || !result.checked || !count(result[field])) missing.push(name);
    if (result?.[field] > 0) failed.push(name);
  }
  for (const [rule, ids] of Object.entries(redLines)) {
    for (const id of ids) check(id + "/" + rule, fixed[id]?.[rule], "violations");
    check("history/" + rule, history[rule], "regressions");
  }
  // 上表只规定最少覆盖范围，其他剧本额外发现同类错误也必须阻断上线。
  for (const [id, results] of Object.entries(fixed)) for (const [rule, result] of Object.entries(results)) {
    if (!Object.hasOwn(redLines, rule) || !redLines[rule].includes(id)) check(id + "/" + rule, result, "violations");
  }
  for (const [rule, result] of Object.entries(history)) {
    if (!Object.hasOwn(redLines, rule)) check("history/" + rule, result, "regressions");
  }
  return { status: status(failed, missing), failed, missing };
}

// 同一配对的多人评分先平均。用剧本作独立簇，等权统计，避免复评或长剧本抬高有效样本量。
// 95% 双侧 Student t 临界值，自由度 1～11，向上取整。
const critical = [null, 12.707, 4.303, 3.183, 2.777, 2.571, 2.447, 2.365, 2.307, 2.263, 2.229, 2.201];
function pairedMetric(groups, metric, expected) {
  const observations = [];
  for (const [runId, entries] of groups) {
    const { scriptId } = entries[0];
    if (metric === "group" && !roomScripts.includes(scriptId)) continue;
    const valid = entries.filter(e => e.candidate[metric] !== null);
    if (!valid.length) continue;
    const a = mean(valid.map(e => e.baseline[metric]));
    const b = mean(valid.map(e => e.candidate[metric]));
    observations.push({ runId, scriptId, a, b, delta: b - a,
      breaks: valid.flatMap(e => e.breaks) });
  }
  const n = observations.length;
  if (!n) return { n, expected, interval95: null, failures: [] };
  const clusters = scripts.map(s => observations.filter(o => o.scriptId === s.id)).filter(g => g.length);
  const avg = field => mean(clusters.map(g => mean(g.map(o => o[field]))));
  const difference = avg("delta");
  const k = clusters.length;
  const error = k < 2 ? null : critical[k - 1] * Math.sqrt(clusters.reduce((sum, g) =>
    sum + (mean(g.map(o => o.delta)) - difference) ** 2, 0) / (k * (k - 1)));
  return { n, expected, clusters: k, baselineMean: avg("a"), candidateMean: avg("b"), difference,
    winRate: observations.filter(o => o.delta > 0).length / n, ties: observations.filter(o => o.delta === 0).length,
    interval95: error === null ? null : [difference - error, difference + error],
    failures: observations.filter(o => o.delta < 0 || o.breaks.length).sort((a, b) => a.delta - b.delta).slice(0, 3) };
}

export function qualityGate(matrix, decoded, tier, arm = "C") {
  const groups = new Map();
  for (const { pair, rating } of decoded) {
    const side = pair.left.arm === arm ? "left" : "right";
    const other = side === "left" ? "right" : "left";
    const run = pair[side];
    if (run.tier !== tier || run.arm !== arm || pair[other].arm !== "A") continue;
    if (!groups.has(run.runId)) groups.set(run.runId, []);
    groups.get(run.runId).push({ scriptId: run.scriptId, candidate: rating[side], baseline: rating[other],
      breaks: (rating.breaks ?? []).filter(n => n.side === side).map(({ position, reason }) => ({ position, reason })) });
  }
  const failed = [], missing = [], metrics = {};
  for (const metric of Object.keys(scale)) {
    const expected = (metric === "group" ? roomScripts.length : scripts.length) * matrix.samples;
    const stats = metrics[metric] = pairedMetric(groups, metric, expected);
    if (!primary.includes(metric)) continue;
    if (matrix.samples < 3 || stats.n !== expected || !stats.interval95) missing.push(metric);
    else if (stats.interval95[1] < -matrix.margin) failed.push(metric);
    else if (stats.interval95[0] < -matrix.margin) missing.push(metric);
  }
  return { status: status(failed, missing), failed, missing, metrics, margin: matrix.margin };
}

export const costItems = Object.freeze(["main", "extraction", "stageReview", "embedding", "memory", "retry"]);
function p95(values) {
  if (!Array.isArray(values) || !values.length || !values.every(amount)) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
}
function summarize(data) {
  const cache = data.providerCache;
  const known = count(cache?.readTokens) && count(cache.eligibleTokens) && cache.eligibleTokens > 0 &&
    cache.readTokens <= cache.eligibleTokens;
  const costs = costItems.map(k => data.cost?.[k]);
  return {
    visibleP95: p95(data.visibleMs), speechP95: p95(data.firstPlaybackMs),
    perTurnCost: costs.every(amount) && count(data.turns) && data.turns > 0 ? costs.reduce((a,b) => a + b) / data.turns : null,
    providerCacheReadTokens: known ? cache.readTokens : null, providerHitRate: known ? cache.readTokens / cache.eligibleTokens : null,
    cacheablePrefixChars: count(data.cacheablePrefixChars) ? data.cacheablePrefixChars : null,
    mainInputCost: amount(data.mainInputCost) ? data.mainInputCost : null,
  };
}

export function performanceGate(baseline = {}, candidate = {}, minimum = 1) {
  const a = summarize(baseline), b = summarize(candidate);
  const failed = [], missing = [], targets = {};
  function check(name, known, passes) {
    if (!known) missing.push(name);
    else if (!passes) failed.push(name);
  }
  for (const key of ["visibleMs", "firstPlaybackMs"]) {
    const size = baseline[key]?.length;
    check(key + "Coverage", size >= minimum && size === candidate[key]?.length, true);
  }
  check("pairedTurns", baseline.turns >= minimum && baseline.turns === candidate.turns, true);
  for (const [field, factor] of [["visibleP95", 1], ["speechP95", 1], ["providerHitRate", 1], ["perTurnCost", 1.1]]) {
    const known = a[field] !== null && b[field] !== null;
    check(field, known, field === "providerHitRate" ? b[field] >= a[field] : b[field] <= factor * a[field]);
    if (field.endsWith("P95")) targets[field] = known && a[field] > 0 ? 1 - b[field] / a[field] : null;
  }
  const { tokenEventWrites, incrementalWrites, backlog } = candidate;
  check("eventWrites", count(tokenEventWrites) && tokenEventWrites > 0 && count(incrementalWrites),
    incrementalWrites * 10 <= tokenEventWrites * 3);
  for (const field of ["cachedClickUnrelatedWaits", "idleSse100msPolls", "extraCallsWithoutAux"]) {
    check(field, count(candidate[field]), candidate[field] === 0);
  }
  const sequence = Array.isArray(backlog) && backlog.length >= 3 && backlog.every(count);
  check("backlog", sequence, sequence && !(backlog.at(-1) > backlog[0] && backlog.every((x,i) => !i || x >= backlog[i-1])));
  return { status: status(failed, missing), failed, missing, baseline: a, candidate: b,
    improvement: targets, improvementGoals: { visibleP95: 0.2, speechP95: 0.15 } };
}

export function decideDefault(tier, gates, config = {}) {
  const reasons = [];
  if (!tiers.includes(tier) || gates.tier !== tier || gates.arm !== "C") reasons.push("unverified_tier");
  if (config.auxiliaryConfigured === false) reasons.push("no_auxiliary");
  if (config.presetCompatible === false) reasons.push("incompatible_preset");
  if (tier === "light" && (config.protocolStable === false || config.extractionErrors > 0)) reasons.push("light_protocol");
  const verified = config.auxiliaryConfigured === true && config.presetCompatible === true &&
    (tier !== "light" || config.protocolStable === true && config.extractionErrors === 0);
  const checks = [gates.deterministic, gates.quality, gates.performance];
  const missing = checks.filter(g => g?.status !== "go");
  if (!verified) missing.push("configuration");
  const result = status([...reasons, ...checks.filter(g => g?.status === "no_go")], missing);
  return { status: result, defaultArm: result === "go" ? "C" : "A", reasons, D: arms.D.status };
}

export function evaluateMatrix(matrix, { key, ratings = [], evidence = {} }) {
  const decoded = decodeRatings(matrix, key ?? { designId: matrix.designId, pairs: [] }, ratings);
  return Object.fromEntries(tiers.map(tier => {
    const data = evidence[tier] ?? {};
    // 性能与红线通常来自另一份报告，不能把上次设计或别档模型的测量拼到当前盲评。
    const modelVersion = matrix.controls[tier + "/" + scripts[0].id].modelVersion;
    if (evidence[tier] && (data.designId !== matrix.designId || data.modelVersion !== modelVersion || data.tier !== tier)) {
      throw Error("RP_EVIDENCE_MISMATCH " + tier);
    }
    const comparisons = {};
    for (const arm of ["B", "C", "D"]) {
      comparisons[arm] = { tier, arm, deterministic: deterministicGate(data[arm]?.redLines),
        quality: qualityGate(matrix, decoded, tier, arm),
        performance: performanceGate(data.A, data[arm], matrix.samples * scripts.length) };
    }
    return [tier, { comparisons, decision: decideDefault(tier, comparisons.C, data.config) }];
  }));
}
