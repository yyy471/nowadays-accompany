import assert from "node:assert/strict";
import test from "node:test";
import { InlineCaptureTagParser, parseInlineCaptureTags } from "../../src/domain/inline-capture-tags.js";
import { InlineSceneTagParser } from "../../src/domain/inline-scene-tags.js";
import { InlinePerformanceTagParser } from "../../src/domain/inline-performance-tags.js";

test("InlineCaptureTagParser 流式分片剥离并在嵌套前缀边界安全放行", () => {
  const parser = new InlineCaptureTagParser({
    specs: [
      { itemId: "status", open: "<status>", close: "</status>" },
      { itemId: "panel", open: "[stat]", close: "[/stat]" },
    ],
  });
  const chunks = [
    "她抬起头<",
    "sta",
    "tus>HP: 80/100\n",
    "MP: 30</stat",
    "us>看着你。普通尖括号 < 测试与[[nd:sprite=smile]]微笑[st",
    "at]等级 3[/stat]。",
  ];
  let visible = "";
  const captures: Array<{ itemId: string; content: string }> = [];
  for (const part of chunks) {
    const out = parser.push(part);
    visible += out.text;
    captures.push(...out.captures);
  }
  const tail = parser.flush();
  visible += tail.text;
  captures.push(...tail.captures);

  assert.equal(visible, "她抬起头看着你。普通尖括号 < 测试与[[nd:sprite=smile]]微笑。");
  assert.deepEqual(captures, [
    { itemId: "status", content: "HP: 80/100\nMP: 30" },
    { itemId: "panel", content: "等级 3" },
  ]);
});

test("InlineCaptureTagParser 未闭合块与超长块安全丢弃且不泄漏给气泡", () => {
  const unclosed = parseInlineCaptureTags("正常正文。<status>未闭合的泄露", {
    specs: [{ itemId: "status", open: "<status>", close: "</status>" }],
  });
  assert.equal(unclosed.text, "正常正文。");
  assert.deepEqual(unclosed.captures, []);
  assert.equal(unclosed.truncatedCount, 1);

  const oversized = parseInlineCaptureTags("前段<status>" + "x".repeat(300) + "后段", {
    specs: [{ itemId: "status", open: "<status>", close: "</status>" }],
    maxBlockLength: 64,
  });
  assert.equal(oversized.text, "前段");
  assert.equal(oversized.truncatedCount, 1);
});

test("InlineSceneTagParser -> InlineCaptureTagParser -> InlinePerformanceTagParser 串联顺序不互相干扰", () => {
  const sceneParser = new InlineSceneTagParser();
  const captureParser = new InlineCaptureTagParser({
    specs: [{ itemId: "st", open: "<status>", close: "</status>" }],
  });
  const perfParser = new InlinePerformanceTagParser({
    spriteWhitelist: new Set(["happy"]),
  });

  const raw = '[[nd:sprite=happy]]你好呀<status>HP: 100</status>[[nd:scene]]{"custom":{"hp":"100"}}[[/nd:scene]]';
  const s1 = sceneParser.push(raw);
  const c1 = captureParser.push(s1.text);
  const p1 = perfParser.push(c1.text);
  const s2 = sceneParser.flush();
  const c2 = captureParser.push(s2.text);
  const c3 = captureParser.flush();
  const p2 = perfParser.push(c2.text + c3.text);
  const p3 = perfParser.flush();

  const text = p1.text + p2.text + p3.text;
  assert.equal(text, "你好呀");
  assert.equal(s1.patches.length + s2.patches.length, 1);
  assert.deepEqual([...c1.captures, ...c2.captures, ...c3.captures], [
    { itemId: "st", content: "HP: 100" },
  ]);
  assert.equal([...p1.directives, ...p2.directives, ...p3.directives][0]?.sprite, "happy");
});
