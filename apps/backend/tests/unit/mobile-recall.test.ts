import assert from "node:assert/strict";
import test from "node:test";
import { selectMobileRecall, type RecallCandidate } from "../../src/domain/mobile-recall.js";

const older = (...texts: string[]): RecallCandidate[] => texts.map((text, index) => ({
  text, messageId: String(index), source: "手机短信", createdAt: "2026-01-01T00:00:00Z",
}));

test("简短改口排除相邻的旧约定和承诺，跨近期边界仍生效，不抹掉无关偏好", () => {
  for (const change of ["取消了。", "算了。", "不去了。", "那我们还是不去了吧！"]) {
    const rows = ["我答应带一把伞。", "说好明天去看花。", "我喜欢桂花茶。"];
    for (const cut of [0, 1, 2]) {
      const all = [change, ...rows];
      const selected = selectMobileRecall(older(...all.slice(cut)), all.slice(0, cut).reverse(), "约好去看花", "");
      assert.deepEqual(selected.map(row => row.text), ["我喜欢桂花茶。"]);
    }
  }
  const old = older("明天约好去游泳。");
  assert.deepEqual(selectMobileRecall(old, ["取消了？"], "", ""), old);
});

test("重要原话有数量上限，近期和保留通话中已经出现的原话不再重复", () => {
  const rows = older("我喜欢桂花茶。", "我最爱吃甜橙。", ...Array.from({ length: 12 }, (_, index) => "我喜欢彩色卡片" + index));
  const selected = selectMobileRecall(rows, ["我喜欢桂花茶"], "", "对方：我最爱吃甜橙。");
  assert.equal(selected.length, 6);
  assert.ok(selected.every(row => row.text.startsWith("我喜欢彩色卡片")));
});
