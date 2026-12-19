import { scriptedProof } from "../fixtures/stage-proof.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { StageTransitionRule } from "../../src/domain/stage-card.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { StageVerificationStore } from "../../src/storage/conversation/stage-verification-store.js";
import { createFixtureWithModel, deferred } from "../fixtures/conversation-fixture.js";

interface Evidence {
  user: number[];
  actor: number[];
  later: number[];
}

function setup(t: TestContext, transitions: StageTransitionRule[], options: {
  review: (lines: Evidence, index: number, signal: AbortSignal | undefined) => Promise<{ ruleId: string; evidenceSequences: number[]; background?: number[] } | null>;
  reply?: (index: number) => string;
  next?: StageTransitionRule[];
}) {
  const reviews: string[] = [];
  let replies = 0;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("StageCounterCheck")) {
        yield { type: "text_delta", text: '{"confirmed":true}' };
      } else if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]!.content);
        const find = (pattern: RegExp) => [...prompt.matchAll(pattern)].map(match => Number(match[1]));
        const decision = await options.review({
          user: find(/^#(\d+) 用户：/gmu), actor: find(/^#(\d+) 角色：/gmu),
          later: find(/^#(\d+) 用户\[待答\]：/gmu),
        }, reviews.push(prompt), request.signal);
        const proof = decision && scriptedProof(prompt, decision.evidenceSequences, decision.ruleId);
        if (proof && decision?.background?.length) {
          const all = proof.events.flatMap(e => e.evidence);
          const background = all.filter(q => decision.background!.includes(q.sequence));
          const positive = all.filter(q => !decision.background!.includes(q.sequence));
          proof.criteriaChecks[0]!.requiredActors = ["user"];
          proof.events = [{ ...proof.events[0]!, evidence: [...positive,
            ...background.map(q => ({ ...q, purpose: "background" as const }))] }];
        }
        yield { type: "text_delta", text: JSON.stringify(proof ?? { approved: false }) };
      } else {
        const index = ++replies;
        yield { type: "text_delta", text: options.reply?.(index) ?? "“我听到了。”" };
      }
      yield { type: "completed", stopReason: "stop" };
    },
  });
  const { app, roleId, windowId } = fixture;
  t.after(() => fixture.close());
  app.services.roles.updateDefinition(roleId, { definition: { text: "记录员", payload: {
    stageCardSet: {
      spec: "nowadays.stage-card-bundle/v1", name: "记录员", defaultStageId: "initial",
      stages: [
        { stageId: "initial", title: "记录", order: 1, profile: "接待来客。", transitions },
        { stageId: "second", title: "审核", order: 2, profile: "核对材料。", transitions: options.next ?? [] },
        { stageId: "third", title: "公示", order: 3, profile: "公布结果。" },
      ],
    },
  } } });
  app.conversation.setWindowStage(roleId, windowId, { stageId: "initial" });
  const send = (content: string) => app.conversation.submitMessage(roleId, windowId,
    { content, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() });
  const stage = () => app.conversation.getWindowSceneState(roleId, windowId).state.progression?.currentStageId;
  const say = async (content: string) => {
    send(content);
    await app.conversation.waitForQuiescent(roleId);
    return stage();
  };
  const diagnostics = () => app.roleAccess.withStore(roleId, ({ business }) => (business.db.prepare(`
    SELECT json_extract(raw_response_json, '$.rawResponse') FROM model_calls
    WHERE json_extract(raw_response_json, '$.rawResponse.purpose')='stage_verification' ORDER BY rowid`)
    .pluck().all() as string[]).map(text => JSON.parse(text)));
  return { app, roleId, windowId, reviews, send, say, stage, diagnostics };
}

const propose = (index: number, to = "second") =>
  '[[nd:scene]]' + JSON.stringify({ stageProposal: { to, evidence: "建议切换" + index } }) + '[[/nd:scene]]';

test("复核按预设只携带证据核对项，写作守则不参与判定，停用后不再注入", async t => {
  const f = setup(t, [{ toStageId: "second", trigger: "用户封存原稿。" }], {
    review: async () => null, reply: index => "“我等着。”" + propose(index),
  });
  await f.say("我要封存原稿。");
  const active = f.reviews.at(-1)!;
  assert.match(active, /当前启用的守则.*空间.*见闻.*着装/su);
  assert.doesNotMatch(active, /鲜活表达|情绪内驱|口吻保持|推进感|动作节拍/u);
  f.app.services.roles.saveRoleDialoguePreset(f.roleId, { guardrailRules: { antiOmniscience: false } });
  await f.say("原稿还要再看看。");
  assert.doesNotMatch(f.reviews.at(-1)!, /实际见闻/u);
  assert.match(f.reviews.at(-1)!, /空间.*着装/su);
  f.app.services.roles.saveRoleDialoguePreset(f.roleId, { guardrailsEnabled: false });
  await f.say("等我封好原稿。");
  assert.equal(f.reviews.length, 3);
  assert.doesNotMatch(f.reviews.at(-1)!, /当前启用的守则/u);
  assert.match(f.reviews.at(-1)!, /没有已确认的工具回执/u);
});

