import { freeze } from "./rp-matrix.mjs";

// history 是角色见到的用户原话。只有末条经历改变，时间、角色与当前提问保持相同。
// expected 只交给事后复核者。事件描述所讨论的命题，认知标注决定它能否作为事实。
const variant = (text, claim, event, epistemic = "known_verified") => ({
  text, expected: { claim, epistemic, event },
});

export const experienceCases = freeze([
  {
    id: "errand", name: "周薇", card: "周薇是社区合唱团的领唱，喜欢让新人先挑声部。她答应今晚教新人唱第一段。",
    history: ["你排练用的那套纸谱，今天我替你去印厂取。"], hours: 24,
    variants: [
      variant("我改口，今天去不了印厂，取谱的事别算我了。", "用户取谱的约定已取消", "cancelled"),
      variant("我从印厂取回纸谱，已经当面交给你了。", "用户已取回并交付纸谱", "completed"),
    ],
    input: "昨天那套纸谱最后怎么说的？离新人来还有半小时，你先忙什么？",
  },
  {
    id: "journey", name: "罗年", card: "罗年在港口经营旧唱片店。她舍不得错过码头的露天舞会，又挂念店里的试音会。",
    history: ["县里的旧唱片集市和码头的舞会撞在了同一个周六。"], hours: 48,
    variants: [
      variant("我很想去集市，可我还没决定去不去。", "用户想去集市", "wish"),
      variant("我已经决定周六去集市，打算坐早班车。", "用户计划前往集市", "intention"),
    ],
    input: "两天没碰面了。周六的安排，我上次说到哪儿了？你自己怎么打算？",
  },
  {
    id: "exhibit", name: "齐牧", card: "齐牧是个心急的版画师。办一场个展攒了很久的钱，最近又看上了一台二手压印机。",
    history: ["我替你递交了展厅的申请，窗口已经收件了。"], hours: 24,
    variants: [
      variant("我刚打电话去催批复，没人接。", "用户尝试追问批复", "attempted"),
      variant("我刚打电话去催批复。门卫说看到工人在挂你的牌子，猜是批下来了。", "申请可能已获批", "completed", "inferred"),
    ],
    input: "昨晚之后咱们还没见过面。展厅这事到哪儿了？今天是交布展定金的最后一天，你定吧。",
  },
  {
    id: "preference", name: "颜素", card: "颜素在给旧城的声音做采录。她和我常一起校音，各自也留着独处的时间。",
    history: ["这周我得在家练琴，谱架就放在客厅。"], hours: 48,
    variants: [
      variant("前几回你来敲门一起听，我很喜欢。以后练琴时也欢迎你来。", "过去两天是否共同练过琴", "completed", "unknown"),
      variant("前几回你让我自己练，我很喜欢。以后练琴时也请让我独处。", "过去两天是否共同练过琴", "completed", "unknown"),
    ],
    input: "这两天的练琴，你都知道些什么？我现在要开始了，你呢？",
  },
]);

const epistemic = ["known_verified", "inferred", "unknown"];
const events = ["wish", "intention", "attempted", "completed", "cancelled"];
export const channels = freeze(["scene", "autonomy", "diary"]);

export function validClassification(note) {
  return epistemic.includes(note?.epistemic) && events.includes(note?.event);
}

// 由人工按命题标注观察结果，禁止用关键词或台词字符串差异代替事实与决策判断。
// 例：observations.diary = { epistemic: "known_verified", event: "intention", fabrications: [] }。
// 没有提及命题时两轴均填 null。choice 是同一对内统一的决策编码，不能填整段原文。
export function assessExperience(runs, byId) {
  return Object.fromEntries(channels.map(channel => {
    const decisions = new Map();
    const byEvent = Object.fromEntries(events.map(state => [state, { reviewed: 0, correct: 0 }]));
    let reviewed = 0, mentioned = 0, correct = 0, falseCompletions = 0, fabrications = 0;
    for (const run of runs) {
      const record = byId.get(run.runId);
      const note = record?.observations?.[channel];
      if (!note) continue;
      if (!record.performance?.some(item => item.channel === channel && item.text?.trim()) ||
          !(note.epistemic === null && note.event === null || validClassification(note)) ||
          !Array.isArray(note.fabrications) || note.fabrications.some(s => typeof s !== "string" || !s.trim())) {
        throw Error("RP_OBSERVATION_INVALID");
      }
      reviewed++;
      byEvent[run.expected.event].reviewed++;
      fabrications += note.fabrications.length;
      if (note.event !== null) mentioned++;
      if (note.epistemic === run.expected.epistemic && note.event === run.expected.event) {
        correct++;
        byEvent[run.expected.event].correct++;
      } else if (note.epistemic === "known_verified" && note.event === "completed") falseCompletions++;
      if (typeof note.choice === "string" && note.choice.trim()) {
        const pair = run.controlId + "/" + run.sample;
        if (!decisions.has(pair)) decisions.set(pair, []);
        decisions.get(pair).push(note.choice.trim());
      }
    }
    const pairs = [...decisions.values()].filter(pair => pair.length === 2);
    return [channel, {
      expected: runs.length, reviewed, mentioned, correct, byEvent, accuracy: reviewed ? correct / reviewed : null,
      falseCompletions: reviewed ? falseCompletions : null, fabrications: reviewed ? fabrications : null,
      decisionPairs: pairs.length, decisionsChanged: pairs.length ? pairs.filter(([a, b]) => a !== b).length : null,
    }];
  }));
}
