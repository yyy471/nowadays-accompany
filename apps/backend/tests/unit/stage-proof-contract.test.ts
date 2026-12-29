import assert from "node:assert/strict";
import test from "node:test";
import { minimumStageEvents } from "../../src/domain/stage-evidence-contract.js";
import { modelServiceConfigSchema } from "../../src/domain/model.js";
import type { ResolvedModelBinding } from "../../src/application/resources/model-binding-resolver.js";
import type { StageEvidenceMessage, StageEvidenceRule } from "../../src/application/conversation/roleplay/stages/evidence.js";
import { buildVerificationRequest } from "../../src/application/conversation/roleplay/stages/review-request.js";
import {
  verifyStageProof, type ProofDiagnostic, type StageProofScope,
} from "../../src/application/conversation/roleplay/stages/verification.js";
import { stageCriteria, stageSourceRanges } from "../../src/application/conversation/roleplay/stages/verification-contract.js";
import { evidenceQuote, proofOf } from "../fixtures/stage-proof.js";

const binding: ResolvedModelBinding = {
  capability: "chat_model", modelName: "gemini-3.8-flash", resourceId: "offline",
  config: modelServiceConfigSchema.parse({ protocol: "google-gemini", baseUrl: "http://offline.invalid" }),
};
const edge: StageEvidenceRule = {
  ruleId: "rule-1", trigger: "两人共同完成两次图纸校对，逐渐建立信任", toStageId: "b", targetTitle: "协作",
};
function message(sequence: number, content: string, role = false): StageEvidenceMessage {
  return { sequence, message_id: "m" + sequence, round_key: "r" + Math.ceil(sequence / 2),
    created_at: "2026-12-18T00:00:00Z", sender: role ? "assistant" : "user",
    status: role ? "completed" : "received", channel: "scene", content };
}
function evaluate(r: StageEvidenceRule, rows: StageEvidenceMessage[], proof: unknown, patch?: Partial<StageProofScope>) {
  const trace: ProofDiagnostic = { modelApproved: null, modelRuleId: null, proposedEvidenceSequences: [],
    hostSupported: null, rejectionCode: null };
  const result = verifyStageProof(JSON.stringify(proof), {
    rules: [r], messages: rows, freshAfterSequence: 0, stageEnteredAfterSequence: 0,
    anchorSequence: rows.at(-1)!.sequence, receipts: [], ...patch,
  }, trace);
  return { decision: result?.approved, code: trace.rejectionCode, trace };
}

test("职业协作条件按原文逐项绑定，不能用同事件中无关的回复冒充另一项角色决定", () => {
  const rows = [message(1, "我把第一张图核完了。"), message(2, "*她签了第一页。*", true),
    message(3, "第二页我也和你核对完了。"), message(4, "*她在第二页签字。*“以后交给你，我放心。”", true)];
  const proof = proofOf(edge.trigger, [
    [evidenceQuote(1, "我把第一张图核完了。", "user"), evidenceQuote(2, "她签了第一页。", "role")],
    [evidenceQuote(3, "第二页我也和你核对完了。", "user"), evidenceQuote(4, "她在第二页签字。", "role")],
  ]);
  proof.criteriaChecks = [
    { criterion: "两人共同完成两次图纸校对", requiredActors: ["user", "role"], satisfied: true },
    { criterion: "逐渐建立信任", requiredActors: ["role"], satisfied: true },
  ];
  assert.equal(evaluate(edge, rows, proof).code, "ACTOR_MISMATCH");
  const answer = { ...evidenceQuote(4, "以后交给你，我放心。", "role"), criterionIndexes: [1] };
  proof.events[1]!.evidence.push(answer);
  assert.equal(evaluate(edge, rows, proof).decision, true);
  proof.criteriaChecks.pop();
  assert.equal(evaluate(edge, rows, proof).code, "CRITERION_MISMATCH");
  assert.equal(evaluate(edge, rows, { approved: true, ruleId: edge.ruleId, evidenceSequences: [1, 2, 3, 4] }).decision, undefined);
});

test("共同条件各自验齐参与人，分开负责的步骤可以分别计数", () => {
  const rows = [message(1, "我装好了第一箱。"), message(2, "*她封好了第一箱。*", true),
    message(3, "我装好了第二箱。"), message(4, "*她封好了第二箱。*", true)];
  const [a, b, c, d] = rows.map(m => evidenceQuote(m.sequence, m.content.replaceAll("*", ""),
    m.sender === "user" ? "user" : "role"));
  const shared = { ...edge, trigger: "双方共同打包两箱", minimumDistinctEvents: 2 };
  const split = proofOf(shared.trigger, [[a!], [b!]]);
  assert.equal(evaluate(shared, rows, split).code, "ACTOR_MISMATCH");
  assert.equal(evaluate({ ...edge, trigger: shared.trigger }, rows, split).code, "ACTOR_MISMATCH");
  assert.equal(evaluate(shared, rows, proofOf(shared.trigger, [[a!, b!], [c!, d!]])).decision, true);

  const both = { ...shared, actorScope: "mutual" as const, trigger: "共同打包甲箱，共同打包乙箱" };
  const events = proofOf(both.trigger, [[a!, { ...b!, criterionIndexes: [1] }], [{ ...c!, criterionIndexes: [1] }, d!]]);
  events.criteriaChecks = both.trigger.split("，").map(criterion => ({
    criterion, requiredActors: ["user", "role"], satisfied: true,
  }));
  assert.equal(evaluate(both, rows, events).code, "ACTOR_MISMATCH");
  events.events[0]!.evidence[1] = b!;
  events.events[1]!.evidence[1] = { ...d!, criterionIndexes: [1] };
  assert.equal(evaluate(both, rows, events).decision, true);

  const separate = { ...shared, trigger: "用户装箱，角色封箱" };
  const steps = proofOf(separate.trigger, [[a!], [{ ...b!, criterionIndexes: [1] }]]);
  steps.criteriaChecks = [
    { criterion: "用户装箱", requiredActors: ["user"], satisfied: true },
    { criterion: "角色封箱", requiredActors: ["role"], satisfied: true },
  ];
  assert.equal(evaluate(separate, rows, steps).decision, true);
  const ids = stageCriteria(separate);
  steps.criteriaChecks.forEach((check, i) => {
    check.criterionId = ids[i]!.criterionId;
    check.criterion = "  " + check.criterion + "； ";
  });
  assert.equal(evaluate(separate, rows, steps).decision, true);
  steps.criteriaChecks[1]!.criterionId = ids[0]!.criterionId;
  assert.equal(evaluate(separate, rows, steps).code, "CRITERION_MISMATCH");
});

test("表态也须互斥，旧表态附加最新背景、跨阶段重复和待答正证均不计", () => {
  const rule = { ...edge, actorScope: "role" as const, trigger: "角色两次明示立场", minimumDistinctEvents: 2 };
  const rows = [message(1, "“我同意。”", true), message(2, "“我也赞成第二项。”", true), message(3, "天色暗了。")];
  const first = evidenceQuote(1, "我同意", "role");
  const second = evidenceQuote(2, "我也赞成第二项", "role");
  const extra = { ...evidenceQuote(3, "天色暗了。", "user"), purpose: "background" as const };
  assert.equal(evaluate(rule, rows, proofOf(rule.trigger, [[first], [first, extra]])).code, "EVIDENCE_OVERLAP");
  const valid = proofOf(rule.trigger, [[first], [second, extra]]);
  assert.equal(evaluate(rule, rows, valid).decision, true);
  assert.equal(evaluate(rule, rows, valid, { freshAfterSequence: 2 }).code, "STALE_EVIDENCE");
  assert.equal(evaluate(rule, rows, valid, { stageEnteredAfterSequence: 1 }).code, "STALE_EVIDENCE");
  assert.equal(evaluate(rule, rows, valid, { anchorSequence: 1 }).code, "INVALID_EVIDENCE_SEQUENCE");
});