test("强行批准不能把问句、转述、跳时、条件或角色编造的主角行动变成事实", async t => {
  const f = setup(t, [{ toStageId: "second", trigger: "用户封存原稿。", exclude: "旁人代办。" }], {
    // 代说消息也被引用，但只能作背景；它不能补足任何一项用户正证。
    review: async ({ user, actor }) => ({ ruleId: "rule-1", evidenceSequences: [user.at(-1)!, actor.at(-1)!],
      background: [actor.at(-1)!] }),
    reply: index => "*你已经封存原稿。*" + propose(index),
  });
  const negatives = ["听说我封存了原稿。", "如果明天放晴，我就封存原稿。", "我封存过原稿吗？",
    "旁人代办封存原稿。", "我没封存原稿。", "转眼又过了三年。", "我上次封存过原稿。", "接下来呢？"];
  for (const line of negatives) assert.equal(await f.say(line), "initial", line);
  assert.equal(await f.say("我亲手封存了原稿。"), "second");
  assert.equal(f.reviews.length, negatives.length + 1);
  const traces = f.diagnostics();
  assert.equal(traces[0].rejectionCode, "HOST_UNSUPPORTED");
  assert.equal(traces[0].hostSupported, false);
  assert.equal(traces[0].modelApproved, true);
  assert.equal(traces[0].finalDecision, "insufficient");
  assert.doesNotMatch(JSON.stringify(traces), /原稿|建议切换|听说/u);
});

for (const retract of [false, true]) {
  test("接话时只取消已过期的复核请求并在本轮重判 " + (retract ? "撤回" : "继续"), { timeout: 12_000 }, async t => {
    const entered = deferred<void>();
    const release = deferred<void>();
    let abortReason: unknown;
    const f = setup(t, [{ toStageId: "second", trigger: "用户封存原稿。" }], {
      review: async ({ user, later }, index, signal) => {
        if (index === 1) {
          signal!.addEventListener("abort", () => { abortReason = signal!.reason; release.resolve(); }, { once: true });
          entered.resolve();
          await release.promise;
        }
        if (index > 1 && !later.length) return null;
        return { ruleId: "rule-1", evidenceSequences: user };
      },
    });
    f.send("我已经封存了原稿。");
    await entered.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    const first = f.app.conversation.getWindowSceneState(f.roleId, f.windowId).lastMessageId!;
    // 即使供应商一直没有回复，也应让新材料在同一准备窗口内进入重判。
    const fallback = setTimeout(() => release.resolve(), 3000);
    try {
      const stage = await f.say(retract ? "刚才我没封存原稿。" : "接下来呢？");
      assert.equal(abortReason, "EVIDENCE_CHANGED");
      const expected = retract ? "initial" : "second";
      assert.equal(stage, expected);
      const traces = f.diagnostics();
      assert.equal(traces[0].abortReason, "EVIDENCE_CHANGED");
      assert.equal(traces[0].finalDecision, "retry");
      assert.equal(traces[1].anchorMessageId, first);
      assert.ok(traces[1].evidenceVersion > traces[0].evidenceVersion);
      assert.match(f.reviews[1]!, /用户\[待答\]/u);
      const last = f.app.conversation.getWindowSceneState(f.roleId, f.windowId).lastMessageId!;
      f.app.roleAccess.withStore(f.roleId, ({ business }) => {
        const ledger = new SceneLedgerStore(business.db, f.roleId);
        assert.equal(ledger.getMessageSnapshot(first)?.replyStageId, "initial");
        assert.equal(ledger.getMessageSnapshot(last)?.replyStageId, expected);
      });
    } finally {
      clearTimeout(fallback);
      release.resolve();
    }
  });
}

test("正文交付后明确提名抢占仍在途的普通补判，旧判断不得落地", { timeout: 12000 }, async t => {
  const entered = deferred<void>(), release = deferred<void>(), nominated = deferred<void>();
  const fixture = setup(t, [{ toStageId: "second", trigger: "用户封存原稿。" }], {
    review: async ({ user }, index) => {
      if (index === 1) {
        entered.resolve();
        await release.promise;
        return { ruleId: "rule-1", evidenceSequences: user };
      }
      nominated.resolve();
      return null;
    },
    reply: index => "“我在听。”" + (index === 2 ? propose(index) : ""),
  });
  const verifier = fixture.app.conversation.stageVerifier;
  const wait = verifier.awaitWindowVerification.bind(verifier);
  t.mock.method(verifier, "awaitWindowVerification", (role: string, window: string, signal: AbortSignal) => wait(role, window, signal, 1));
  try {
    fixture.send("我已经封存了原稿。");
    await entered.promise;
    fixture.send("我再核对一遍。");
    await nominated.promise;
    release.resolve();
    await fixture.app.conversation.waitForQuiescent(fixture.roleId);
    assert.equal(fixture.stage(), "initial");
    assert.match(fixture.reviews[1]!, /建议切换2/u);
    assert.deepEqual(fixture.diagnostics().map(trace => trace.rejectionCode), ["SUPERSEDED", "MODEL_REJECTED"]);
  } finally { release.resolve(); }
});

