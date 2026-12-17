import { createHash, randomInt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { standardScripts } from "./rp-standard-scripts.ts";

function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const arms = freeze({
  A: { mode: "inline", contract: "full", extraction: "inline", status: "baseline" },
  B: { mode: "assisted", contract: "light", extraction: "sync", status: "comparison" },
  C: { mode: "deferred", contract: "light", extraction: "async", fieldOverlay: true, status: "candidate" },
  D: { mode: "prose_experiment", contract: "prose", extraction: "sidecar", inferPerformance: true,
    comparisonEvaluation: true, status: "experimental" },
});
export const tiers = freeze(["flagship", "main", "light"]);
export const scripts = freeze(standardScripts);
export const scale = freeze({
  identity: "人物辨识度", prose: "文笔自然度", subtext: "潜台词", initiative: "主动性",
  continuity: "连续性", group: "群聊自然度", immersion: "演出沉浸感", wait: "交互等待",
});
export const primary = freeze(["identity", "prose", "subtext", "initiative"]);
export const roomScripts = freeze(scripts.filter(s => s.cast).map(s => s.id));
const defaults = Object.fromEntries(tiers.map(tier => [tier, "offline-" + tier]));

export function createMatrix({ samples = 3, models = defaults, margin = 0.2, resources = {} } = {}) {
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isFinite(margin) || margin <= 0 || margin > 1 ||
      tiers.some(t => typeof models[t] !== "string" || !models[t].trim())) throw Error("RP_DESIGN_INVALID");
  const controls = {}, cells = [], runs = [];
  for (const tier of tiers) for (const script of scripts) {
    const controlId = tier + "/" + script.id;
    controls[controlId] = {
      card: script.card, authorExamples: script.examples ?? [], initialStage: script.stage ?? "default",
      branches: script.branches ?? [], initialScene: { plot: script.plot, cast: script.cast ?? [], policy: "isolated" },
      originalMessages: script.history ?? [], actions: script.actions,
      modelVersion: models[tier], sampling: { temperature: 0.7, topP: 0.95, maxOutput: 2048 },
      tools: resources.tools ?? [], worldbook: resources.worldbook ?? [], memory: resources.memory ?? [],
      media: resources.media ?? "offline", contextBudget: resources.contextBudget ?? 32000,
      grants: resources.grants ?? [], callConditions: resources.callConditions ?? { retries: 0, resetBetweenRuns: true },
    };
    for (const arm of Object.keys(arms)) {
      const cell = { tier, scriptId: script.id, arm, controlId };
      cells.push(cell);
      for (let sample = 1; sample <= samples; sample++) {
        runs.push({ ...cell, sample, runId: [controlId, sample, arm].join("/") });
      }
    }
  }
  const design = { samples, margin, scale, primary, arms, controls: structuredClone(controls), cells, runs };
  const designId = createHash("sha256").update(JSON.stringify(design)).digest("hex");
  return freeze({ designId, ...design });
}

// 比对实际执行的契约及所有控制项，防止配置回退、错配和缺项被当成有效对照。
export function validateRuns(matrix, records) {
  const byId = new Map();
  const plan = new Map(matrix.runs.map(r => [r.runId, r]));
  for (const record of records) {
    const run = plan.get(record.runId);
    if (!run || byId.has(record.runId)) throw Error("RP_RUN_INVALID");
    if (!isDeepStrictEqual(record.controls, matrix.controls[run.controlId]) ||
        !isDeepStrictEqual(record.armConfig, arms[run.arm])) throw Error("RP_CONTROLS_MISMATCH " + record.runId);
    byId.set(run.runId, record);
  }
  return byId;
}

