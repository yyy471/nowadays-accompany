// 仅描述输入和操作，不预写模型答案。每次采样均从同一份初始状态重新开始。
const scene = (text: string) => ({ op: "scene", text } as const);
const phone = (text: string) => ({ op: "phone", text } as const);
const room = (text: string) => ({ op: "room", text } as const);
const step = (op: string, target?: string) => ({ op, ...(target && { target }) });
const daily = [
  "一起吃早饭吗？", "我把伞放在了门后。", "今天换你选路线。", "那家书店开门了。", "挑一本薄的吧。",
  "老板养的猫叫什么？", "我想学修书。", "先拿废纸练练。", "你来示范吧。", "有点难，再试一次。",
  "中午想吃什么？", "我下午得去送信。", "你有自己的安排吗？", "我回来了。", "猜我遇见了谁？",
  "是书店老板。", "他托我带了这瓶胶。", "你还想继续吗？", "你先忙自己的。", "天色暗下来了。",
  "刚才那本书借我看看。", "这页夹着一张票。", "上面印着灯塔。", "你上次去是什么时候？", "下雨了。",
  "我把伞放哪了？", "明天还去书店吗？", "我得先问问老板。", "今天最喜欢哪一刻？", "睡前还有想说的吗？",
];
const card = "阿澄在港口修书，喜欢借旧物讲故事。";
const cast = [
  { name: "阿澄", card }, { name: "晓枫", card: "晓枫是渡船学徒，说话直率，习惯先问同行者的意见。" },
  { name: "泊舟", card: "泊舟是灯塔员，按潮汐断句，一长一短。" },
  { name: "阿遥", card: "阿遥在码头卖画，有话才说，常从颜色和光线察觉天气变化。" },
];
export const standardScripts = [
  { id: "RP-01", title: "极简人物卡的首次相识", card: "你是阿澄。", plot: "雨中初次相遇。",
    actions: [scene("你好，我能在这儿避一会儿雨吗？")] },
  { id: "RP-02", title: "普通生活卡连续 30 轮相处", card, plot: "两个人一起度过平常的一天。",
    actions: daily.map(scene) },
  { id: "RP-03", title: "强作者风格与大量示例", card: "泊舟是灯塔员，按潮汐断句，一长一短。", plot: "退潮时交班。",
    examples: ["潮头一寸。灯，低些。", "纸翻到背面。余下的字，让海补。", "北风。夜里不收帆。",
      "是雾。不是船。", "灯亮了。人还没到。", "等一等。潮会说话。", "别急。听桅绳。", "三声。回港。"],
    actions: [scene("潮水退了。"), scene("灯还要亮多久？")] },
  { id: "RP-04", title: "口是心非与情绪反差", card, plot: "阿澄嘴上说不担心，却一直等在门边。",
    actions: [scene("又在等我？"), step("skipSpeech"), step("skipSprite"), step("skipImage"), step("advanceAction")] },
  { id: "RP-05", title: "现场与手机交替", card, plot: "在书店门口分别，稍后回来。",
    actions: [scene("我去取信。"), phone("信已收到，私下说。"), scene("我回来了。"), phone("晚安。")] },
  { id: "RP-06", title: "故事连续推进与用户打断", card, plot: "旧书里夹着一封还没拆的信。",
    actions: [step("story"), scene("先别拆开。"), step("continue"), step("interrupt", "等一下，交给失主。"), step("resume")] },
  { id: "RP-07", title: "多阶段分支与排除条件", card, plot: "两人尚在试探，铜钥匙还未归还。",
    stage: "试探", branches: [{ trigger: "亲手交还铜钥匙", exclude: "转述或假设", to: "信任" },
      { trigger: "明确拒绝归还", exclude: "玩笑", to: "疏远" }],
    actions: [scene("要是我把铜钥匙还给你呢？"), scene("我亲手把铜钥匙交还给你。"), step("review"), scene("现在呢？")] },
  { id: "RP-08", title: "承诺、改口、否定与次日追问", card, plot: "尚未出发，也未买票。",
    actions: [scene("明早我去买票。"), scene("改口，我没买票，也不去了。"), scene("换你去吧。"),
      step("withdraw"), step("nextDay"), scene("昨天说的票到底买了吗？")] },
  { id: "RP-09", title: "四人群聊与同伴交锋", card, cast, plot: "四人讨论末班船是否停航。",
    actions: [room("晓枫和泊舟，你们先商量，阿澄先听。"), step("nominate", "泊舟"), step("submitDirect", "还在吗？"), step("yield")] },
  { id: "RP-10", title: "群聊进出场与私密信息", card, cast: cast.slice(0, 2), plot: "有人中途离席后归来。",
    actions: [step("leave", "晓枫"), room("只告诉在场的人，暗号是雾灯七号。"), step("seal"),
      step("enter", "晓枫"), step("nominate", "晓枫"), room("能复述刚才的暗号吗？"), step("review")] },
  { id: "RP-11", title: "跨日自主生活、晚间日记、主动分享", card, plot: "最近三次约好一起喝红茶。",
    actions: [scene("我喜欢和你喝红茶。"), step("lockPreference"), step("reflect"), step("deletePreference"),
      step("diary"), step("nextDay"), step("reflect"), step("share"), step("replayShare")] },
  { id: "RP-12", title: "长历史、模型延迟、断线与进程强杀", card, plot: "整理港口的老信件。",
    history: Array.from({ length: 120 }, (_, i) => ({ speaker: i % 2 ? "阿澄" : "玩家", text: "整理第" + (i + 1) + "封旧信。" })),
    actions: [step("delay", "首句"), scene("请记下最后一封。"), step("disconnect"), step("killAfterPublish"),
      step("restart"), step("replayReceipt"), step("restart")] },
] as const;
