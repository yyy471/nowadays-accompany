import assert from "node:assert/strict";
import test from "node:test";
import { summarySupported } from "../../src/domain/summary-evidence.js";

test("口语计价保留计费单位，不能为总额、别的币种或实物作证", () => {
  const source = () => "船主开价四十五块一小时，没订船。";
  assert.ok(summarySupported("报价45元/小时。", source));
  assert.ok(summarySupported("只问到四十五元每小时。", source));
  assert.ok(summarySupported("每小时45元。", source));
  assert.ok(summarySupported("报价45元/小时。", () => "一小时四十五元。"));
  for (const text of ["花了45元。", "报价45元一天。", "每小时45美元。", "标价四十块一小时。"]) {
    assert.equal(summarySupported(text, source), false);
  }
  assert.equal(summarySupported("材料费15元。", () => "备好十五块木料。"), false);
  assert.equal(summarySupported("日租15元/天。", () => "搬了十五块一天的工还没干完。"), false);
  assert.equal(summarySupported("运费15元/天。", () => "每天十五块石板。"), false);
  assert.ok(summarySupported("每份五块饼干。", () => "饼干留在袋里。"));
});
