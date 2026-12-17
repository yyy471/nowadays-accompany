import assert from "node:assert/strict";
import test from "node:test";
import { InlineThinkTagParser, parseInlineThinkTags, type InlineThinkTagOptions } from "../../src/domain/inline-think-tags.js";

const open = "<nd-continuity>";
const close = "</nd-continuity>";
const options = { continuity: true };
const long = "🐾".repeat(257);

test("continuity_unclosed_is_bounded", () => {
  const parser = new InlineThinkTagParser(options);
  assert.equal(parser.push(open + "a".repeat(1_000_000)).fault, "CONTINUITY_BLOCK_TOO_LONG");
  assert.equal(parser["buffer"].length, 0);
  assert.equal(parser.truncatedCount, 1);
  const short = new InlineThinkTagParser(options);
  short.push(open + "未完[[nd:scene]]");
  assert.equal(short.flush().fault, "CONTINUITY_BLOCK_UNCLOSED");
  assert.equal(short.push("后续").text, "");
});

test("continuity_closed_in_same_chunk_checks_length", () => {
  const safe = "🐾".repeat(256);
  assert.equal(parseInlineThinkTags(open + safe + close + "答".repeat(100_000), options).text.length, 100_000);
  const result = parseInlineThinkTags("先" + open + long + close + "后", options);
  assert.equal(result.text, "先");
  assert.equal(result.fault, "CONTINUITY_BLOCK_TOO_LONG");
  assert.equal(parseInlineThinkTags(open + "一".repeat(180) + open + "二".repeat(80) + close.repeat(2), options).fault,
    "CONTINUITY_BLOCK_TOO_LONG");
});

test("continuity_overflow_never_leaks_next_chunk", () => {
  const parser = new InlineThinkTagParser(options);
  assert.equal(parser.push("安全" + open + long).text, "安全");
  for (const chunk of ["秘密", "[[nd:sprite=smile]]", close, "假正文"]) assert.equal(parser.push(chunk).text, "");
  assert.equal(parser.flush().text, "");
  assert.equal(parser.truncatedCount, 1);
});

test("continuity_nested_depth_is_bounded", () => {
  assert.equal(parseInlineThinkTags(open.repeat(4) + close.repeat(4) + "好", options).text, "好");
  const result = parseInlineThinkTags(open.repeat(5) + close.repeat(5) + "泄露", options);
  assert.equal(result.fault, "CONTINUITY_NESTING_EXCEEDED");
  assert.equal(result.text, "");
});

test("continuity_all_split_points_are_equivalent", () => {
  const samples = [
    "前" + open + "a🐾\r\n" + open + "b" + close + "</ND-CONTINUITY" + " ".repeat(100) + ">\r\n后",
    open + "🐾".repeat(256) + close + "好",
    "甲" + open + long + close + "安全？", open.repeat(5) + "秘密", "甲" + open + "秘密[[nd:scene]]{}",
    "<ND-CONTINUITY kind='甲'>未闭合</nd-cont", "甲<nd-cont", open + "a".repeat(256) + "<n",
    "前<think>草稿</think>\r\n" + open + "甲<非标签>乙" + close + "后",
    open + "甲".repeat(230) + "</nd-continuity" + " ".repeat(50) + "假" + close,
    open + open + "</nd-continuity" + " ".repeat(240) + ">" + close,
    "甲<nd-continuity " + "长".repeat(33) + ">绝密" + close,
    "甲<nd-continuity " + "🐾".repeat(32) + ">草稿" + close + "乙",
  ];
  const parse = (chunks: string[], opts: InlineThinkTagOptions) => {
    const parser = new InlineThinkTagParser(opts);
    const parts = [...chunks.map(c => parser.push(c)), parser.flush()];
    return { text: parts.map(p => p.text).join(""), fault: parts.find(p => p.fault)?.fault,
      stripped: parser.strippedCount, truncated: parser.truncatedCount };
  };
  for (const sample of samples) {
    const expected = parse([sample], options);
    for (let i = 0; i <= sample.length; ++i) {
      assert.deepEqual(parse([sample.slice(0, i), sample.slice(i)], options), expected, "切点 " + i);
    }
    assert.deepEqual(parse(sample.split(""), options), expected);
  }
});

test("continuity_disabled_thinking_still_strips_record", () => {
  const literal = "<think>保留</think>";
  const result = parseInlineThinkTags(literal + open + "🐾" + close + "答", { ...options, enabled: false, maxContinuityLength: 1 });
  assert.equal(result.text, literal + "答");
});