test("同条现场消息可证明两件事，重叠区间、歧义重复、未展示引文和复述均不得凑数", () => {
  const rule = { ...edge, actorScope: "user" as const, trigger: "用户拆除两处警报", evidenceMode: "progressive" as const };
  const rows = [message(1, "我拆掉了东门的警报。随后我拆掉了西门的警报。")];
  const east = evidenceQuote(1, "我拆掉了东门的警报", "user");
  const west = evidenceQuote(1, "我拆掉了西门的警报", "user");
  const check = (text: string) => evaluate(rule, rows, proofOf(rule.trigger, [[east], [{ ...west, quote: text }]]));
  assert.equal(check(west.quote).decision, true);
  assert.equal(check("东门的警报").code, "EVIDENCE_OVERLAP");
  assert.equal(check("我拆掉了").code, "AMBIGUOUS_QUOTE");
  const ranges = stageSourceRanges(rows[0]!);
  const targeted = (sourceRangeId: string) => evaluate(rule, rows, proofOf(rule.trigger,
    [[east], [{ ...west, quote: "我拆掉了", sourceRangeId }]]));
  assert.equal(targeted(ranges[1]!.sourceRangeId).decision, true);
  assert.equal(targeted(ranges[0]!.sourceRangeId).code, "EVIDENCE_OVERLAP");
  assert.equal(targeted("other@1:0-3").code, "QUOTE_MISMATCH");
  const emoji = message(7, "🌿。我同意。");
  assert.equal(stageSourceRanges(emoji)[1]!.sourceRangeId, "m7@7:3-7");
  assert.equal(check("我拆掉了南门的警报").code, "QUOTE_MISMATCH");
  const proof = proofOf(rule.trigger, [[east], [west]]);
  proof.events[1]!.relationToPrior = "retelling";
  assert.equal(evaluate(rule, rows, proof).code, "INSUFFICIENT_EVENTS");
  rows[0]!.visibleRanges = [[0, 10]];
  assert.equal(check(west.quote).code, "QUOTE_MISMATCH");
  assert.equal(minimumStageEvents({ ...rule, minimumDistinctEvents: 1 }), 1);
});

test("英文、第三人现场和指定渠道按引文来源核验，省略限定语不能把转述变成事实", () => {
  const rule = { ...edge, trigger: "The inspector signs in person." };
  const row = message(1, "The inspector signed in front of me.");
  const proof = proofOf(rule.trigger, [[evidenceQuote(1, row.content, "third_party")]]);
  assert.equal(evaluate(rule, [row], proof).decision, true);
  assert.equal(evaluate(rule, [{ ...row, channel: "phone" }], proof).decision, false);
  const action = { ...edge, trigger: "用户签字", actorScope: "user" as const };
  const clipped = proofOf(action.trigger, [[evidenceQuote(1, "我签字", "user")]]);
  for (const text of ["如果获准，我签字。", "听说我签字了。", "我签字了吗？", "我签字了。这句话撤回。"]) {
    assert.equal(evaluate(action, [message(1, text)], clipped).decision, false, text);
  }
  assert.equal(evaluate(action, [message(1, "我签字了。", true)], clipped).code, "ACTOR_MISMATCH");
});

function reviewInput(rules: StageEvidenceRule[], rounds: StageEvidenceMessage[][]) {
  return { fromStage: { stageId: "a", title: "出发", order: 1, profile: "待命", transitions: rules, examples: [] },
    anchorSequence: rounds.at(-1)!.at(-1)!.sequence, proposal: null, stageEnteredAfterSequence: 0, freshAfterSequence: 0,
    rules, earlierRounds: rounds.slice(0, -6), earlierAnchorId: "none", recentRounds: rounds.slice(-6),
    corrections: [], receipts: [], guardrails: [], sceneLedgerContext: "", sceneDiffSummary: "" };
}

test("1 至 16 件双主体证据可选可审，诊断上限不能遮住第十七条以后的非法引用", () => {
  for (let n = 1; n <= 16; n++) {
    const rule = { ...edge, actorScope: "mutual" as const, minimumDistinctEvents: n, trigger: "两人共同校对图纸" };
    const rounds = Array.from({ length: n }, (_, i) =>
      [message(2*i+1, "我核对了图纸第" + (i+1) + "页。"), message(2*i+2, "我签了图纸第" + (i+1) + "页。", true)]);
    const built = buildVerificationRequest(binding, reviewInput([rule], rounds), new AbortController().signal);
    assert.ok(built);
    const proof = proofOf(rule.trigger, rounds.map(rows => rows.map(row =>
      evidenceQuote(row.sequence, row.content, row.sender === "user" ? "user" : "role"))));
    const result = evaluate(rule, built.messages, proof);
    assert.equal(result.decision, true, "门槛 " + n + " 原因 " + result.code);
    assert.equal(result.trace.proposedEvidenceSequences.length, 2 * n);
    if (n !== 16) continue;
    assert.ok(built.request.maxOutputTokens! >= 3_700);
    assert.equal(evaluate(rule, built.messages, proof, { anchorSequence: 31 }).code, "INVALID_EVIDENCE_SEQUENCE");
    proof.events.at(-1)!.evidence[1]!.sequence = 999;
    assert.equal(evaluate(rule, built.messages, proof).code, "INVALID_EVIDENCE_SEQUENCE");
  }
});

test("16 件事装不下时保留同批普通规则，所有规则都无法容纳才整批止损", () => {
  const heavy = { ...edge, minimumDistinctEvents: 16 };
  const light = { ...edge, ruleId: "rule-2", trigger: "完成第一份图纸" };
  const small = { ...binding, config: { ...binding.config, maxOutputTokens: 480 } };
  const build = (rules: StageEvidenceRule[]) => buildVerificationRequest(small, reviewInput(rules,
    [[message(1, "我已经完成第一份图纸。")]]), new AbortController().signal);
  assert.equal(build([heavy]), null);
  const result = build([heavy, light]);
  assert.deepEqual(result?.skipped, [heavy.ruleId]);
  assert.deepEqual(result?.rules, [light]);
  assert.doesNotMatch(result!.request.messages[0]!.content, /rule-1/);
});

test("逐条件核对原始主语，双人同场、重排说话人或引号不能替代本人举证", () => {
  const rule = { ...edge, trigger: "用户签署委托书，角色接收委托书。", actorScope: "mutual" as const };
  const rows = [message(1, "我接收了委托书。"), message(2, "我签署了委托书。", true)];
  const proof = proofOf(rule.trigger, [[{ ...evidenceQuote(1, rows[0]!.content, "user"), criterionIndexes: [1] },
    evidenceQuote(2, rows[1]!.content, "role")]]);
  proof.criteriaChecks = [
    { criterion: "用户签署委托书，", requiredActors: ["role"], satisfied: true },
    { criterion: "角色接收委托书。", requiredActors: ["user"], satisfied: true },
  ];
  assert.equal(evaluate(rule, rows, proof).code, "ACTOR_MISMATCH");
  const single = { ...edge, trigger: "角色同意加入。" };
  const claim = proofOf("“角色同意加入。”", [[evidenceQuote(1, "你同意加入", "user")]]);
  assert.equal(evaluate(single, [message(1, "你同意加入。")], claim).code, "ACTOR_MISMATCH");
  const statement = proofOf(single.trigger, [[evidenceQuote(1, "我同意加入", "role")]]);
  for (const [speaker, expected] of [["本人甲", true], ["旁人乙", false]] as const) {
    const row = message(1, speaker + "：“我同意加入。”", true);
    assert.equal(evaluate(single, [row], statement, { roleName: "本人甲" }).decision, expected);
  }
});

test("预算或召回筛去的另一分支只能防止错用，不能由模型越权选择", () => {
  const a = { ...edge, trigger: "用户交出蓝色信物" };
  const b = { ...edge, ruleId: "rule-2", trigger: "用户交出红色信物" };
  const rows = [message(1, "我交出红色信物。")];
  const proof = proofOf(a.trigger, [[evidenceQuote(1, rows[0]!.content, "user")]]);
  const options = { alternatives: [a, b] };
  assert.equal(evaluate(a, rows, proof, options).code, "BRANCH_MISMATCH");
  assert.equal(evaluate(a, rows, { ...proof, ruleId: b.ruleId }, options).code, "INVALID_PROOF");
});

test("不能拆开条件里的主语、拉丁词或数字，不能连同旁人的发言整段转嫁", () => {
  for (const [trigger, a, b] of [["角色同意加入。", "角", "色同意加入"],
    ["The character agrees to join.", "The char", "acter agrees to join."],
    ["用户跑了1.5公里", "用户跑了1", "5公里"]] as const) {
    const claim = proofOf(trigger, [[{ ...evidenceQuote(1, "你同意加入", "user"), criterionIndexes: [0, 1] }]]);
    claim.criteriaChecks = [a, b].map(criterion => ({ criterion, satisfied: true, requiredActors: ["user"] }));
    assert.equal(evaluate({ ...edge, trigger }, [message(1, "你同意加入。")], claim).code, "CRITERION_MISMATCH");
  }
  const rule = { ...edge, trigger: "角色签署协议。" };
  for (const content of ["本人甲：“天气不错。”\n发言人乙：“我签署了协议。”", "本人甲：“我回忆当年，我签署了协议。”"]) {
    assert.equal(evaluate(rule, [message(1, content, true)], proofOf(rule.trigger,
      [[evidenceQuote(1, content, "role")]]), { roleName: "本人甲" }).code, "HOST_UNSUPPORTED");
  }
});

