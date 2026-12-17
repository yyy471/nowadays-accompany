import assert from "node:assert/strict";
import test from "node:test";
import { IncrementalSegmentAssembler } from "../../src/domain/incremental-segment-assembler.js";
import { segmentMessage, type MessageSegmentDraft } from "../../src/domain/message-segments.js";

function* cuts(length: number) {
  for (let i = 0; i <= length; i++) yield [i, length];
  yield Array.from({ length }, (_, i) => i + 1);
  let seed = 0x731;
  for (let i = 0; i < 16; i++) {
    const offsets: number[] = [];
    for (let end = 0; end < length;) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      end = Math.min(length, end + 1 + seed % 9);
      offsets.push(end);
    }
    yield offsets;
  }
}

function verify(text: string, mode: "chat" | "story", breaks: number[] = [],
  expected = segmentMessage(text, mode, breaks, "阿澄")) {
  for (const offsets of cuts(text.length)) {
    const parser = new IncrementalSegmentAssembler(mode, "阿澄");
    const result: MessageSegmentDraft[] = [];
    let start = 0, published = 0;
    for (const end of offsets) {
      const next = parser.push({ text: text.slice(start, end),
        breakOffsets: breaks.filter(offset => offset >= start && offset <= end) });
      assert.ok(next.publishedEnd >= published && next.publishedEnd <= end);
      assert.equal(next.pendingLength, end - next.publishedEnd);
      for (const segment of next.settled) {
        assert.ok(segment.startOffset >= published && segment.endOffset <= next.publishedEnd);
        assert.equal(text.slice(segment.startOffset, segment.endOffset), segment.text);
        result.push(segment);
      }
      assert.deepEqual(result, expected.slice(0, result.length), text + " / " + offsets.join(","));
      published = next.publishedEnd;
      start = end;
    }
    const last = parser.finish();
    assert.equal(last.pendingLength, 0);
    assert.equal(last.publishedEnd, text.length);
    assert.deepEqual([...result, ...last.settled], expected, text + " / " + offsets.join(","));
    assert.deepEqual(parser.finish().settled, []);
  }
}

test("任意 UTF-16 切点、逐字和随机分片均沿用自然句段归属和单调前缀", () => {
  for (const mode of ["chat", "story"] as const) {
    for (const text of [
      "“好”两个字，她说得很轻。\n「嗯」这行字写歪了。",
      "纸条上写着：「明天见。」\n她把写着“明天见”的便条压在杯底。",
      "“好。”\n（她转过身。）“你说「是吗？」我听见了。”",
      "店员：「请进。」「靠窗还有空位。」 *她点头*『好呀。』\n阿澄：“谢谢。”",
      "（她摸了摸口袋（空的）。）*她**轻轻**推开门。*“来了。”",
      "旁白：她低下头。台词：走吧。\r\n【旁白】她挥了挥手。",
      "早。今天去哪里？\n嗯。我知道了，我会去的。\n*轻轻点头。又笑了。*",
      "【旁白】\n\n旁白：\n店员：「第一行。」\r\n「换行后说话人重置。」",
      "打开 `a.b`，再点[说明](https://example.com/a)。\n**阿澄**：“好了。”",
      "# 门口\n“等一下。”*我推开门。*“进来吧。”",
      "| 项目 | 值 |\n| --- | --- |\n| 文字 | 好。 |",
      "名称 | 值\n--- | ---\n台词 | “好。”",
      "```ts\nconst x = '你好。';\n```",
      "- 第一项。\n- 第二项。", "1. 第一项。\n2. 第二项。", "{\n  \"name\": \"好。\"\n}", "<note>\n（雨）\n</note>",
    ]) verify(text, mode);
    const text = "店员：「你好🧳，请进来。」\n*抬手🌻挥了挥*";
    verify(text, mode, [text.indexOf("🧳"), text.indexOf("，"), text.indexOf("挥")]);
    verify(text, mode, [text.indexOf("🧳") + 1], segmentMessage(text, mode, [], "阿澄"));
    for (const block of ["| 甲 | 乙 |\n| --- | --- |\n| 一 | 二 |", "```js\nlet a = 1;\n```"]) {
      const prefix = "“请看这里。”\n";
      verify(prefix + block, mode, [], [...segmentMessage(prefix, mode), {
        ordinal: 1, kind: "speech", text: block, startOffset: prefix.length, endOffset: prefix.length + block.length,
      }]);
    }
  }
});

test("闭引号须等书面后缀消歧，新动作和下一句可以立刻定界", () => {
  for (const suffix of ["二字", "两个字", "几个字", "这行字", "的字样", "按钮"]) {
    const parser = new IncrementalSegmentAssembler();
    for (const char of "“好。”" + suffix) assert.equal(parser.push({ text: char }).publishedEnd, 0);
    const text = "“好。”" + suffix + "写在纸上。";
    assert.deepEqual(parser.push({ text: "写在纸上。", final: true }).settled, segmentMessage(text));
  }
  for (const following of ["\n", "（", "*", "她", "「"]) {
    const parser = new IncrementalSegmentAssembler();
    assert.equal(parser.push({ text: "“好。”" }).publishedEnd, 0);
    assert.deepEqual(parser.push({ text: following }).settled.map(s => s.text), ["好。"]);
    parser.discardUnpublished();
    assert.deepEqual(parser.finish().settled, []);
  }
});

test("明确的隐藏分隔只确认紧邻的独立闭符，不冲刷半个书面后缀、未完动作或代码", () => {
  for (const text of ["“好。”两", "纸条上写着：「好。」", "还没说完", "*她挥手", "~~~\n“好。”"]) {
    const parser = new IncrementalSegmentAssembler();
    parser.push({ text });
    assert.equal(parser.settleBeforeControlBlock().publishedEnd, 0);
    parser.discardUnpublished();
    assert.deepEqual(parser.finish().settled, []);
  }
});

test("只计新增扫描和交给参考解析器的尾部，长行与长回复均接近线性", () => {
  for (const text of ["“" + "待续。".repeat(8000), "“好。”*挥手*「再见。」\n".repeat(2000),
    "这是一句已经足够长的对白。".repeat(2000), "普通长行".repeat(8000),
    "【旁白】\n旁白：\n\n".repeat(1000) + "「好了。」\n"]) {
    const parser = new IncrementalSegmentAssembler();
    let end = 0;
    for (let i = 0; i < text.length; i++) end = parser.push({ text: text[i]! }).publishedEnd;
    if (!text.endsWith("\n") && !text.endsWith("对白。")) assert.equal(end, 0);
    else assert.ok(end >= text.length - 32);
    parser.finish();
    assert.ok(parser.scannedLength >= text.length);
    assert.ok(parser.scannedLength < 8 * text.length);
    assert.ok(parser.scannedLength < text.length * (text.length + 1) / 200);
  }
});
