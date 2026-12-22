import { storyProject, type StoryOptions } from "../../src/domain/story.js";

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