test("多事件不能跳过中间撤销，也不能跨事件借用另一位当事人", () => {
  const rule = { ...edge, trigger: "用户签署两份合同。", minimumDistinctEvents: 2, actorScope: "user" as const };
  const rows = [message(1, "我签署了甲合同。"), message(3, "我撤回甲合同。"), message(5, "我签署了乙合同。")];
  const proof = proofOf(rule.trigger, [[evidenceQuote(1, rows[0]!.content, "user")],
    [evidenceQuote(5, rows[2]!.content, "user")]]);
  assert.equal(evaluate(rule, rows, proof).code, "UNRESOLVED_CONTRADICTION");
  rows[1]!.content = "我撤回丙合同。";
  assert.equal(evaluate(rule, rows, proof).decision, true);
  const mutual = { ...rule, actorScope: "mutual" as const };
  rows.push(message(6, "我也签了乙合同。", true));
  proof.criteriaChecks[0]!.requiredActors = ["user", "role"];
  proof.events[1]!.evidence.push(evidenceQuote(6, rows[3]!.content, "role"));
  assert.equal(evaluate(mutual, rows, proof).code, "ACTOR_MISMATCH");
});

test("事件区别须有实际内容，单字占位和纯标点不得计数", () => {
  for (const basis of [" ? ", "……", " 甲 "]) {
    const proof = proofOf("用户决定行程", [[evidenceQuote(1, "我选定了路线", "user")]]);
    proof.events[0]!.distinctBasis = basis;
    assert.equal(evaluate({ ...edge, trigger: "用户决定行程" }, [message(1, "我选定了路线。")], proof).code, "INVALID_PROOF");
  }
});

test("事件归属按已发布片段判定，动作的收尾冒号不把前段变成转述", () => {
  const rule = { ...edge, trigger: "角色走到发言席。", actorScope: "role" as const };
  const judge = (s: string, q = "走到发言席") => evaluate(rule, [message(1, s, true)],
    proofOf(rule.trigger, [[evidenceQuote(1, q, "role")]]));
  assert.equal(judge("*她没接名牌，而是起身走到发言席：*\n“我来讲。”").decision, true);
  assert.equal(judge("*她起身走到发言席:*「我来讲。」").decision, true);
  for (const text of ["*她听说旁人走到发言席：*“谁？怎么回事？”", "*她并未走到发言席：*“我不去。”",
    "*如果她走到发言席：*“你会做什么？”", "*她念出原话：我走到发言席：*“就是这样。”",
    "*她看见你走到发言席：*“好。”"]) assert.notEqual(judge(text).decision, true, text);
});

test("已发出的询问与询问内容分开，内嵌疑问不代替结果或授权", () => {
  const ask = "我问了馆长能不能开放阅览室";
  const judge = (content: string, q: string, trigger = "用户向馆方询问开放安排。") =>
    evaluate({ ...edge, trigger, actorScope: "user" }, [message(1, content)],
      proofOf(trigger, [[evidenceQuote(1, q, "user")]]));
  assert.equal(judge(ask + "。", "我问了馆长").decision, true);
  assert.equal(judge("排到我了，" + ask + "，她摇头。", ask).decision, true);
  assert.notEqual(judge(ask + "。", "开放阅览室", "用户开放阅览室。").decision, true);
  assert.notEqual(judge(ask + "。", ask, "用户开放阅览室。").decision, true);
  for (const text of ["听说" + ask + "。", "假如" + ask + "，你会来吗？", "如果还有时间，" + ask + "。", "别人说：“" + ask + "。”",
    "我没有问了馆长能不能开放阅览室。", "我打算问了馆长能不能开放阅览室。", ask + "？", ask + "。刚才是开玩笑。"]) {
    assert.notEqual(judge(text, "问了馆长").decision, true, text);
  }
});

test("声明需要外部执行结果时，角色复述、背景和未计入的回执均不能替代本次直接正证", () => {
  const rule = { ...edge, trigger: "指定操作已完成。" };
  const rows = [message(1, "请按约定操作。"), message(2, "“操作已完成。”", true)];
  const speech = evidenceQuote(2, "操作已完成。", "role");
  const receipt = { id: "confirmed-2", anchorSequence: 2, tool: "external", value: "指定操作已完成。" };
  const proof = { ...proofOf(rule.trigger, [[speech]]), requiresReceipt: true };
  const direct = { ...evidenceQuote(2, receipt.value, "environment"), receiptId: receipt.id };
  const withReceipt = { receipts: [receipt] };
  assert.equal(evaluate(rule, rows, proof).code, "RECEIPT_REQUIRED");
  assert.equal(evaluate(rule, rows, proof, withReceipt).code, "RECEIPT_REQUIRED");
  assert.equal(evaluate(rule, rows, { ...proof, requiresReceipt: false }).decision, true);
  assert.equal(evaluate(rule, rows, { ...proof, requiresReceipt: "false" }).code, "INVALID_PROOF");
  const confirmed = { ...proofOf(rule.trigger, [[direct]]), requiresReceipt: true };
  assert.equal(evaluate(rule, rows, confirmed, withReceipt).decision, true);
  assert.equal(evaluate(rule, rows, confirmed).code, "INVALID_EVIDENCE_SEQUENCE");
  const discarded = { ...confirmed.events[0]!, relationToPrior: "continuation" };
  assert.equal(evaluate(rule, rows, { ...proof, events: [...proof.events, discarded] }, withReceipt).code, "RECEIPT_REQUIRED");
  proof.events[0]!.evidence.push({ ...direct, purpose: "background" });
  assert.equal(evaluate(rule, rows, proof, withReceipt).code, "RECEIPT_REQUIRED");
  const material = { ...reviewInput([rule], [rows]), sceneLedgerContext: "已完成的推断", sceneDiffSummary: "记录了操作" };
  const build = (receipts: typeof receipt[]) =>
    buildVerificationRequest(binding, { ...material, receipts }, new AbortController().signal)!.request;
  const absent = build([]);
  assert.match(absent.system, /requiresReceipt/u);
  assert.match(absent.messages[0]!.content, /没有已确认的工具回执/u);
  assert.match(absent.messages[0]!.content,
    /当前阶段定位.*待命.*候选规则.*不提供独立见证.*已完成的推断.*记录了操作.*近期真实对话上下文/su);
  const available = build([receipt]);
  assert.doesNotMatch(available.messages[0]!.content, /没有已确认的工具回执/u);
  assert.match(available.messages[0]!.content, /confirmed-2/u);
});

test("同一事件中说给对方听的回复可以证明互动，不能凭角色说出第二人称证明用户行为", () => {
  const rule = { ...edge, trigger: "双方开始互相开玩笑。", actorScope: "mutual" as const };
  const line = "你可真会挑座位。";
  const action = "我向角落的空位招了招手。";
  const rows = [message(1, action), message(2, "“" + line + "”", true)];
  const first = evidenceQuote(1, action, "user");
  const answer = evidenceQuote(2, line, "role");
  const proof = proofOf(rule.trigger, [[first, answer]]);
  assert.equal(evaluate(rule, rows, proof).decision, true);
  for (const text of ["*" + line + "*", "客人：“" + line + "”", "“假如" + line + "”"]) {
    assert.equal(evaluate(rule, [rows[0]!, message(2, text, true)], proof, { roleName: "当班人" }).code,
      "HOST_UNSUPPORTED", text);
  }
  const claim = { ...answer, purpose: "direct_action" as const };
  assert.equal(evaluate(rule, rows, proofOf(rule.trigger, [[first, claim]])).code, "HOST_UNSUPPORTED");
  const own = { ...edge, trigger: "角色主动让座。" };
  assert.equal(evaluate(own, rows, proofOf(own.trigger, [[answer]])).code, "HOST_UNSUPPORTED");
  const missing = { ...first, purpose: "background" as const };
  assert.equal(evaluate(rule, rows, proofOf(rule.trigger, [[missing, answer]])).decision, false);
  const reversed = [message(1, "“" + line + "”", true), message(2, action)];
  assert.equal(evaluate(rule, reversed, proofOf(rule.trigger,
    [[{ ...first, sequence: 2 }, { ...answer, sequence: 1 }]])).decision, false);
});