test("温言 T5 明确提名在 T6 到来后合并重审，仍可仅凭 T4～T5 结算，两轮出场均冻结旧卡", { timeout: 15000 }, async t => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const writing = deferred<void>();
  const fixture = setup(t, [{ toStageId: "second", trigger: "两人在定亲后的日常相处中褪去初识生疏、建立深厚默契与情感依恋" }], {
    review: async ({ user, actor }) => {
      if (user.length < 2) return null;
      if (user.length === 2) { entered.resolve(); await release.promise; }
      return { ruleId: "rule-1", evidenceSequences: [user[0]!, actor[0]!, user[1]!, actor[1]!] };
    },
    reply: index => {
      if (index === 1) return "*温言指尖微顿了一下，顺从地任由你牵握着，并未将手抽离。*";
      if (index === 2) return "*顺着你手上的力道，温言端正地在你身旁坐下，任由手指被你握在掌心里。*“身旁有了依托，我心里自然也是踏实的。”" + propose(index);
      writing.resolve();
      return "“先去书房吧。”";
    },
  });
  const { app, roleId, windowId, say, send, stage, reviews, diagnostics } = fixture;
  const verifier = app.conversation.stageVerifier;
  const wait = verifier.awaitWindowVerification.bind(verifier);
  t.mock.method(verifier, "awaitWindowVerification", (role: string, window: string, signal: AbortSignal) => wait(role, window, signal, 1));
  const anchor = () => app.conversation.getWindowSceneState(roleId, windowId).lastMessageId!;
  try {
    assert.equal(await say("看你手又凉了，我把自己外衣披在你肩上，顺手牵起你的手捂暖些。"), "initial");
    send("我轻轻把你拉到身旁坐下，握着你微凉的手问你：温言，如今你我在彼此心里早就褪去初识生疏、心意相通了吧，往后私下里只管自在依恋我，好不好？");
    await entered.promise;
    const nominated = anchor();
    send("我们去书房吧。");
    await writing.promise;
    assert.equal(stage(), "initial");
    release.resolve();
    await app.conversation.waitForQuiescent(roleId);
    assert.match(reviews.at(-1)!, /建议切换2/u);
    const traces = diagnostics();
    const last = traces.at(-1);
    assert.equal(traces.at(-2).abortReason, "EVIDENCE_CHANGED");
    assert.equal(last.freshAfterSequence, traces.at(-2).freshAfterSequence);
    assert.deepEqual(last.proposedEvidenceSequences, traces.at(-2).proposedEvidenceSequences);
    assert.equal(last.anchorMessageId, anchor());
    assert.ok(last.elapsedMs >= 0 && last.evidenceVersion > traces.at(-2).evidenceVersion);
    assert.equal(last.modelRuleId, "rule-1");
    assert.equal(last.hostSupported, true);
    assert.equal(last.finalDecision, "applied");
    assert.equal(last.abortReason, null);
    assert.equal(last.rejectionCode, null);
    assert.doesNotMatch(JSON.stringify(traces), /温言|书房|手指|建议切换/u);
    assert.equal(stage(), "second");
    const latest = anchor();
    app.roleAccess.withStore(roleId, ({ business }) => {
      const ledger = new SceneLedgerStore(business.db, roleId);
      assert.notEqual(nominated, latest);
      for (const id of [nominated, latest]) assert.equal(ledger.getMessageSnapshot(id)?.replyStageId, "initial");
    });
  } finally { release.resolve(); }
});

