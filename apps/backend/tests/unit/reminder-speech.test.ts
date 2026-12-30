import assert from "node:assert/strict";
import test from "node:test";
import { conveysReminder } from "../../src/domain/reminder-speech.js";

test("履约保留对象、动作、数量和编号，允许口语及倒装", () => {
  for (const [intent, speech] of [
    ["明天下午三点请提醒我收旗", "该把旗收起来啦。"],
    ["通知我校准温度计", "温度计，记得校准一下。"],
    ["归还两枚印章", "别忘了归还两枚印章！"],
    ["check in", "Time to CHECK IN."],
    ["确认B12", "到时间确认Ｂ１２了。"],
  ] as const) assert.equal(conveysReminder(intent, speech), true, intent);
});

test("复述、近况、否定和部分重合不证明提醒已经说出口", () => {
  for (const [intent, speech] of [
    ["提醒我签收样布", "她说：“记得签收样布。”"],
    ["去码头换票", "我刚去码头换票了。"],
    ["清空抽屉", "不用清空抽屉，有把尺子还在里面。"],
    ["垫付五十块钱", "记得垫付十五块钱。"],
    ["登记车架号", "登记车主信息的时间到了。"],
    ["登记A7", "该登记A73了。"],
    ["确认6.5米", "记得确认65米的长度。"],
    ["check out", "I bought a checkout counter."],
  ] as const) assert.equal(conveysReminder(intent, speech), false, intent);
});