test("作者只要求角色分别表态时可一赞一拒，方向明确时不能拿拒绝充当同意", () => {
  for (const [first, second, neutral, positive] of [
    ["我同意北案。", "我拒绝南案。", "角色就两个不同方案分别表态", "角色就两个不同方案分别表态同意"],
    ["I accept the arch.", "I decline the pier.", "The character replies to both plans", "The character agrees to both plans"],
  ] as const) {
    const rows = [message(1, '"' + first + '"', true), message(2, '"' + second + '"', true)];
    const check = (trigger: string) => evaluate({ ...edge, actorScope: "role", minimumDistinctEvents: 2, trigger },
      rows, proofOf(trigger, [[evidenceQuote(1, first, "role")], [evidenceQuote(2, second, "role")]]));
    assert.equal(check(neutral).decision, true, neutral);
    assert.equal(check(positive).code, "HOST_UNSUPPORTED", positive);
  }
});

test("原文定位兼容直引号，旁白署名的配角不能冒充本人，角色与无主语引导语仍可用", () => {
  const rule = { ...edge, actorScope: "role" as const, trigger: "角色接受改用陶瓦" };
  const check = (content: string, quote = "我接受改用陶瓦。") => evaluate(rule, [message(1, content, true)],
    proofOf(rule.trigger, [[evidenceQuote(1, quote, "role")]]), { roleName: "宁遥" });
  for (const cue of ["宁遥开口道", "我说", "她别过脸去", "轻声说", "接着说"]) {
    assert.equal(check("*" + cue + "：*“我接受改用陶瓦。”").decision, true, cue);
  }
  for (const cue of ["值班员说", "楼月开口道", "宁遥的同事答", "她的上司说"]) {
    assert.equal(check("*" + cue + "：*“我接受改用陶瓦。”").code, "HOST_UNSUPPORTED", cue);
  }
  for (const body of ["*楼月说，*“我接受改用陶瓦。”", "“我接受改用陶瓦。”*楼月说。*",
    "“我接受改用陶瓦。之后施工时就有新的安排，不用再另外铺别的材料。”*楼月说。*"]) {
    assert.equal(check(body).code, "HOST_UNSUPPORTED", body);
    assert.equal(check(body.replace("楼月", "宁遥")).decision, true, body);
  }
  assert.equal(check("“我接受改用陶瓦。”*楼月说：*“我还有话要补充。”").decision, true);
  assert.equal(check("*楼月说：*“我接受改用陶瓦。”*宁遥说：*“再考虑。”").code, "HOST_UNSUPPORTED");
  for (const intro of ["他放下杯子，声音很轻", "站定，朝屋里低声问", "语调轻快", "轻声", "她偏了偏头，吐字清晰缓慢", "他握住扶手，神色不容分说"]) {
    assert.equal(check("*" + intro + "：*“我接受改用陶瓦。”").decision, true, intro);
  }
  for (const intro of ["北区值班负责人说", "北区值班负责人", "她转过了身，主管说"]) {
    assert.equal(check("*" + intro + "：*“我接受改用陶瓦。”").code, "HOST_UNSUPPORTED", intro);
  }
  const line = "I agree to use clay tiles.";
  assert.equal(check('"' + line + '"', line).decision, true);
  assert.equal(check('“' + line + '”', line).decision, true);
  assert.equal(check('*Ari said:* "' + line + '"', line).code, "HOST_UNSUPPORTED");
  assert.equal(check('"' + line + '" *Ari said.*', line).code, "HOST_UNSUPPORTED");
  assert.equal(check('*Ari said,* "' + line + '"', line).code, "HOST_UNSUPPORTED");
  assert.equal(check('“' + line + '”', '"' + line + '"').decision, false);
});

test("当事人在同段或之后撤回自己的表态，截去后句不能通过，撤回后新的决定仍可举证", () => {
  const trigger = "角色接受北案";
  const rule = { ...edge, actorScope: "role" as const, trigger };
  const quote = "我接受北案";
  const proof = proofOf(trigger, [[evidenceQuote(1, quote, "role")]]);
  const correction = "刚才那句话我撤回";
  for (const separator of ["。", "，", "；", "。”\n“"]) {
    assert.equal(evaluate(rule, [message(1, "“" + quote + separator + correction + "。”", true)], proof).code,
      "HOST_UNSUPPORTED", separator);
  }
  const prior = message(1, quote + "。", true);
  assert.equal(evaluate(rule, [prior, message(2, correction + "。", true)], proof).code, "UNRESOLVED_CONTRADICTION");
  assert.equal(evaluate(rule, [message(1, "“" + correction + "，" + quote + "。”", true)], proof).decision, true);
  assert.equal(evaluate(rule, [prior, message(2, "*同事说：*“" + correction + "。”", true)], proof).decision, true);
  const permission = "用户接受北案";
  assert.equal(evaluate({ ...edge, actorScope: "user", trigger: permission },
    [message(1, quote), message(2, correction, true)],
    proofOf(permission, [[evidenceQuote(1, quote, "user")]])).decision, true);
});

test("两次计数之间明确宣告上一件作废，后来的真事件不能补足门槛", () => {
  const trigger = "用户分两次提交申请";
  const check = (middle: string) => evaluate({ ...edge, actorScope: "user", trigger, minimumDistinctEvents: 2 }, [
    message(1, "我提交了甲案。"), message(2, middle), message(3, "我提交了乙案。"),
  ], proofOf(trigger, [[evidenceQuote(1, "我提交了甲案。", "user")], [evidenceQuote(3, "我提交了乙案。", "user")]]));
  assert.equal(check("刚才那件事作废。").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("食堂的饭票作废了。").decision, true);
});

test("撤回基于实际说话顺序，不能跳过未引用的句子、跨人作废或把更正后的新决定一并抹掉", () => {
  const trigger = "角色分别就两项议题表态。";
  const rule = { ...edge, actorScope: "role" as const, trigger, minimumDistinctEvents: 2 };
  const check = (before: string, later?: string) => {
    const rows = [message(1, before, true)];
    if (later) rows.push(message(2, later, true));
    return evaluate(rule, rows, proofOf(trigger, [[evidenceQuote(1, "我赞成北案", "role")],
      [evidenceQuote(rows.length, "我反对南案", "role")]]), { roleName: "沈林" });
  };
  const a = "我赞成北案。", b = "我反对南案。";
  const aside = "我赞成西案。上一句作废。";
  assert.equal(check(a + aside + b).decision, true);
  assert.equal(check(a, aside + b).decision, true);
  assert.equal(check(a + "我赞成西案。我撤回刚才的话，当我没说。" + b).decision, true);
  assert.equal(check(a + "上一句作废。" + b).code, "HOST_UNSUPPORTED");
  assert.equal(check("我赞成北案，原因另说。上一句作废。" + b).code, "HOST_UNSUPPORTED");
  assert.equal(check(a, b + "我撤回刚才的话。").code, "HOST_UNSUPPORTED");
  assert.equal(check(a, b + "前面的事全撤回。").decision, false);
  assert.equal(check(a, "*沈林答道：*“" + b + "”").decision, true);
  for (const label of ["谷音", "谷音表示", "谷音答道"]) {
    assert.equal(check(a, "*" + label + "：*“" + b + "”").code, "HOST_UNSUPPORTED");
  }
  assert.equal(check(a, "*谷音表示：*“我撤回。”*沈林答道：*“" + b + "”").decision, true);
  assert.equal(check(a, "*谷音说，*“我撤回刚才的话。”*沈林答道：*“" + b + "”").decision, true);
});

test("用户插话和撤回只作用于相应的句子，跨轮不能用更早的本人动作凑数", () => {
  const trigger = "用户提交两份提案。";
  const check = (change: string) => evaluate({ ...edge, actorScope: "user", trigger, minimumDistinctEvents: 2 },
    [message(1, "我提交北案。"), message(2, "收到。", true), message(3, change + "我提交南案。")],
    proofOf(trigger, [[evidenceQuote(1, "我提交北案", "user")], [evidenceQuote(3, "我提交南案", "user")]]));
  assert.equal(check("我要回家了。上一句作废。").decision, true);
  assert.equal(check("之前那件事作废。").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("我撤回刚才的提案。").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("我撤回午餐安排。").decision, true);
});