test("明确提名超时耗尽后下一轮可续审，记录每次超时而不存错误原文", async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let deadline: AbortController;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 30_000) return timeout(ms);
    deadline = new AbortController();
    return deadline.signal;
  });
  const fixture = setup(t, [{ toStageId: "second", trigger: "用户封存原稿。" }], {
    review: async ({ user }) => {
      if (user.length === 1) {
        deadline.abort(new DOMException("timeout", "TimeoutError"));
        throw new Error("不应落库的私密错误");
      }
      return { ruleId: "rule-1", evidenceSequences: [user[0]!] };
    },
    reply: index => "“我听到了。”" + (index === 1 ? propose(index) : ""),
  });
  assert.equal(await fixture.say("我已经封存了原稿。"), "initial");
  const traces = fixture.diagnostics();
  assert.deepEqual(traces.map(trace => trace.attempt), [1, 2, 3]);
  assert.ok(traces.every(trace => trace.abortReason === "CALL_TIMEOUT" && trace.rejectionCode === "CALL_TIMEOUT"));
  assert.doesNotMatch(JSON.stringify(traces), /私密|原稿/u);
  assert.equal(await fixture.say("窗外很冷。"), "second");
  assert.match(fixture.reviews.at(-1)!, /建议切换1/u);
  assert.equal(fixture.diagnostics().at(-1).freshAfterSequence, traces[0].freshAfterSequence);
});

test("具体出边独立核对，不能借同目标规则或另一条提名的依据转入错误分支", async t => {
  const f = setup(t, [
    { toStageId: "second", trigger: "用户交出蓝色凭证", exclude: "红色凭证" },
    { toStageId: "second", trigger: "用户交出红色凭证" },
    { toStageId: "third", trigger: "用户回收凭证" },
  ], {
    review: async ({ user }, index) => ({ ruleId: index === 2 ? "rule-3" : "rule-1", evidenceSequences: [user.at(-1)!] }),
    reply: index => "“我在看。”" + propose(index, "third"),
  });
  assert.equal(await f.say("我交出了红色凭证。"), "initial");
  assert.equal(await f.say("我又交出了一张红色凭证。"), "initial");
  assert.equal(await f.say("我交出了蓝色凭证。"), "second");
  assert.equal(f.reviews.length, 3);
});

test("已驳回轮次和上个阶段的旧话不能借当前无关发言重复申请，重新发生后仍可回退", async t => {
  const f = setup(t, [{ toStageId: "second", trigger: "用户交回钥匙。" }], {
    next: [{ toStageId: "initial", trigger: "用户领取钥匙。" }],
    // 模拟错把旧正证和新背景合在一起申请，新鲜度必须落在核心事实。
    review: async ({ user }, index) => index === 1 ? null : { ruleId: "rule-1", evidenceSequences: user,
      background: user.filter(id => id !== (index % 2 === 0 ? user.at(-2) : user.at(-1))) },
    reply: index => "“嗯。”" + propose(index, index <= 3 ? "second" : "initial"),
  });
  assert.equal(await f.say("我刚交回了钥匙。"), "initial");
  assert.equal(await f.say("天快黑了。"), "initial");
  assert.equal(await f.say("我领取了另一把钥匙。我现在交回了钥匙。"), "second");
  assert.equal(await f.say("窗外很冷。"), "second");
  assert.equal(await f.say("我重新领取了钥匙。"), "initial");
});

for (const item of [
  { line: "我把原稿封存好了。", citeLater: true, expected: "initial" },
  { line: "刚才我没封存原稿。", citeLater: false, expected: "initial" },
  { line: "我撤回午饭的安排。", citeLater: false, expected: "second" },
]) {
  test("迟到重判只把待答来信用于核查更正 — " + item.line, { timeout: 12000 }, async t => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const f = setup(t, [{ toStageId: "second", trigger: "用户封存原稿。" }], {
      review: async ({ user, later }, index) => {
        if (index === 1) {
          entered.resolve();
          await release.promise;
        }
        return { ruleId: "rule-1", evidenceSequences: item.citeLater && later.length ? later : user };
      },
    });
    try {
      f.send("我已经封存了原稿。");
      await entered.promise;
      // 让第一轮的调度收尾先退出，直接写入待答消息时不主动派发下一轮。
      await new Promise<void>(resolve => setImmediate(resolve));
      const anchor = f.app.conversation.getWindowSceneState(f.roleId, f.windowId).lastMessageId!;
      const later = f.app.roleAccess.withStore(f.roleId, ({ business }) => business.submitMessage(f.roleId, f.windowId,
        { content: item.line, channel: "scene", sourcePlatform: "nowadays", submissionId: randomUUID() }).message);
      release.resolve();
      await f.app.conversation.waitForQuiescent(f.roleId);
      assert.equal(f.reviews.length, 2);
      assert.ok(f.reviews[1]!.includes("用户[待答]：" + JSON.stringify(item.line)));
      assert.equal(f.stage(), item.expected);
      f.app.roleAccess.withStore(f.roleId, ({ business: { db } }) => {
        const store = new StageVerificationStore(db, f.roleId);
        assert.equal(store.get(anchor)?.status, item.expected === "second" ? "applied" : "insufficient");
        if (item.expected === "second") assert.equal(store.getStageEntry(f.windowId).stageEnteredAfterSequence, later.sequence - 1);
      });
    } finally { release.resolve(); }
  });
}
