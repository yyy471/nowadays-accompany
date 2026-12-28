// 对话演出引擎与历史检索纯逻辑测试。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from "node:test";
import assert from "node:assert/strict";
import * as perfModule from "../src/conversation/performance.ts";
import * as historyModule from "../src/conversation/history.ts";
import * as fixturesModule from "../src/conversation/fixtures.ts";

const loadPerf = async () => perfModule;
const loadHistory = async () => historyModule;
const loadFixtures = async () => fixturesModule;

/** 手动时钟：推进时间并按到期顺序触发引擎定时器。 */
function manualClock() {
  let elapsed = 0;
  const queue = [];
  return {
    setTimeout(fn, ms) {
      const id = queue.length;
      queue.push({ id, at: elapsed + ms, fn });
      return id;
    },
    clearTimeout(id) {
      const index = queue.findIndex(entry => entry.id === id);
      if (index >= 0) queue.splice(index, 1);
    },
    run(ms) {
      elapsed += ms;
      const due = queue
        .filter(entry => entry.at <= elapsed)
        .sort((left, right) => left.at - right.at);
      for (const entry of due) {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        entry.fn();
      }
    }
  };
}

const create = async ({ scenario } = {}) => {
  const { ConversationPerformance } = await loadPerf();
  const clock = manualClock();
  const engine = new ConversationPerformance({ scenario, clock });
  return { engine, clock };
};

test("发送后首段自动出现，逐句推进到末段后恢复输入框", async () => {
  const { engine, clock } = await create();
  const before = engine.snapshot().messages.length;
  assert.equal(engine.send("今天有点累"), true);
  const sent = engine.snapshot();
  assert.ok(sent.activeId !== null, "发送后处于回复中");
  assert.equal(sent.messages.length, before + 1, "先加入用户消息");
  assert.equal(sent.canAdvance, false);

  clock.run(440);
  let snap = engine.snapshot();
  assert.equal(snap.messages.length, before + 2, "首段自动出现");
  assert.ok(snap.messages.at(-1).text.length > 0);
  assert.equal(snap.canAdvance, false, "首段就绪后等待下一段");

  clock.run(700);
  snap = engine.snapshot();
  assert.equal(snap.canAdvance, true, "动作段已就绪可推进");
  assert.equal(engine.advance(), true);
  snap = engine.snapshot();
  assert.ok(snap.messages.at(-1).actionVisible, "推进显示动作文字");

  clock.run(700);
  snap = engine.snapshot();
  assert.equal(snap.canAdvance, true, "末段已就绪");
  assert.equal(engine.advance(), true);
  snap = engine.snapshot();
  assert.equal(snap.activeId, null, "末段显示后回复结束，输入框可恢复");
  assert.equal(snap.canAdvance, false);
});

test("单句回复首段显示即恢复输入框", async () => {
  const { engine, clock } = await create({ scenario: "single" });
  assert.equal(engine.send("你好"), true);
  clock.run(440);
  const snap = engine.snapshot();
  assert.equal(snap.activeId, null, "单句回复自动展示首段后结束");
  assert.ok(snap.messages.at(-1).text.length > 0);
});

test("回复失败显示终态并恢复输入框，不产生可展示句段", async () => {
  const { engine, clock } = await create({ scenario: "failure" });
  const before = engine.snapshot().messages.length;
  assert.equal(engine.send("你好"), true);
  clock.run(480);
  const snap = engine.snapshot();
  assert.equal(snap.activeId, null);
  assert.equal(snap.error.length > 0, true);
  assert.equal(snap.messages.length, before + 1, "只保留用户消息，无回复句段");
});

test("中断回复保留已生成段落并标记未说完", async () => {
  const { engine, clock } = await create({ scenario: "interrupted" });
  assert.equal(engine.send("你好"), true);
  clock.run(440);
  clock.run(700);
  let snap = engine.snapshot();
  assert.equal(snap.canAdvance, true, "中断后已确定段落可推进");
  assert.equal(engine.advance(), true);
  snap = engine.snapshot();
  assert.equal(snap.activeId, null);
  assert.equal(snap.messages.at(-1).status, "interrupted");
});

test("过场图从回复发起，绑定整轮句段区间并异步完成", async () => {
  const { engine, clock } = await create();
  engine.send("今天有点累");
  clock.run(440);
  clock.run(700);
  engine.advance();
  clock.run(700);
  engine.advance();
  const messageId = engine.snapshot().messages.at(-1).messageId;
  assert.equal(engine.requestScene(messageId, "background"), true);
  let snap = engine.snapshot();
  assert.equal(snap.scenes[0].status, "generating");
  assert.equal(snap.scenes[0].start, 0);
  assert.equal(snap.scenes[0].end, 2, "区间取首段到末段");
  clock.run(1400);
  snap = engine.snapshot();
  assert.equal(snap.scenes[0].status, "succeeded");
  assert.equal(snap.scenes[0].source, "manual");
});

