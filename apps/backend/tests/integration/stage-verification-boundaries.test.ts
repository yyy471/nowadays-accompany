import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { StageTransitionRule } from "../../src/domain/stage-card.js";
import { StageVerificationStore } from "../../src/storage/conversation/stage-verification-store.js";
import { createFixtureWithModel, deferred } from "../fixtures/conversation-fixture.js";

interface Evidence {
  user: number[];
  actor: number[];
  later: number[];
}

function setup(t: TestContext, transitions: StageTransitionRule[], options: {
  review: (lines: Evidence, index: number) => Promise<{ ruleId: string; evidenceSequences: number[] } | null>;
  reply?: (index: number) => string;
  next?: StageTransitionRule[];
}) {
  const reviews: string[] = [];
  let replies = 0;
  const fixture = createFixtureWithModel({
    async *stream(request) {
      if (request.system.includes("严格复核器（Verifier）")) {
        const prompt = String(request.messages[0]!.content);
        const find = (pattern: RegExp) => [...prompt.matchAll(pattern)].map(match => Number(match[1]));
        const decision = await options.review({
          user: find(/^#(\d+) 用户：/gmu), actor: find(/^#(\d+) 角色：/gmu),
          later: find(/^#(\d+) 用户\[待答\]：/gmu),
        }, reviews.push(prompt));
        yield { type: "text_delta", text: JSON.stringify({ approved: !!decision, ...decision }) };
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
  return { app, roleId, windowId, reviews, send, say, stage };
}

const propose = (index: number, to = "second") =>
  '[[nd:scene]]' + JSON.stringify({ stageProposal: { to, evidence: "建议切换" + index } }) + '[[/nd:scene]]';

test("强行批准不能把问句、转述、跳时、条件或角色编造的主角行动变成事实", async t => {
  const f = setup(t, [{ toStageId: "second", trigger: "用户封存原稿。", exclude: "旁人代办。" }], {
    review: async ({ user, actor }) => ({ ruleId: "rule-1", evidenceSequences: [user.at(-1)!, actor.at(-1)!] }),
    reply: index => "*你已经封存原稿。*" + propose(index),
  });
  const negatives = ["听说我封存了原稿。", "如果明天放晴，我就封存原稿。", "我封存过原稿吗？",
    "旁人代办封存原稿。", "我没封存原稿。", "转眼又过了三年。", "我上次封存过原稿。", "接下来呢？"];
  for (const line of negatives) assert.equal(await f.say(line), "initial", line);
  assert.equal(await f.say("我亲手封存了原稿。"), "second");
  assert.equal(f.reviews.length, negatives.length + 1);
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
    review: async ({ user }, index) => index === 1 ? null : { ruleId: "rule-1", evidenceSequences: user },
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
