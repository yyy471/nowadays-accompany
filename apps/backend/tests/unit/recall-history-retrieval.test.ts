import assert from "node:assert/strict";
import test from "node:test";
import { rankRecallHistory, type RecallHistoryInput, type RecallHistoryRow } from "../../src/application/conversation/recall-history-retrieval.js";

function message(id: string, sequence: number, content: string): RecallHistoryRow {
  return { id, evidenceId: null, windowId: "one", occurredAt: `2026-12-01T08:${String(sequence).padStart(2, "0")}:00.000Z`,
    sequence, sender: "user", channel: sequence === 1 ? "scene" : "phone", content, status: "completed" };
}

function rank(input: RecallHistoryInput, history: RecallHistoryRow[], currentTexts: string[] = [],
  references: Array<{ sourceId: string; targetId: string }> = []) {
  const containsTerm = (row: RecallHistoryRow, terms: readonly string[]) => terms.some((term) => row.content.includes(term));
  return rankRecallHistory({ input, currentTexts, currentReferences: [], reader: {
    byIds: (ids, evidenceIds) => history.filter(({ id, evidenceId }) => ids.includes(id) || evidenceId !== null && evidenceIds.includes(evidenceId)),
    byTerms: (terms) => history.filter((row) => containsTerm(row, terms)),
    linked: (ids) => references.filter(({ sourceId, targetId }) => ids.includes(sourceId) || ids.includes(targetId)),
    later: (anchor, terms) => history.filter((row) => row.sequence > anchor.sequence && containsTerm(row, terms)),
    nextUser: (anchor) => history.find((row) => row.sender === "user" && row.sequence > anchor.sequence && row.sequence <= anchor.sequence + 3),
  } });
}

test("长问句补足工具别名，局部同词的别处更正不附到已有原话", () => {
  const original = message("original", 1, "我在八月替南风戏院约了陆邮的座，票根夹在样书里。");
  const wrongSubject = message("wrong-subject", 2, "我说错了，北岸戏院给陆邮留的是三号座。");
  const rightSubject = message("right-subject", 3, "我更正一下，南风戏院那两张其实是余湾的预留位。");
  const ranked = rank({ query: "早先说的风箱留票" }, [original, wrongSubject, rightSubject], [
    "我想核对一下，你还记得那个后来我特意让你记在茶桌清单上的南风戏院的票是谁的吗？",
  ]);
  assert.deepEqual(ranked.messages.map(({ id }) => id), [original.id]);
  assert.deepEqual(ranked.corrections.map(({ id }) => id), [rightSubject.id]);
  assert.equal(ranked.corrections[0]?.relation, "same_subject");
});

test("从最新名字沿实际引用查回旧原话，更正链保留先后及替换词", () => {
  const original = message("original", 1, "第一次提到的店叫水池书社，钥匙由我带。");
  const initial = message("initial", 2, "我说错了，店不是叫「水池书社」，是「微鸥书房」。");
  const latest = message("latest", 3, "我说错了，店不是叫「微鸥书房」，是「苔尾书斋」。");
  const unrelated = message("unrelated", 4, "我说错了，延安路的旧店叫「鹃声铺」。");
  for (const query of ["水池书社", "苔尾书斋"]) {
    const result = rank({ query }, [original, initial, latest, unrelated], [], [
      { sourceId: initial.id, targetId: original.id }, { sourceId: latest.id, targetId: initial.id },
    ]);
    assert.deepEqual(result.messages.map(({ id }) => id), [original.id]);
    assert.deepEqual(result.corrections.map(({ id }) => id), [latest.id, initial.id]);
    assert.equal(result.corrections[0]?.worldbookClue, "「苔尾书斋」");
    assert.equal(result.corrections[0]?.replacedText, "微鸥书房");
    assert.equal(result.corrections[0]?.channel, "phone");
    assert.deepEqual(new Set(result.corrections[0]?.anchors), new Set([original.id, initial.id]));
  }
});

test("紧接上一条用户原话的时间指代可回查，换了话题就不绑定", () => {
  const original = message("original", 1, "桥口那家叫「栀苇书室」。");
  const correction = message("correction", 3, "我刚才说错了，是「栀苇文库」。");
  const unrelated = message("unrelated", 2, "今天的报纸放楼下了。");
  const result = rank({ query: "栀苇书室" }, [original, correction]);
  assert.deepEqual(result.corrections.map(({ id, relation, correction, worldbookClue }) => [id, relation, correction, worldbookClue]),
    [["correction", "nearby", "possible_correction", "「栀苇文库」"]]);
  assert.deepEqual(rank({ query: "栀苇书室" }, [original, unrelated, correction]).corrections, []);
});

test("长更正优先返回最后的明确新称呼所在片段，可以按源偏移复查", () => {
  const original = message("original", 1, "风井巷老摊叫铜雀铺，牌子系书带。");
  const correction = message("correction", 2,
    `更正，铜雀铺是城西那间。${"这句是另一件事。".repeat(130)}风井巷老摊其实叫栖霞店，牌子要系在袖口。`);
  const result = rank({ query: "风井巷老摊" }, [original, correction]);
  const excerpt = result.corrections[0];
  assert.ok(excerpt && excerpt.offset > 0);
  assert.equal(excerpt.content, correction.content.slice(excerpt.offset, excerpt.nextOffset ?? undefined));
  assert.equal(excerpt.worldbookClue, "栖霞店");
  assert.match(excerpt.content, /风井巷老摊其实叫栖霞店/u);
});

test("按来源查阅与后续历史边界保留，引用反问留作后续发言", () => {
  const original = message("original", 1, "雾天时我把书套放进物资箱里。");
  const rhetorical = message("rhetorical", 2, "我说错了吗？要把物资箱一起寄走吗？");
  const unrelated = message("unrelated", 3, "到了榆湾戏院我会去找值班员。");
  const result = rank({ query: "榆湾戏院", sourceOnly: true, messageIds: [original.id] }, [original, rhetorical, unrelated], [], [
    { sourceId: rhetorical.id, targetId: original.id },
  ]);
  assert.deepEqual(result.messages.map(({ id }) => id), [original.id]);
  assert.deepEqual(result.corrections.map(({ id, correction }) => [id, correction]), [[rhetorical.id, "linked_followup"]]);
  assert.deepEqual(result.worldbookClues, []);
});
