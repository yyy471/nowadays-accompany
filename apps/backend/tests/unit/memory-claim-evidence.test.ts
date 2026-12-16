import assert from "node:assert/strict";
import test from "node:test";
import { groundMessageClaim } from "../../src/application/memory/memory-claim-evidence.js";

test("只有本人的公开台词可以作为承诺依据，保留带引号或被分成多句的实际承诺", () => {
  for (const [body, text, publishedReply, expected] of [
    ["“我负责缝补。”", "“我负责缝补。”", true, "commitment"],
    ["我答应记住“月白”的名字。", "我答应记住“月白”的名字。", true, "commitment"],
    ["我负责缝补。下周三之前一定亲自交给你。", "我负责缝补。下周三之前一定亲自交给你。", true, "commitment"],
    ["林姐：“我负责缝补。”", "我负责缝补。", true, "commitment"],
    ["小严：“我负责缝补。”", "我负责缝补。", true, "shared_detail"],
    ["你说过“我负责缝补。”", "我负责缝补。", true, "shared_detail"],
    ["老王说：“我答应送海报。”", "我答应送海报", true, "shared_detail"],
    ["*她刚刚想起了那封信。*", "她刚刚想起了那封信", true, "shared_detail"],
    ["“你答应缝补吗？”", "你答应缝补吗", true, "shared_detail"],
    ["我没答应缝补。", "答应缝补", true, "shared_detail"],
    ["你答应缝补的。", "答应缝补", true, "shared_detail"],
    ["我打算先试试看。", "先试试看", true, "shared_detail"],
    ["我答应不把这事告诉别人。", "我答应不把这事告诉别人。", true, "commitment"],
    ["我负责缝补。", "我负责缝补。", false, "impression"],
  ] as const) {
    const grounded = groundMessageClaim(
      { kind: "commitment", text, evidenceId: "m1" },
      { sender: "assistant", body, publishedReply },
      [{ fromChar: 0, toChar: Array.from(body).length }], "林姐",
    );
    assert.equal(grounded.kind, expected, body);
  }
});

test("核对分片时只认本片的正文，码点偏移和引用前缀不把否定改为同意", () => {
  const body = "🎨等一等。我们并没有说好这件事。";
  const source = { sender: "user" as const, body };
  const ranges = [{ fromChar: 6, toChar: Array.from(body).length }];
  const quote = groundMessageClaim({ kind: "user_quote", text: "说好", evidenceId: "m1" }, source, ranges, "林姐");
  assert.equal(quote.quoteContext, "我们并没有说好这件事。");
  assert.throws(() => groundMessageClaim(
    { kind: "user_quote", text: "等一等", evidenceId: "m1" }, source, ranges, "林姐",
  ), { code: "MEMORY_OPERATION_INVALID" });
  const mismatch = groundMessageClaim(
    { kind: "commitment", text: "已经说好", evidenceId: "m1" }, source, ranges, "林姐",
  );
  assert.equal(mismatch.kind, "impression");
  assert.equal(mismatch.quoteContext, undefined);
});
