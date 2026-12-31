import assert from "node:assert/strict";
import test from "node:test";
import { publicPlayerText, publicRoomSceneText, scanPlayerInput, statedRoomArrival, statedRoomElapsed, statedRoomTime, statedSceneTime, type PlayerPart } from "../../src/domain/player-input.js";
import { replayDialogueFacts } from "../../src/domain/dialogue-facts.js";
import { stageSources } from "../../src/application/conversation/roleplay/stages/evidence-speech.js";
import { isLaterScene, nearbySceneTime } from "../../src/application/conversation/roleplay/time-scope.js";

test("群聊心声独立于对白语法，公开稿保留原来的点名、时间和引文", () => {
  assert.equal(publicRoomSceneText("（心声：先别说）@阿澄，周末下午我到了门口。“嗨”"), "@阿澄，周末下午我到了门口。“嗨”");
  assert.equal(publicRoomSceneText("（心想，明天（也许是后天）再问）她说“好”。【心理：没听清】"), "她说“好”。");
  assert.equal(publicRoomSceneText("我来了*我暗想他会来吗*。“等一下"), "我来了。“等一下");
  assert.equal(publicRoomSceneText("你好。(心声:漏了右括号"), "你好。");
  assert.equal(publicRoomSceneText("  【心声：没说】 （在心里默念一遍） "), "");
  assert.equal(publicRoomSceneText("（动作：我说出了心声）“好”"), "（动作：我说出了心声）“好”");
});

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

test("自然场记核对整个括号，邀约、心理与例句里的报时不当作抵达", () => {
  assert.equal(statedSceneTime("【星期天中午十二点一刻，江湾渡口】船开了。"), "星期天中午十二点一刻");
  assert.equal(statedSceneTime("【一年后，周一，上午九点，北区堆场】（我绕过围栏。）"), "一年后周一上午九点");
  assert.equal(statedSceneTime("【清明时节，周日午后，花圃】"), "周日午后");
  assert.equal(statedSceneTime("【十天后，星期四，凌晨，04:20，仓库门口】"), "十天后星期四凌晨04:20");
  for (const text of ["【周一下午，码头见】", "【周一上午，打算去码头】", "【心理：周一下午，码头】",
    "【据说，周一下午，码头】", "【一周后，周一下午，码头见】", "【我想，周一下午，码头】",
    "【周一上午】我们再去码头吧。", "【周一下午，码头】这句旁白要删。", "【假设周一下午，码头】",
    "【周一 26:01，码头】", "“【周一下午，码头】”", "【周一下午，码头"]) {
    assert.equal(statedSceneTime(text), undefined, text);
    assert.equal(isLaterScene(text), false, text);
  }
});