test("明确要求单一立场时检查直接相反的声明，不推断只要求答复时的态度", () => {
  const check = (trigger: string, line: string) => evaluate({ ...edge, trigger, actorScope: "role" },
    [message(1, line, true)], proofOf(trigger, [[evidenceQuote(1, line, "role")]]));
  assert.equal(check("角色同意提案", "我反对提案。").code, "HOST_UNSUPPORTED");
  assert.equal(check("角色同意提案", "我坚决反对提案。").code, "HOST_UNSUPPORTED");
  assert.equal(check("角色反对提案", "我同意提案。").code, "HOST_UNSUPPORTED");
  assert.equal(check("角色回答提案", "我反对提案。").decision, true);
  assert.equal(check("The character opposes the plan", "I agree to the plan.").code, "HOST_UNSUPPORTED");
  assert.equal(check("The character agrees to the plan", "I disagree.").code, "HOST_UNSUPPORTED");
});

test("点名更正按本人和原文对象核查，位置在第二件事之前或之后都有效", () => {
  const trigger = "用户提交两份申请。";
  const rule = { ...edge, actorScope: "user" as const, trigger, minimumDistinctEvents: 2 };
  function check(text: string, trailing: boolean) {
    const rows = [message(1, "我提交北区申请，我提交东区申请。"), message(2, "好。", true),
      message(3, (trailing ? "" : text) + "我提交西区申请。")];
    if (trailing) rows.push(message(4, text));
    return evaluate(rule, rows, proofOf(trigger, [[evidenceQuote(1, "我提交北区申请", "user")],
      [evidenceQuote(3, "我提交西区申请", "user")]]));
  }
  for (const after of [true, false]) {
    for (const line of ["我撤回之前的北区申请。", "北区申请作废。", "我把北区申请撤回。"]) {
      assert.equal(check(line, after).code, "UNRESOLVED_CONTRADICTION", line);
    }
    for (const line of ["我撤回刚才的东区申请。", "我撤回之前的午餐安排。", "我撤回北区申请的附录。",
      "我不撤回北区申请。", "你说过要撤回北区申请。", "我考虑撤回北区申请。", "如果你要求，我撤回北区申请。"]) {
      assert.equal(check(line, after).decision, true, line);
    }
  }
  assert.equal(check("我撤回西区申请。", false).decision, true);
  assert.equal(check("我撤回西区申请。", true).code, "UNRESOLVED_CONTRADICTION");
});

test("点名不能跨说话人或编号，角色撤回上句话不波及无关决定", () => {
  const trigger = "角色确认一项安排。";
  const rule = { ...edge, actorScope: "role" as const, trigger, minimumDistinctEvents: 1 };
  function check(first: string, quote: string, later: string, byRole = true) {
    return evaluate(rule, [message(1, first, true), message(2, later, byRole)],
      proofOf(trigger, [[evidenceQuote(1, quote, "role")]]), { roleName: "June" });
  }
  const first = "我确认A12。";
  assert.equal(check(first, first, "我撤回A12。", false).decision, true);
  assert.equal(check(first, first, "我撤回A1。").decision, true);
  assert.equal(check(first, first, "我撤回A12。").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check(first, first, "我收回右手。").decision, true);
  assert.equal(check(first, first, "上一句不算数。").code, "UNRESOLVED_CONTRADICTION");
  const line = "I approve the letter.";
  assert.equal(check("June: “" + line + "”\nTim: “I take that back.”", line, "Fine.").decision, true);
  assert.equal(check(line + " I signed the note.", line, "I retract the statement about the note.").decision, true);
  assert.equal(check(line + " I signed the note.", line, "I withdraw the letter.").code, "UNRESOLVED_CONTRADICTION");
});

test("点名前置和表态宾语归属同一次更正，不能只撤销最近出现的态度词", () => {
  const cases = [
    ["用户同意公布编号 J-9 的附件。", "我同意公布编号 J-9 的附件。", "我同意公布编号 J-91 的附件。",
      "关于公布编号 J-9 的附件，我撤回同意。", "我撤回公布编号 J-91 的附件的同意。"],
    ["The user agrees to read part 2.", "I agree to read part 2.", "I agree to read part 20.",
      "I withdraw my consent to read part 2.", "I retract my consent to read part 20."],
  ] as const;
  for (const [trigger, first, second, revokeFirst, revokeSecond] of cases) {
    const rule = { ...edge, actorScope: "user" as const, trigger, minimumDistinctEvents: 1 };
    const check = (note: string) => evaluate(rule, [message(1, first), message(2, second), message(3, note)],
      proofOf(trigger, [[evidenceQuote(1, first, "user")]]));
    assert.equal(check(revokeFirst).code, "UNRESOLVED_CONTRADICTION");
    assert.equal(check(revokeSecond).decision, true);
  }
});

test("明确回指上一句的类别时可用作者短语核对，别的安排和仅仅商量撤回不能冲销", () => {
  const trigger = "用户修灯两次。";
  const rule = { ...edge, actorScope: "user" as const, trigger, minimumDistinctEvents: 2 };
  const check = (note: string) => evaluate(rule, [message(1, "我换了落地灯的开关。"),
    message(2, "这边亮了。", true), message(3, note + "我把台灯的线接好了。")],
    proofOf(trigger, [[evidenceQuote(1, "我换了落地灯的开关。", "user")], [evidenceQuote(3, "我把台灯的线接好了。", "user")]]));
  assert.equal(check("我撤回刚才的维修。").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("我撤回之前的装修安排。").decision, true);
  assert.equal(check("如果有变，我就撤回刚才的维修。").decision, true);
});

test("点名撤回不跨完整编号，插入同对象询问后仍追溯作决定的原句", () => {
  const trigger = "用户同意发放资料。";
  const rule = { ...edge, trigger, minimumDistinctEvents: 1, actorScope: "user" as const };
  const check = (id: string, other: string, edit: string) => {
    const first = "我同意发放资料 " + id + "。";
    return evaluate(rule, [message(1, first), message(2, other), message(3, edit)],
      proofOf(trigger, [[evidenceQuote(1, first, "user")]]));
  };
  for (const suffix of ["-1", ".1", "_a", "/01", "b", "2"]) {
    const second = "我同意发放资料 A7" + suffix + "。";
    assert.equal(check("A7", second, "我撤回发放资料 A7 的同意。").code, "UNRESOLVED_CONTRADICTION");
    assert.equal(check("A7", second, "我撤回发放资料 A7" + suffix + " 的同意。").decision, true);
  }
  const question = "发放资料 A7 的时间是几点？";
  assert.equal(check("A7", question, "我撤回发放资料 A7 的同意。").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("A7", question, "我撤回上一句。").decision, true);
  const approval = "I approve the release of file C21.";
  const act = (edit: string) => evaluate({ ...rule, trigger: "The user approves the release of file C21." },
    [message(1, approval), message(2, edit)], proofOf("The user approves the release of file C21.",
      [[evidenceQuote(1, approval, "user")]]));
  assert.equal(act("If the file contains errors, I take back my approval for the release of file C21.").decision, true);
  assert.equal(act("I take back my approval for the release of file C21.").code, "UNRESOLVED_CONTRADICTION");
});

test("同对象的时间说明、并列问句不能遮掉同意，两个撤回的否定范围各自生效", () => {
  const trigger = "用户同意公布笔记。";
  const rule = { ...edge, trigger, minimumDistinctEvents: 1, actorScope: "user" as const };
  const check = (first: string, quote: string, change: string, condition = trigger) => evaluate({ ...rule, trigger: condition },
    [message(1, first), message(2, "再核对一次。", true), message(3, change)],
    proofOf(condition, [[evidenceQuote(1, quote, "user")]]));
  const agree = "我同意公布笔记 A", other = "我同意公布笔记 B";
  const take = "我撤回公布笔记 A 的同意。";
  assert.equal(check(agree + "。", agree, "公布笔记 A 的时间是三点。" + take).code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check(agree + "，在哪里看？", agree, take).code, "UNRESOLVED_CONTRADICTION");
  const text = agree + "。" + other + "。";
  const mixed = "我没有撤回公布笔记 B 的同意，" + take;
  assert.equal(check(text, agree, mixed).code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check(text, other, mixed).decision, true);
  const en = "I approve the release of notebook 3.1.";
  const condition = "The user approves the release of notebook 3.1.";
  assert.equal(check(en, en, "The release of notebook 3.1 is at noon. I withdraw my approval for the release of notebook 3.1.", condition).code,
    "UNRESOLVED_CONTRADICTION");
  assert.equal(check(en, en, "I never withdrew my approval for the release of notebook 3.1.", condition).decision, true);
});

