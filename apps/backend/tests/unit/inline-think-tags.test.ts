import assert from "node:assert/strict";
import test from "node:test";
import { InlineThinkTagParser, parseInlineThinkTags, type InlineThinkTagOptions } from "../../src/domain/inline-think-tags.js";

const open = "<nd-continuity>";
const close = "</nd-continuity>";
const options = { continuity: true };
const long = "🐾".repeat(257);

test("continuity_unclosed_is_bounded", () => {
  const parser = new InlineThinkTagParser(options);
  assert.equal(parser.push(open + "a".repeat(1_000_000)).text, "");
  assert.equal(parser.sawOverflow, true);
  assert.equal(parser.flush().fault, "CONTINUITY_BLOCK_TOO_LONG");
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
  assert.equal(result.text, "先后");
  assert.equal(result.fault, undefined);
  assert.equal(result.truncatedCount, 1);
  assert.equal(parseInlineThinkTags(open + "一".repeat(180) + open + "二".repeat(80) + close.repeat(2) + "正文", options).text, "正文");
});

test("continuity_overflow_never_leaks_next_chunk", () => {
  const parser = new InlineThinkTagParser(options);
  assert.equal(parser.push("安全" + open + long).text, "安全");
  for (const chunk of ["秘密", "[[nd:sprite=smile]]", open, "内层", close, "仍然私密"]) assert.equal(parser.push(chunk).text, "");
  assert.equal(parser.push(close + "外层闭合才公开").text, "外层闭合才公开");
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
  const crossed = "前<think>" + open + long + "</think>绝密" + close + "仍在思考</think>后";
  assert.equal(parseInlineThinkTags(crossed, options).text, "前后");
  const samples = [
    crossed,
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

test("think_overlong_and_nested_never_leak_across_chunks", () => {
  // P0-1：超长思考块在跨分片超过上限后绝不复位泄漏草稿，闭合后正常放行可见回答。
  const overlong = new InlineThinkTagParser({ enabled: true, maxBlockLength: 64 });
  assert.equal(overlong.push("<think>" + "草".repeat(120)).text, "");
  assert.equal(overlong.push("草稿余段</think>可见回答").text, "可见回答");
  assert.equal(overlong.flush().text, "");
  assert.equal(overlong.truncatedCount, 1);

  // 未闭合超长思考块到流结束也不外泄任何字符。
  const unclosed = new InlineThinkTagParser({ enabled: true, maxBlockLength: 64 });
  assert.equal(unclosed.push("<think>" + "秘".repeat(120)).text, "");
  assert.equal(unclosed.push("后续秘密").text, "");
  assert.equal(unclosed.flush().text, "");

  // 嵌套思考标签在任意切分点下均不外泄外层草稿余段。
  const nested = "<think>外<think>内</think>外余</think>答";
  assert.equal(parseInlineThinkTags(nested).text, "答");
  for (let i = 0; i <= nested.length; i++) {
    const parser = new InlineThinkTagParser();
    const out = parser.push(nested.slice(0, i)).text + parser.push(nested.slice(i)).text + parser.flush().text;
    assert.equal(out, "答", "split@" + i);
  }

  // Gate 1 (P0-01)：<thought>/<thinking> 任意切分与超长属性（含 >2048 字符）及嵌套长属性标签零泄漏
  for (const sample of [
    "<thought>私有草稿</thought>正文",
    "<thinking>私有草稿</thinking>正文",
    `<think attr="${"a".repeat(300)}">隐藏草稿</think>正文`,
    `<think attr="${"x".repeat(2050)}">SECRET</think>正文`,
    `<thought attr="${"x".repeat(2050)}">SECRET</thought>正文`,
    `<thinking attr="${"x".repeat(2050)}">SECRET</thinking>正文`,
    `<think attr="${"x".repeat(2050)}">外<think attr="${"y".repeat(2050)}">内</think>外余</think>正文`,
  ]) {
    assert.equal(parseInlineThinkTags(sample).text, "正文", sample.slice(0, 24));
    for (const cut of [1, 2, 3, 4, 5, 10, 40, sample.indexOf(">"), Math.floor(sample.length / 2), sample.length - 4]) {
      if (cut < 0 || cut > sample.length) continue;
      const parser = new InlineThinkTagParser();
      const out = parser.push(sample.slice(0, cut)).text + parser.push(sample.slice(cut)).text + parser.flush().text;
      assert.equal(out, "正文", `sample@${cut}`);
    }
  }
});
