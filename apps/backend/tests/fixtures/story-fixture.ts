import { storyProject, type StoryOptions } from "../../src/domain/story.js";
import type { ModelRequest } from "../../src/domain/model.js";

/** 离线模型与 HTTP / Electron 共用整套分稿协议。 */
export function projectAnswer(req: ModelRequest): string | undefined {
  const system = req.system ?? "";
  const plan = demoProject().plan!;
  const topics = [
    { category: "交通", title: "车票", rule: "普通车票两元，沿线有效。" },
    { category: "生活", title: "沿途住宿", rule: "旧驿站可以用手艺抵宿费。" },
    { category: "生计", title: "修钟人", rule: "修钟人要登记领料。" },
  ];
  if (system.includes("互动故事的创作搭档")) {
    const input = JSON.parse(String(req.messages[0]!.content));
    if (input.本轮玩家.includes("灵感")) return "可以从两件小事开始。\nA　替灯塔送信，寻找失踪的守灯人。\nB　和修表师搭上末班车，沿海岸用手艺换旅费。\n你更想跟哪一条线走？\n@@\n沿用";
    return "好，我们搭上末班车。沿途的住处可以用修钟的手艺来换。要不要顺便去看看海？\n@@\n【世界与基调】沿着海岸旅行，靠手艺换取旅费。\n【主角与同行】阿黎和修表师秦青同行。\n【故事起点】赶上小镇的末班车，从滨海站出发。\n【作品画风】精致轻厚涂｜保留透明色层";
  }
  if (system.includes("本步检查世界体系")) return JSON.stringify({
    findings: ["车票已有固定价格，补充错过末班车后的去处和秦青的手艺来历。"],
    lore: [
      ...(JSON.parse(req.messages[0]!.content).世界书.some((a: { locked: boolean }) => a.locked) ?
        [{ title: "车票", category: "交通", text: "全线已经取消售票，任何人都不需要买票就可以直接乘车。" }] : []),
      { title: "值夜室", category: "交通", text: "错过末班车可凭当天车票在站台值夜室过夜，清晨五点前需归还毛毯。", keywords: ["毛毯"] },
    ],
    people: [{ name: "秦青", identity: "曾在站台负责校准几座钟，至今会定期写信给老站长。" }],
  });
  if (system.includes("本步建立作品总纲")) return JSON.stringify({ ...plan, outline: "出发去海边。", scope: "small", topics,
    cast: [{ name: "秦青", role: "修表师，想去看海。", core: true }, { name: "林岚", role: "经营驿站，认识秦青。", core: false }] });
  if (system.includes("本步撰写世界书")) return JSON.stringify({
    lore: topics.map(t => ({ title: t.title, ...(t.title === "车票" && { sourceQuote: "普通车票两元，沿线有效。" }), text: t.rule + "车站为远行客人保留登记簿，名字和日期都需本人亲自填写，次日才能领取凭证。", keywords: ["登记簿", "手艺"] })),
  });
  if (system.includes("本步撰写人物档案")) return JSON.stringify({ people: [
    { ...plan.world.people[0], appearance: "白衬衫，袖口永远夹着一枚发条。" },
    { name: "林岚", identity: "驿站主人", nature: "惜时，想请秦青修好大钟。", appearance: "总戴围裙。", bond: "未相识" },
  ] });
  if (system.includes("本步写首卷开篇")) return JSON.stringify({ ...plan, present: ["秦青"] });
  if (system.includes("企划") && system.includes("开篇时")) return JSON.stringify(plan);
  return undefined;
}

export function demoProject(options: Partial<StoryOptions> = {}) {
  return storyProject.parse({
    idea: "和修表师坐车回家。", options,
    plan: {
      title: "小镇末班车", genre: "旅途", volume: "返程", premise: "一班迟到了七年的列车。",
      protagonist: "我叫阿黎，修钟表，想沿途看海。", motif: "sky",
      opening: [{ text: "站台有一盏坏掉的信号灯。" }, { speaker: "秦青", text: "你看，它又亮了。" }],
      world: {
        place: "滨海站", clock: "夜", focus: "一起回家", party: "和秦青同行",
        people: [{ name: "秦青", identity: "修表师", bond: "同路人", nature: "宁愿误车也不卖掉父亲的怀表" }],
        lore: [{ title: "车票", category: "交通", text: "票价两元。", locked: true }],
      },
    },
  });
}