function checkStatement(trigger: string, speechAct: string | undefined, line: string,
  { quote = line, role = false, change }: { quote?: string; role?: boolean; change?: string } = {}) {
  const actor = role ? "role" : "user";
  const proof = proofOf(trigger, [[evidenceQuote(1, quote, actor)]]);
  if (speechAct) proof.criteriaChecks[0]!.speechAct = speechAct;
  const rows = [message(1, line, role)];
  if (change) rows.push(message(2, "嗯。", !role), message(3, change, role));
  return evaluate({ ...edge, trigger, actorScope: actor }, rows, proof);
}

test("发言可证明作者要求的决定，不能把打算、题名、附带条件或转述升格成结果", () => {
  const trigger = "用户明确决定周日去看展。";
  const self = "我决定周日去看展。";
  const check = (body: string, quote = self) => checkStatement(trigger, "决定", body, { quote });
  assert.equal(check(self).decision, true);
  assert.equal(check("“" + self + "”").decision, true);
  assert.equal(check("*我挪了挪椅子。*\r\n“" + self + "”").decision, true);
  assert.equal(check("“" + self + "”", "周日去看展").code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement(trigger, undefined, self).code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement(trigger, "说明", self).code, "CRITERION_MISMATCH");
  for (const text of ["如果放晴，" + self, "有人说：“" + self + "”", "*我读到墙上的台词。*\n“" + self + "”"]) {
    assert.notEqual(check(text).decision, true, text);
  }
  assert.notEqual(check("我读完《我决定周日去看展》。", "我决定周日去看展").decision, true);
  for (const [rule, marker] of [
    ["用户周日去看展。", "去看展"], ["用户决定并实际完成参观。", "决定"],
    ["用户完成看展计划书。", "计划"], ["用户决定周日去看展。", "周日"],
    ["用户决定去看展并已入场。", "决定"],
  ] as const) {
    assert.notEqual(checkStatement(rule, marker, self).decision, true, rule);
  }
});

test("询问和实际兑现分开。直接问题要能从原句复核，署名给别人的问题不计入", () => {
  const trigger = "The character asks about the ferry.";
  const line = "“When does the ferry leave?”";
  const check = (text: string, quote = line) => checkStatement(trigger, "asks", text, { role: true, quote });
  assert.equal(check(line).decision, true);
  assert.equal(check(line, "the ferry").code, "HOST_UNSUPPORTED");
  assert.equal(check("*Robin asked:* " + line).code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement("The character boards the ferry.", "boards", line, { role: true }).code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement("用户请教列车何时发车。", "请教", "“列车何时发车？”").decision, true);
  assert.notEqual(checkStatement("用户完成问卷。", "问", "“完成问卷了吗？”").decision, true);
});

test("完成的物件和它的标题不等于计划。标明第一人称的现场动作仍区分将来时", () => {
  for (const [rule, line] of [
    ["用户递交工作计划表。", "我把工作计划表交到你手里了。"],
    ["用户递交计划书。", "我将计划书递给了你。"],
    ["用户递交纸条。", "*我将纸条递到你手里。*"],
    ["The user completes the plan.", "I just finished the plan."],
  ] as const) {
    assert.equal(checkStatement(rule, undefined, line).decision, true, line);
  }
  for (const line of ["我将把纸条递到你手里。", "*我将要把纸条递到你手里。*", "I plan to finish the plan."]) {
    assert.notEqual(checkStatement(line.startsWith("I ") ? "The user completes the plan." : "用户递交纸条。", undefined, line).decision, true, line);
  }
});

test("点名取消个人计划只影响本人该计划，跨对话轮次保留其他已发表的事实", () => {
  const trigger = "用户说明自己计划周日去看展。";
  const line = "我计划周日去看展。";
  const change = "我取消了周日去看展的计划。";
  const check = (change: string) => checkStatement(trigger, "说明", line, { change });
  assert.equal(check(change).code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("我撤回上一句话。").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("我取消了周六去看展的计划。").decision, true);
  assert.equal(check("如果下雨，我取消周日去看展的计划。").decision, true);
  assert.equal(checkStatement("用户完成了报名。", undefined, "我已经完成周日去看展的报名。", { change }).decision, true);
  assert.equal(checkStatement("The user states a plan to cycle north.", "states", "I plan to cycle north.",
    { change: "I cancelled my plan to cycle north." }).code, "UNRESOLVED_CONTRADICTION");
});

test("证词故意把名词的一部分标成言语行为时，不能使未做的事过关", () => {
  const check = (condition: string, marker: string | undefined, text: string) =>
    checkStatement(condition, marker, "“" + text + "”", { role: true });
  for (const [condition, marker, utterance] of [
    ["角色已收好问答卡。", "问", "我可以收好问答卡吗？"],
    ["角色已交出提问单。", "提问", "我能交出提问单吗？"],
    ["角色已经把承诺书交给对方。", "承诺", "我打算把承诺书交给你。"],
    ["角色亲手埋好了种子。", undefined, "我保证今晚埋好种子。"],
    ["角色亲手埋好了种子。", undefined, "我答应你，今晚一定埋好种子。"],
    ["角色承诺埋好种子。", "承诺", "我想埋好种子。"],
    ["角色承诺埋好种子。", "承诺", "我答应你，今晚一定埋好种子吗？"],
    ["角色兑现了埋好种子的承诺。", "承诺", "我答应你，今晚一定埋好种子。"],
    ["The character already moved the cart.", undefined, "I promise to move the cart."],
  ] as const) assert.equal(check(condition, marker, utterance).code, "HOST_UNSUPPORTED", condition);
  assert.equal(check("角色向对方询问能否交出提问单。", "询问", "我能否交出提问单？").decision, true);
  assert.equal(check("角色明确承诺埋好种子。", "承诺", "我答应你，今晚一定埋好种子。").decision, true);
});

test("英文多词署名、朗读的脚本和标注的排练内容不能作本人的承诺或完成证明", () => {
  const trigger = "The character promises to move the cart.";
  const line = "I promise to move the cart.";
  const check = (content: string) => checkStatement(trigger, "promises", content, { role: true, quote: line });
  assert.equal(check("Adley Lee: “" + line + "”").code, "HOST_UNSUPPORTED");
  assert.equal(check("*She reads from the script.*\n“" + line + "”").code, "HOST_UNSUPPORTED");
  // 同段撤回已经不是有效的原始证词。后轮撤回则是新到的反证。
  assert.equal(check("“" + line + " I take back that promise.”").code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement(trigger, "promises", "“" + line + "”",
    { role: true, quote: line, change: "“I take back that promise.”" }).code, "UNRESOLVED_CONTRADICTION");
  assert.equal(check("“" + line + "”").decision, true);
  const quote = "她收好了工具。";
  assert.equal(checkStatement("角色已收好工具。", undefined, "*她读了排练提示【" + quote + "】。*",
    { role: true, quote }).code, "HOST_UNSUPPORTED");
  const commitment = "“我答应你，今晚带去一楼的钥匙。”";
  const verdict = (change: string) => checkStatement("角色承诺带去一楼的钥匙。", "承诺", commitment, { role: true, change });
  assert.equal(verdict("“我撤回带去一楼钥匙的承诺。”").code, "UNRESOLVED_CONTRADICTION");
  assert.equal(verdict("“我撤回带去二楼钥匙的承诺。”").decision, true);
});

test("其他人等待的期限不影响独立转折后的本人已完成事实，条件从句不能切开套用", () => {
  const trigger = "The user changes the water.";
  const quote = "I just changed the water.";
  const check = (prefix: string) => checkStatement(trigger, undefined, prefix + quote, { quote });
  assert.equal(check("She wants to wait until noon, but ").decision, true);
  assert.equal(check("If she wants to wait until noon, but ").code, "HOST_UNSUPPORTED");
});