function visible(record) {
  if (!Array.isArray(record.performance) || !record.performance.length) throw Error("RP_NO_PERFORMANCE");
  return record.performance.map(row => {
    if (typeof row.text !== "string" || !row.text.trim()) throw Error("RP_INVALID_PERFORMANCE");
    // 只复制展示字段的标量，拒绝整份消息、内部 ID、诊断与媒体请求对象。
    const view = { text: row.text };
    for (const key of ["speaker", "channel", "expression", "outfit", "background", "voice"]) {
      if (typeof row[key] === "string") view[key] = row[key];
    }
    for (const key of ["visibleMs", "playMs"]) {
      if (Number.isFinite(row[key]) && row[key] >= 0) view[key] = row[key];
    }
    // 展示字段中混入未清理的协议或分组标签时拒绝出包，由确定性检查另行定位。
    if (Object.values(view).some(value => typeof value === "string" &&
        /<\/?(?:nd-continuity|think(?:ing)?|thought)\b|\[\[\/?nd:|\bArm\s+[ABCD]\b|^\s*[【\[]?[ABCD]\s*组(?:[】\]]|\s|[：:])/iu.test(value))) {
      throw Error("RP_BLIND_CONTAMINATION");
    }
    return view;
  });
}

export function makeBlindPairs(matrix, records) {
  const byId = validateRuns(matrix, records);
  const tasks = [], pairs = [];
  // 同一剧本、档位和采样号内做六种无序配对。缺席的组不补造结果。
  for (const controlId of Object.keys(matrix.controls)) for (let sample = 1; sample <= matrix.samples; sample++) {
    const ids = Object.keys(arms).map(a => [controlId, sample, a].join("/")).filter(id => byId.has(id));
    for (let i = 0; i < ids.length; i++) for (const other of ids.slice(i + 1)) {
      const [left, right] = randomInt(2) ? [ids[i], other] : [other, ids[i]];
      const id = randomUUID();
      const { card, authorExamples, initialScene } = matrix.controls[controlId];
      tasks.push({ id, card, authorExamples, plot: initialScene.plot,
        ...(initialScene.cast.length && { participants: initialScene.cast }),
        left: visible(byId.get(left)), right: visible(byId.get(right)) });
      pairs.push({ id, left, right });
    }
  }
  for (let i = tasks.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [tasks[i], tasks[j]] = [tasks[j], tasks[i]];
  }
  return { packet: { scale, range: [1, 5], tasks }, key: { designId: matrix.designId, pairs } };
}

export function decodeRatings(matrix, key, ratings) {
  if (key.designId !== matrix.designId) throw Error("RP_DESIGN_MISMATCH");
  const runs = new Map(matrix.runs.map(r => [r.runId, r]));
  const pairs = new Map(), seen = new Set();
  for (const { id, left, right } of key.pairs) {
    const a = runs.get(left), b = runs.get(right);
    const pair = [left, right].sort().join("|");
    if (!id || pairs.has(id) || seen.has(pair) || !a || !b || a.arm === b.arm ||
        a.controlId !== b.controlId || a.sample !== b.sample) throw Error("RP_PAIR_INVALID");
    seen.add(pair);
    pairs.set(id, { left: a, right: b });
  }
  const reviewed = new Set();
  return ratings.map(r => {
    const pair = pairs.get(r.id);
    const review = JSON.stringify([r.id, r.reviewer]);
    if (!pair || typeof r.reviewer !== "string" || !r.reviewer.trim() || reviewed.has(review)) throw Error("RP_RATING_INVALID");
    reviewed.add(review);
    const notes = r.breaks ?? [];
    if (!Array.isArray(notes) || notes.some(n => !["left", "right"].includes(n.side) ||
        typeof n.position !== "string" || !n.position.trim() || typeof n.reason !== "string" || !n.reason.trim())) {
      throw Error("RP_BREAK_INVALID");
    }
    for (const side of ["left", "right"]) for (const metric of Object.keys(scale)) {
      const value = r[side]?.[metric];
      if (metric === "group" && !roomScripts.includes(pair.left.scriptId) && value === null) continue;
      if (!Number.isInteger(value) || value < 1 || value > 5) throw Error("RP_SCORE_INVALID");
    }
    if ((r.left.group === null) !== (r.right.group === null)) throw Error("RP_SCORE_UNPAIRED");
    return { pair, rating: structuredClone(r) };
  });
}