test("群聊新场只从独立场记取日时和地点，不把对白、邀约、天气或动作当成地址", () => {
  assert.deepEqual(statedRoomArrival("【场景：周六晚上 南河历史老街】“吃什么？”"),
    { storyTime: "周六晚上", location: "南河历史老街" });
  assert.deepEqual(statedRoomArrival("【场景：我家，次日清晨】"),
    { storyTime: "次日清晨", location: "我家" });
  assert.deepEqual(statedRoomArrival("【场景：九月的周六下午四点半，滨江公园北段，桥下的球场入口】"),
    { storyTime: "九月的周六下午四点半", location: "滨江公园北段", subLocation: "桥下的球场入口" });
  assert.deepEqual(statedRoomArrival("【场景：傍晚六点多，散场还了球拍，老街路口的面馆和糖水铺门前】"),
    { storyTime: "傍晚六点多", location: "老街路口的面馆和糖水铺门前" });
  assert.deepEqual(statedRoomArrival("【场景：星期二19:30，吃过晚饭，剧院门口】"),
    { storyTime: "星期二19:30", location: "剧院门口" });
  assert.deepEqual(statedRoomArrival("【场景：三周后 周六下午 14:00 南街陶艺店】"),
    { storyTime: "三周后周六下午14:00", location: "南街陶艺店" });
  assert.deepEqual(statedRoomArrival("【场景：周日上午九点一刻，晴川旧物集市，槐树下】"),
    { storyTime: "周日上午九点一刻", location: "晴川旧物集市", subLocation: "槐树下" });
  assert.deepEqual(statedRoomArrival("【场景：周六下午，友好大厦，大门口】"),
    { storyTime: "周六下午", location: "友好大厦", subLocation: "大门口" });
  for (const event of ["晨练完", "转了个弯", "投了稿", "看过电影", "已经结账"]) {
    assert.deepEqual(statedRoomArrival("【场景：次日清晨，" + event + "，地铁入口】"),
      { storyTime: "次日清晨", location: "地铁入口" }, event);
  }
  for (const time of ["周六晚上八点十分", "周二傍晚六点四十分", "星期三早上九点一刻", "周四夜晚", "次日07:05",
    "三周后的周六下午", "又一个周六中午", "第三个周三晚上", "两个月后", "隔了十天", "一周以后的星期四",
    "第三周周三晚上七点", "第3周的星期五早上", "第二周 周四下午",
    "周日十一点半", "第二天下午三点二十五分", "9:45", "２１：１６", "周四晚上 20:05"]) {
    assert.deepEqual(statedRoomArrival("【场景：" + time + "，车站东门】（我站在这儿。）"),
      { storyTime: time.replace(" ", ""), location: "车站东门" }, time);
  }
  for (const text of ["“【场景：周末 海边】”", "【场景：周末 要不要去海边】", "【场景：周末上午】",
    "【场景：三周后的周六约好去 车站】", "【场景：三周后 计划去车站】", "【场景：第三个周三以后再说 车站】",
    "【场景：第三周周三约好见面 车站】", "【场景：第三周星期五25:10 车站】",
    "【场景：又一个周六中午 三周后再来】", "三周后的周六下午来我家吧。", "【场景：又一个 车站】",
    "【场景：周日 清晨】", "【场景：周日 小雨】", "【场景：周日 我走进书店】", "【场景：周日 海边 公园】",
    "【场景：周六四点，想去书店，剧院门口】", "【场景：周六四点，还了书就去，咖啡店】",
    "【场景：周日傍晚，换好衣服后，想去书店】", "【场景：星期一九点，球场，剧院】",
    "【场景：星期一九点，离开了家，如果到了车站】", "【场景：九月的周日，雨停了，大家约在门口】",
    "【场景：周二下午五点见 车站】", "【场景：周二 12:60 车站】", "【场景：周二 23:59】",
    "【场景：25:00 海边】", "【场景：周二晚上七点二十分 我想回家】", "【场景：星期五晚上十点 准备去剧场】"]) {
    assert.equal(statedRoomArrival(text), undefined, text);
  }
});

test("群聊只标经过的时间时取完整日时，不能借约定、地点或单聊推算跨周", () => {
  for (const field of ["隔了十天", "三周后的周六下午", "三周后 周六下午 14:00", "又一个周六中午", "第三个周三晚上"]) {
    const text = "【场景：" + field + "】“好久不见。”";
    assert.equal(statedRoomArrival(text), undefined);
    assert.equal(statedRoomElapsed(text), field.replaceAll(" ", ""));
    assert.equal(statedRoomTime(text), field.replaceAll(" ", ""));
  }
  assert.equal(statedSceneTime("【场景：又一个周六中午】"), undefined);
  for (const text of ["三周后的周六下午见。", "“【场景：隔了十天】”", "【场景：三周后 再来】",
    "【场景：又一个周六中午 操场】", "【场景：三周后下午 25:03】", "【场景：隔了几天？】", "【场景：周六下午】"]) {
    assert.equal(statedRoomElapsed(text), undefined, text);
  }
});