test("场景失败保持失败状态，不影响文字阅读", async () => {
  const { engine, clock } = await create({ scenario: "scene-failure" });
  engine.send("今天有点累");
  clock.run(440);
  clock.run(700);
  engine.advance();
  clock.run(700);
  engine.advance();
  const messageId = engine.snapshot().messages.at(-1).messageId;
  engine.requestScene(messageId, "full_scene");
  clock.run(1400);
  const snap = engine.snapshot();
  assert.equal(snap.scenes[0].status, "failed");
  assert.ok(snap.messages.at(-1).text.length > 0, "失败后已显示台词仍可读");
});

test("历史检索：按日统计、命中与片段上下文", async () => {
  const { buildDays, daySessions, daySnippets, findHits, dotTier, rangesFor, termsFor, SESSION_GAP_MS } = await loadHistory();
  const { seedMessages } = await loadFixtures();
  const rows = seedMessages(Date.now()).map((message, index) => ({
    id: index + 1,
    messageId: `seed-${index + 1}`,
    segmentId: `seed-${index + 1}-0`,
    ordinal: 0,
    role: message.role,
    text: message.text,
    action: message.action,
    actionVisible: Boolean(message.action),
    sprite: null,
    status: "completed",
    createdAt: message.createdAt
  }));

  const days = buildDays(rows);
  assert.ok(days.length > 1, "跨多天生成历史");
  assert.ok(days.every(day => day.count >= 1));

  const hits = findHits(rows, "咖啡");
  assert.ok(hits.length > 0, "命中示例素材中的词");
  assert.deepEqual(termsFor(" 杯 子 "), ["杯", "子"]);

  const ranges = rangesFor("我端着一杯咖啡，杯子是热的。", "杯子");
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0][0] > 0, true);

  const key = days.at(-1).key;
  const cards = daySnippets(rows, key, "");
  assert.ok(cards.length >= 1, "最近一天有可展示片段");
  assert.equal(cards[0].lines.some(line => line.main), true);
  assert.ok([1, 2, 3].includes(dotTier(5)));

  const base = new Date(2026, 10, 9, 10, 0, 0, 0).getTime();
  const dayKeyStr = "2026-11-09";
  const sampleRows = [
    { id: 1, messageId: "u1", segmentId: "u1-0", ordinal: 0, role: "user", text: "早安", action: "", actionVisible: false, sprite: null, status: "completed", createdAt: base },
    { id: 2, messageId: "a1", segmentId: "a1-0", ordinal: 0, role: "assistant", text: "第一句", action: "抬头看你", actionVisible: true, sprite: null, status: "completed", createdAt: base + 60_000 },
    { id: 3, messageId: "a1", segmentId: "a1-1", ordinal: 1, role: "assistant", text: "第二句", action: "", actionVisible: false, sprite: null, status: "interrupted", createdAt: base + 61_000 },
    { id: 4, messageId: "u2", segmentId: "u2-0", ordinal: 0, role: "user", text: "继续聊", action: "", actionVisible: false, sprite: null, status: "completed", createdAt: base + 61_000 + SESSION_GAP_MS + 60_000 },
    { id: 5, messageId: "a2", segmentId: "a2-0", ordinal: 0, role: "assistant", text: "好呀", action: "", actionVisible: false, sprite: null, status: "completed", createdAt: base + 61_000 + SESSION_GAP_MS + 120_000 },
  ];
  const midnight = new Date(2026, 10, 10).getTime();
  const overnight = daySessions([{ ...sampleRows[0], createdAt: midnight - 1000 }, { ...sampleRows[1], createdAt: midnight }]);
  assert.deepEqual(overnight.map(session => session.key), ['2026-11-09', '2026-11-10'], '连续浏览时跨午夜另起时段');
  const sessions = daySessions(sampleRows, dayKeyStr);
  assert.equal(sessions.length, 2, "超过 45 分钟拆分为两个时段");
  assert.equal(sessions[0].messageCount, 2, "同 messageId 多句段合并为一条消息");
  assert.equal(sessions[0].entries[1].targetId, 2, "targetId 取消息首段");
  assert.equal(sessions[0].entries[1].segments.length, 2, "保留该消息全部句段");
  assert.equal(sessions[0].entries[1].status, "interrupted", "任一句段中断则传递未说完状态");
  assert.equal(sessions[1].entries.length, 2, "连续时段保留全部消息");
});
