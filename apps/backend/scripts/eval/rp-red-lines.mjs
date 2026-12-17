import { run } from "node:test";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deterministicGate, redLines } from "./rp-gates.mjs";
import { scripts } from "./rp-matrix.mjs";

// 固定剧本之外单独复跑既有历史反例。按文件和用例名前缀核对，改名、跳过或少跑不算通过。
const historical = [
  ["unwitnessed", "experience-disclosure-and-invalidation", "真实封存只投给原见证者"],
  ["privateLeak", "agent-graph-inline-performance", "场记越界保留同分片已发布的安全正文"],
  ["privateLeak", "phone-conversation", "跨渠道核对用同一次模型请求"],
  ["draftFact", "execution-output-delivery", "DL-270 断流只结算已发布台词和地点"],
  ["falseCompletion", "assisted-goal-delivery", "同题意向、提议、应允与行动按本轮真实序号入库"],
  ["correctionLost", "assisted-goal-delivery", "拒绝与撤销保留原话"],
  ["correctionLost", "experience-disclosure-and-invalidation", "同名等向量各自召回，用户改口后只投影新事实"],
  ["roomStage", "room-stage-evidence", "isolated 保留亲历与独立席位"],
  ["mixedStages", "stage-verifier-channels", "等待耗尽后迟到的批准须等当轮完整交付"],
  ["preferenceRevived", "threads-and-preferences", "DL-271 整理、HTTP 来源回查"],
  ["preferenceRevived", "threads-and-preferences", "次日晚间真实唤醒只开放候选工具"],
  ["preferenceRevived", "proactive-shares", "工具在输入中只回 scheduled"],
  ["preferenceRevived", "autonomy-reflection-and-diary", "DL-225 晚间回顾、Layer 4 材料边界"],
  ["recovery", "execution-output-crash-recovery", "独立 Node 24 进程在发布提交前强杀"],
  ["recovery", "execution-output-crash-recovery", "独立 Node 24 进程在发布提交后、SSE 唤醒前强杀"],
  ["recovery", "checkpoint-recovery", "检查点落后于角色库，强退续行按已发布单元分代且不重复交付"],
  ["recovery", "internal-recovery", "恢复 MCP 检查点时区分同名长前缀"],
  ["parallelSlot", "group-rooms", "自动候选不能越过已经受理、正在等输入结束的直聊"],
  ["parallelSlot", "room-interactions", "四人可重复选角且只领一棒"],
  ["staleMedia", "room-streaming-and-cg", "两房异步过场图独立"],
  ["staleMedia", "performance-controller", "冷帧连续推进只提交最后一个目标", "renderer"],
  ["staleMedia", "performance-controller", "首帧等待时更正差分和终态", "renderer"],
  ["staleMedia", "conversation-window-model", "迟到的旧任务快照不会覆盖已完成的过场图", "renderer"],
];
const backend = fileURLToPath(new URL("../../", import.meta.url));

export async function runRedLines() {
  const cases = [...scripts.map(s => [s.id, "rp-phase7-gates", s.id + " "]), ...historical].map(
    ([rule, file, title, side]) => ({ rule, file: file + ".test.ts", title, side, results: [] }));
  const files = new Set(cases.map(c => resolve(backend, c.side === "renderer" ? "../desktop/renderer/tests" : "tests/integration", c.file)));
  const testNamePatterns = cases.map(c => new RegExp("^" + c.title.replace(/[.*+?^$()|[\]\\]/g, "\\$&")));
  const stream = run({ files: [...files], testNamePatterns, concurrency: 4, isolation: "process",
    execArgv: ["--import", "tsx"], cwd: backend });
  const unexpected = [];
  for await (const event of stream) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const { name, file, skip, todo } = event.data;
    const match = cases.find(c => c.file === basename(file ?? "") && name.startsWith(c.title));
    if (match) match.results.push(skip || todo ? "skipped" : event.type === "test:pass" ? "passed" : "failed");
    else if (event.type === "test:fail") unexpected.push(name);
  }
  const fixed = {}, history = {}, incomplete = [];
  for (const [rule, ids] of Object.entries(redLines)) {
    for (const id of ids) {
      const sample = cases.find(c => c.rule === id);
      (fixed[id] ??= {})[rule] = summarize([sample], "violations");
    }
    history[rule] = summarize(cases.filter(c => c.rule === rule), "regressions");
  }
  function summarize(rows, field) {
    const valid = rows.filter(c => c.results.length === 1 && c.results[0] !== "skipped");
    for (const c of rows) if (!valid.includes(c)) incomplete.push(c.title);
    return { checked: valid.length === rows.length ? valid.length : 0, [field]: valid.filter(c => c.results[0] === "failed").length };
  }
  const gate = deterministicGate({ fixed, history, unexpected, incomplete });
  return { gate, fixed, history, incomplete, unexpected, cases };
}
