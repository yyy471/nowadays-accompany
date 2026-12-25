import assert from "node:assert/strict";
import test from "node:test";
import { publicPlayerText, scanPlayerInput, statedSceneTime, type PlayerPart } from "../../src/domain/player-input.js";
import { replayDialogueFacts } from "../../src/domain/dialogue-facts.js";
import { stageSources } from "../../src/application/conversation/roleplay/stages/evidence-speech.js";
import { isLaterScene, nearbySceneTime } from "../../src/application/conversation/roleplay/time-scope.js";

test("自由输入识别常用对白和动作，按原文定位，不把嵌套转述认成独立原话", () => {
  for (const content of ["（我走了上去问道）你在干嘛", "(我走了上去问道) 你在干嘛", "*我走了上去问道* “你在干嘛”"]) {
    const parts = scanPlayerInput(content);
    assert.deepEqual(parts.map(p => [p.kind, p.text]), [["action", "我走了上去问道"], ["speech", "你在干嘛"]]);
    for (const p of parts) assert.equal(content.slice(p.from, p.to), p.text);
  }
  assert.equal(scanPlayerInput("你在干嘛")[0]?.kind, "speech");
  assert.deepEqual(scanPlayerInput("我笑着说道：“好久不见。”").map(p => p.kind), ["action", "speech"]);
  for (const text of ["他说：“行。”", "（我想了想】再等等", "我只是读出“她说「等我」”", "“还没说完"]) {
    assert.equal(scanPlayerInput(text)[0]?.text, text);
  }
  const content = "（我走了上去问道）你在干嘛";
  const stage = stageSources([{ sender: "user", sequence: 1, content, channel: "scene", created_at: "", round_key: "r", message_id: "m" }]);
  assert.deepEqual(stage.get(1)?.parts.map(p => [p.text, p.accompanying]), [["我走了上去问道", true], ["你在干嘛", false]]);
});

test("分段反复切换类型与位置后，完整保留公开顺序，心理没有可回查或可转述的正文", () => {
  const parts: PlayerPart[] = [{ kind: "speech", text: "先等等。" }, { kind: "action", text: "我举起手。" },
    { kind: "thought", text: "只给玩家的记录" }, { kind: "speech", text: "可以了。" },
    { kind: "scene", text: "傍晚" }];
  const text = publicPlayerText(parts);
  assert.equal(text, "“先等等。”（我举起手。）“可以了。”【场景：傍晚】");
  assert.deepEqual(scanPlayerInput(text).map(({kind, text}) => ({kind, text})), parts.filter(p => p.kind !== "thought"));
  assert.equal(publicPlayerText([parts[2]!]), "");
  assert.equal(publicPlayerText([{kind: "speech",text: " "}]), "");
  assert.equal(publicPlayerText([{kind: "speech", text: "“来啦。”"}, {kind: "action", text: "（我推门）"}]), "“来啦。”（我推门）");
  assert.equal(scanPlayerInput("（我心想，不能告诉他。）你来啦")[0]?.kind, "thought");
  assert.notEqual(publicPlayerText([{kind: "action",text:"好"}]), publicPlayerText([{kind:"speech",text:"好"}]));
});

test("只有清楚的应答才能跟前一条提议关联，保留限制、反话和渠道", () => {
  const last = (content: string, channel: "scene"|"phone" = "scene") => replayDialogueFacts("w", [
    { sequence: 1, sender: "assistant", content: "你能替我去登记吗？", status:"completed", channel, createdAt:"", windowId:"w", messageId:"a" },
    { sequence: 2, sender: "user", content, status:"received", channel, createdAt:"", windowId:"w", messageId:"b" },
  ], false).records.at(-1)!;
  for (const line of ["好", "（我点了点头）好", "好（我点头）", "（我点了点头）“好”"]) assert.equal(last(line).commitment, "accepted");
  for (const line of ["（我没说出口）好", "好（要先问过他才行）", "（我读着台词）好", "（假如我说）好", "（我只是开玩笑）好", "（我想了想）好，但只能周末"]) {
    assert.notEqual(last(line).commitment, "accepted", line);
  }
  assert.equal(last("（我点头）好", "phone").commitment, "unknown");
  assert.equal(last("【场景：门廊，午后】（我点头）“好”").commitment, "accepted");
  assert.notEqual(last("【场景：排练台词】（我点头）“好”").commitment, "accepted");
  assert.equal(last("（我走了上去问道）你在干嘛").statement, "question");
});

test("已到达的周末、谈论周末和转述周末分开，手机不会继承更早的旧场", () => {
  for (const text of ["周末来到海边", "周末，我来到车站。", "（周六晚上我走进剧院。）票呢？", "【场景：周末上午】（我走上前。）“早。”"]) {
    assert.ok(isLaterScene(text), text);
  }
  for (const text of ["周末要不要去？", "周末来到车站好吗？", "下周我打算去", "周五我们在车站见。", "如果周末到了", "“周末来到海边”", "（周末我没到。）"]) {
    assert.ok(!isLaterScene(text), text);
  }
  assert.equal(statedSceneTime("【场景：街角，午后】（我招了招手）"), "午后");
  assert.equal(isLaterScene("【场景：书店，周末午后】“还在忙吗？”"), true);
  assert.equal(statedSceneTime("【场景：周末，要不要去车站？】"), undefined);
  assert.equal(isLaterScene("周末来到海边","假如是这样："), false);
  const user = { sender: "user", channel: "scene", content: "【场景：周六傍晚】" } as const;
  assert.equal(nearbySceneTime([user, { ...user, content:"我把箱子打开。" }]), "周六傍晚");
  assert.equal(nearbySceneTime([user, { ...user, channel:"phone", content:"回去了。" }]), undefined);
});