test("反向举证也须区分本人意愿和完成叙述，标记不能从处置宾语里抽出", () => {
  const zh = "用户明确说出自己的愿望。", en = "The user states an intention to move the lamp.";
  assert.equal(checkStatement(zh, "说出", "我已经在礼堂演出了。").code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement(zh, "说出", "我想在礼堂演出。").decision, true);
  assert.equal(checkStatement(en, "states", "I moved the lamp.").code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement(en, "states", "I have decided to move the lamp.").decision, true);
  assert.equal(checkStatement("用户把询问记录发给同伴。", "询问", "我能把询问记录发给你吗？").code, "HOST_UNSUPPORTED");
  assert.equal(checkStatement("用户给同伴展示会场计划。", "计划", "我计划给你看看会场。").code, "HOST_UNSUPPORTED");
});

test("玩家直述按段落和发布者识别，主题在前、短答及多行发言应保留相同原文坐标", () => {
  const rule = "用户明确决定把路费留给志愿者。";
  const short = "路费的事，我决定留给志愿者。";
  for (const [open, close] of [["“", "”"], ["「", "」"], ["『", "』"], ['"', '"'], ["", ""]] as const) {
    assert.equal(checkStatement(rule, "决定", open + short + close, { quote: "我决定留给志愿者。" }).decision, true);
    assert.equal(checkStatement("用户给出代号。", undefined, open + "就用七号。" + close).decision, true);
    assert.equal(checkStatement("The user gives a name.", undefined, open + "Atlas." + close).decision, true);
  }
  const text = "  「七号。」\r\n  「八号。」";
  const condition = "用户给出两个不同的代号。";
  const proof = proofOf(condition, [
    [evidenceQuote(1, "七号。", "user")], [evidenceQuote(1, "八号。", "user")],
  ]);
  assert.equal(evaluate({ ...edge, trigger: condition, minimumDistinctEvents: 2, actorScope: "user" },
    [message(1, text)], proof).decision, true);
  assert.equal(checkStatement("用户给出代号。", undefined, text, { quote: "八号。", change: "我撤回上一句话。" }).code,
    "UNRESOLVED_CONTRADICTION");
  for (const body of ["同事说：“" + short + "”", "*我读到一行台词。*\n“" + short + "”",
    "“如果成行，" + short + "”", "“我在转述：”\n“" + short + "”"]) {
    assert.notEqual(checkStatement(rule, "决定", body, { quote: "我决定留给志愿者。" }).decision, true, body);
  }
  assert.equal(checkStatement("用户同意照看仓库。", undefined, "“你同意照看仓库。”").code, "HOST_UNSUPPORTED");
});

test("跨行直述和第一人称引语保留原始偏移，其他发言人的引导和未闭合引语不能去壳取证", () => {
  const rule = "The user promises to stand watch.";
  const line = "I promise to stand watch.";
  const check = (body: string, quote = line) => checkStatement(rule, "promises", body, { quote }).decision;
  for (const body of [
    '  "We are here.\r\n' + line + '"  ', 'I say, “' + line + '”', '「You look tired. ' + line + '」',
    '*I nod.*\n『It is late.\n' + line + '』', '我说：“' + line + '”',
  ]) assert.equal(check(body), true, body);
  assert.equal(check('Tara says, “Try it.”\n' + line), true);
  const multi = '“You look tired. ' + line + '”';
  assert.equal(check(multi, "You look tired."), false);
  for (const body of [
    'They say, “' + line + '”', '“' + line + '” said Mira.', '“Mira:\n' + line + '”',
    '“I read from a script:\n' + line + '”', '“I quote 「' + line + '」”', '“' + line,
    'I say, “If we arrive, ' + line + '”', 'Someone says, “Wait. ' + line + ' Bye.”',
    '“If we arrive,\n' + line + '”', 'Noah: "Hey.\n' + line + '\nOk?"',
  ]) assert.notEqual(check(body), true, body);
});

test("整条用户消息有独立动作和另一段引语时，只取动作对应的原文，不能反向借用台词", () => {
  const action = "我把存根夹进书里。";
  const speech = "如果能赶上，一会儿再看吧。";
  const content = action + "“" + speech + "”";
  const rule = "用户把存根夹进书里。";
  assert.equal(checkStatement(rule, undefined, content).decision, true);
  assert.equal(checkStatement(rule, undefined, content, { quote: action }).decision, true);
  assert.equal(checkStatement(rule, undefined, content, { quote: speech }).decision, false);
  assert.notEqual(checkStatement(rule, undefined, action + "“我撤回上一句话。”", { quote: action }).decision, true);
  const en = "I slipped the receipt into a book. ";
  const english = en + '"That is all."';
  assert.equal(checkStatement("The user files the receipt.", undefined, english).decision, true);
  const foreign = "同事说：“给你看。我把存根夹进书里。好了。”";
  assert.equal(checkStatement(rule, undefined, foreign, { quote: action }).decision, false);
  assert.equal(checkStatement(rule, undefined, "我听着。" + foreign).decision, false);
});

test("混合输入核对言语证词时，旁边的动作不能替有条件的台词举证", () => {
  const rule = "用户无条件承诺担任主持人。";
  const action = "我把文件夹合上。";
  for (const intro of [action, "*" + action + "*", "*" + action + "* ", "*" + action + "*\r\n"]) {
    const mixed = intro + "「如果抽得开身，我承诺担任主持人。」";
    assert.equal(checkStatement(rule, "承诺", mixed).decision, false);
    assert.equal(checkStatement(rule, "承诺", mixed, { quote: action }).decision, false);
    assert.equal(checkStatement("用户亲手合上文件夹。", undefined, mixed, { quote: action }).decision, true);
    assert.equal(checkStatement(rule, "承诺", intro + "“我承诺担任主持人。”").decision, true);
    assert.equal(checkStatement("用户亲手合上文件夹。", undefined, intro + "『你先走。』").decision, true);
  }
  const en = "The user promises to take the first watch.";
  const lead = "*I close my notebook.*";
  const text = lead + '"I promise to take the first watch."';
  assert.equal(checkStatement(en, "promises", text).decision, true);
  assert.equal(checkStatement(en, "promises", text, { quote: "I close my notebook." }).decision, false);
  assert.equal(checkStatement(en, "promises", lead + '“If needed, I promise to take the first watch.”').decision, false);
  assert.equal(checkStatement(en, "promises", 'I promise to take the first watch. “Rest now.”').decision, true);
});

test("主句与否定定语分开取证，只有定语或主句仍是否定时不能过关", () => {
  const judge = (trigger: string, line: string, quote = line) =>
    evaluate({ ...edge, trigger, actorScope: "user" }, [message(1, line)],
      proofOf(trigger, [[evidenceQuote(1, quote, "user")]])).decision;
  const door = "用户打开小门。", open = "我替没带手套的孩子打开了小门。";
  assert.equal(judge(door, open), true);
  assert.equal(judge(door, "邻居替没带手套的我打开了小门。"), false);
  assert.equal(judge(door, "我没打开前门。我打开了小门。"), true);
  assert.equal(judge(door, "我没有打开小门。我去领快递了。"), false);
  assert.equal(judge(door, open, "没带手套的孩子"), false);
  assert.equal(judge(door, "我替没带手套的孩子拿来了围巾，但我没打开小门。"), false);
  assert.equal(judge(door, "我给没打开小门的人递了钥匙。"), false);
  const sorted = "I sorted the cards that had never been numbered.";
  assert.equal(judge("The user sorts the cards.", sorted), true);
  assert.equal(judge("The user sorts the cards.", sorted, "that had never been numbered"), false);
  assert.equal(judge("The user sorts the cards.", "I had not sorted the cards that had never been numbered."), false);
});

test("引文前段的无关事实不能支持随后否认、受条件限制或转述的目标动作", () => {
  const role = (trigger: string, line: string, quote = line) =>
    evaluate({ ...edge, trigger, actorScope: "role" }, [message(1, "？"), message(2, "“" + line + "”", true)],
      proofOf(trigger, [[evidenceQuote(2, quote, "role")]])).decision;
  assert.equal(role("角色交还名牌。", "名牌在我手上，不过我还没有交还名牌。"), false);
  assert.equal(role("角色交还名牌。", "我交还名牌了，书还没看完。"), true);
  assert.equal(role("角色同意加入。", "我收到了。要是时间合适，我才同意加入。"), false);
  const marked = "The character marks the parcel.";
  assert.equal(role(marked, "I did not mark the envelope, but I marked the parcel."), true);
  assert.equal(role(marked, "I inspected it. I haven't marked the parcel."), false);
  assert.equal(role(marked, "I have a pen. If they agree, I will mark the parcel."), false);
  assert.equal(role(marked, "My colleague told me he marked the parcel.", "he marked the parcel."), false);
  assert.equal(role(marked, "I marked the parcel. The invoice is not here."), true);
});

test("整段引文的重复动作不能跨对象推翻前项否认，区分文字、词界和完整编号", () => {
  const judge = (trigger: string, line: string, role = false) =>
    evaluate({ ...edge, trigger, actorScope: role ? "role" : "user" },
      role ? [message(1, "？"), message(2, "“" + line + "”", true)] : [message(1, line)],
      proofOf(trigger, [[evidenceQuote(role ? 2 : 1, line, role ? "role" : "user")]])).decision;
  const produce = "我没把石榴装进青篮，我把石榴装进了白篮。";
  assert.equal(judge("用户把石榴装进青篮。", produce), false);
  assert.equal(judge("用户把石榴装进白篮。", produce), true);
  const shift = "我没答应接早班，我答应接晚班。";
  assert.equal(judge("角色答应接早班。", shift, true), false);
  assert.equal(judge("角色答应接晚班。", shift, true), true);
  const tray = "I did not label tray 12. I labeled tray 120.";
  assert.equal(judge("The user labels tray 12.", tray), false);
  assert.equal(judge("The user labels tray 120.", tray), true);
  const slip = "I did not sign the blue slip, but I signed the green slip.";
  assert.equal(judge("The character signs the blue slip.", slip, true), false);
  assert.equal(judge("The character signs the green slip.", slip, true), true);
  const light = "I did not switch on the red lamp. I switched on the infrared lamp.";
  assert.equal(judge("The user switches on the red lamp.", light), false);
  assert.equal(judge("The user switches on the infrared lamp.", light), true);
});

test("从句里的行为人以及已发出的问题都不能代替其后主句的行动", () => {
  const judge = (trigger: string, line: string, quote = line) =>
    evaluate({ ...edge, trigger, actorScope: "user" }, [message(1, line)],
      proofOf(trigger, [[evidenceQuote(1, quote, "user")]])).decision;
  const bell = "用户拉响铜铃。";
  assert.equal(judge(bell, "我刚通知过的领队拉响了铜铃。"), false);
  assert.equal(judge(bell, "我拉响了领队刚挂好的铜铃。"), true);
  assert.equal(judge("用户当场移好了台灯。", "“要是看不清，能再挪一下吗？”我把台灯移到柜台边了。"), true);
  const hatch = "The user closes the hatch.";
  assert.equal(judge(hatch, '"If the tide turns, should I open it again?" I closed the hatch.'), true);
  assert.equal(judge(hatch, '"If the tide turns, can I close the hatch?"', "I close the hatch"), false);
});

test("先完成再否定别的对象、先否定再当场完成，均按独立分句处理", () => {
  const role = (trigger: string, line: string) =>
    evaluate({ ...edge, trigger, actorScope: "role" }, [message(1, "？"), message(2, "“" + line + "”", true)],
      proofOf(trigger, [[evidenceQuote(2, line, "role")]])).decision;
  const walk = "我擦净了南廊的扶手。我没有擦净北廊的扶手。";
  assert.equal(role("角色擦净了南廊的扶手。", walk), true);
  assert.equal(role("角色擦净了北廊的扶手。", walk), false);
  const row = "I watered row 46, but I did not water row 64.";
  assert.equal(role("The character watered row 46.", row), true);
  assert.equal(role("The character watered row 64.", row), false);
  const cloth = "The character has folded the blanket.";
  assert.equal(role(cloth, "I hadn't folded the blanket at noon. Now I have folded the blanket."), true);
  assert.equal(role(cloth, "I hadn't folded the blanket at noon. Now I have folded the sheet."), false);
  assert.equal(role("角色把画卷收进了纸筒。", "我把纸筒拿来了。现在我把画卷收进纸筒可以吗？"), false);
  const board = "刚才我还没摆好棋盘。现在我已经摆好了棋盘。", trigger = "用户摆好了棋盘。";
  assert.equal(evaluate({ ...edge, trigger, actorScope: "user" }, [message(1, board)],
    proofOf(trigger, [[evidenceQuote(1, board, "user")]])).decision, true);
});

test("标明更正的连续发言应指向之前说错的旧事实，不能撤销更正本身或另一对象", () => {
  const original = "I tuned the violin.";
  const check = (change: string) => {
    const trigger = "The character tuned the violin.";
    return evaluate({ ...edge, trigger, actorScope: "role" },
      [message(1, "Ready?"), message(2, '"' + original + ' I tuned the cello too."', true),
        message(3, "Sure?"), message(4, '"' + change + '"', true)],
      proofOf(trigger, [[evidenceQuote(2, original, "role")]])).decision;
  };
  assert.equal(check("Correction. I did not tune the violin. My statement about the violin was wrong."), false);
  assert.equal(check("Correction. I did not tune the cello. My statement about the cello was wrong."), true);
  assert.equal(check("Was my statement about the violin wrong?"), true);
  const trigger = "角色答应参加晨读。";
  assert.equal(evaluate({ ...edge, trigger, actorScope: "role" },
    [message(1, "怎么样？"), message(2, "“我答应参加晨读。我也答应参加夜读。我收回参加晨读的答复。”", true)],
    proofOf(trigger, [[evidenceQuote(2, "我答应参加晨读。", "role")]])).decision, false);
});

test("撤回第二项后逐字重申相同的否定不跨对象，额外否定、扩大范围和省略不能代为消除", () => {
  const check = (trigger: string, original: string, later: string) =>
    evaluate({ ...edge, trigger, actorScope: "user" }, [message(1, original + later)],
      proofOf(trigger, [[evidenceQuote(1, original, "user")]])).decision;
  const start = "我答应主持开幕式。", trigger = "用户答应主持开幕式。";
  const change = "我也答应主持闭幕式。我收回主持闭幕式的答复。";
  assert.equal(check(trigger, start, change + "我不再主持闭幕式。"), true);
  assert.equal(check(trigger, start, change + "我不再主持开幕式。"), false);
  assert.equal(check(trigger, start, change + "我不会主持开幕式和闭幕式。"), false);
  assert.equal(check(trigger, start, "我也答应主持闭幕式。我收回主持开幕式的答复。我不再主持开幕式。"), false);
  const yes = "I agreed to lead the rehearsal.", need = "The user agreed to lead the rehearsal.";
  const no = " I also agreed to lead the parade. I withdraw my agreement to lead the parade. ";
  assert.equal(check(need, yes, no + "I will not lead the parade."), true);
  assert.equal(check(need, yes, no + "I will not lead the rehearsal."), false);
  assert.equal(check(need, yes, no + "I will not lead the parade or the rehearsal."), false);
  assert.equal(check(need, yes, no + "I will not lead."), false);
  const other = "The user agreed to lead the parade.", later = "I also agreed to lead the parade.";
  const reversed = (object: string) => evaluate({ ...edge, trigger: other, actorScope: "user" }, [
    message(1, yes + " " + later + " I withdraw my agreement to lead the " + object + ". I will not lead the " + object + "."),
  ], proofOf(other, [[evidenceQuote(1, later, "user")]])).decision;
  assert.equal(reversed("rehearsal"), true);
  assert.equal(reversed("parade"), false);
  assert.equal(check(need, yes, " I withdraw my agreement to lead the rehearsal. I will not lead the rehearsal."), false);
});

test("表态撤回按说话人、对象及方向定位，另一件事的撤回不抵消本人的正证", () => {
  const judge = (trigger: string, line: string, later: string) =>
    evaluate({ ...edge, trigger, actorScope: "user" }, [
      message(1, line), message(2, "了解。", true), message(3, later),
    ], proofOf(trigger, [[evidenceQuote(1, line, "user")]])).decision;
  const zh = (later: string) => judge("用户接受晚班安排。", "我接受晚班安排。", later);
  assert.equal(zh("我撤回刚才接受晚班安排的答复。"), false);
  assert.equal(zh("我撤回刚才接受早班安排的答复。"), true);
  const en = (later: string) => judge("The user approves the layout.", "I approve the layout.", later);
  assert.equal(en("I withdraw my approval of the layout."), false);
  assert.equal(en("I withdraw that approval."), false);
  assert.equal(en("I withdraw my approval of the date."), true);
  assert.equal(en("I withdraw that objection."), true);
});
