import assert from "node:assert/strict";
import test from "node:test";
import { roomRecollections } from "../../src/application/conversation/room-recollections.js";
import type { RoomTurn } from "../../src/domain/room-turn.js";

const cast = [{ name: "青山", roleId: "a" }, { name: "清雨", roleId: "b" }];
const audience = cast.map(s => s.roleId);
function line(seq: number, content: string, patch: Partial<RoomTurn> = {}): RoomTurn {
  return { kind: "user", name: "我", channel: "scene", seq, turnId: "s" + seq, revision: 1,
    speakerRoleId: null, status: "completed", trigger: "user", witnesses: audience, content,
    assetId: null, before: { cast, present: audience, background: null }, segments: [], sealed: true,
    deliveryPending: false, createdAt: "2026-12-01", ...patch };
}
const peer = (seq: number, text: string) => line(seq, text, {
  kind: "role", name: "青山", speakerRoleId: "a", segments: [{ segmentId: "seg", text }],
});

test("群聊原话回看只针对本次话题，保留相邻的改口和直接答复，排除另一物件与过期答复", () => {
  const early = [
    line(1, "木雕底座刻青瓦巷。包装原定灰色。", { channel: "phone" }),
    peer(2, "先让我看看。"),
    line(3, "等一下，包装改成青绿色，之前的不要了。", { channel: "phone" }),
    line(4, "墙纸用哪种颜色？"),
    peer(5, "我选明亮的天蓝色。"),
    line(6, "票根放在信箱里，编号是七三。", { revision: 2 }),
    line(7, "改用新地址。", { replyToTurnId: "s6", replyToRevision: 1 }),
    line(8, "钥匙放在前台，旁边还有书。"),
    line(9, "我们见过的蓝房子到底在哪里？"),
  ];
  const ask = (query: string) => roomRecollections(line(99, query), 90, () => early).join("\n");
  const first = ask("上次木雕的底座刻了什么？说好的颜色是什么？");
  assert.match(first, /短信.*青瓦巷.*\n.*短信.*青绿色/u);
  assert.doesNotMatch(first, /墙纸|天蓝色/u);
  const second = ask("之前票根放在哪儿？编号呢？");
  assert.match(second, /第6棒.*信箱.*七三/u);
  assert.doesNotMatch(second, /前台|新地址/u);
  assert.equal(ask("青山，你还记得吗？"), "");
  assert.deepEqual(roomRecollections(line(28, "那张票根呢？"), 1, () => assert.fail("短房间无需查库")), []);
  assert.deepEqual(roomRecollections(line(28, "早上好。"), 10, () => assert.fail("问候无需查库")), []);
});

test("同伴只按本人台词回看，旁白、旧接续原件和临时配角不做检索请求", () => {
  const source = line(4, "钥匙串夹在字典里。");
  const ask = peer(99, "上次那串钥匙放在哪里了？");
  assert.match(roomRecollections(ask, 17, () => [source]).join(""), /字典/u);
  assert.deepEqual(roomRecollections(ask, 17, () => [source], { excludedId: source.turnId }), []);
  for (const patch of [{ otherSpeaker: "路人" }, { kind: "narration" as const }]) {
    ask.segments = [{ segmentId: "one", text: ask.content, ...patch }];
    assert.deepEqual(roomRecollections(ask, 17, () => [source]), []);
  }
});

test("两句台词夹着动作，回忆跟着玩家说的内容走", () => {
  const sources = [peer(1, "那本散文集是我借的。"), line(5, "我去点了一杯果汁。"), line(6, "我把渡船票放在背包里。")];
  for (const action of ["（我把那张渡船票放进背包。）", "*我把渡船票装进背包。*"]) {
    const spoken = line(168, "“那就喝这一杯。”" + action + "“你还记得那本散文集是谁借的吗？”");
    const found = roomRecollections(spoken, 90, () => sources).join("");
    assert.match(found, /散文集是我借的/u);
    assert.doesNotMatch(found, /渡船票|背包|果汁/u);
  }
});

test("同一条话里连问两件事，优先补齐同题的不同动作，不沿上一轮翻旧话", () => {
  const first = line(350, "你还记得厂房窗外那棵桂花树吗？");
  const current = line(352, "“好啊。”（我把水壶放下。）“我记得你那天在书店买了散文集？另一本是谁借的来着？”");
  const old = [line(1, "那棵桂花树就在厂房窗外。"), peer(2, "好啊，我买了大衣。"),
    peer(3, "买回来的散文集我只看了一篇。"), peer(4, "她借给我的散文集还没读。"),
    ...Array.from({ length: 8 }, (_, i) => line(5 + i, "我在书店看了好多本散文集，第" + i + "本很漂亮。"))];
  const found = roomRecollections(current, 320, () => old, { recent: [first, peer(351, "记得。"), current] });
  assert.ok(found.length <= 4);
  assert.match(found.join(""), /买回来的散文集.*借给我的散文集/su);
  assert.doesNotMatch(found.join(""), /桂花树|大衣/u);
  const rows = [line(1, "我修了钟表。"), peer(2, "我修的投影仪已经能用了。"), peer(3, "投影仪是我拆开的。"),
    ...Array.from({ length: 8 }, (_, i) => line(4 + i, "仓库还有第" + i + "台投影仪。"))];
  const result = roomRecollections(line(140, "我记得你那天在仓库修了投影仪？另一台是谁拆的来着？"), 90, () => rows);
  assert.match(result.join(""), /修的投影仪.*投影仪是我拆开的/su);
  assert.doesNotMatch(result.join(""), /钟表/u);
});

test("喜好有明确对象时不串到别的事，只问偏好仍可核对", () => {
  const sources = [peer(1, "那本书还有几篇没读。"), peer(2, "我喜欢那家小店的薯饼。")];
  const ask = (text: string) => roomRecollections(line(215, text), 150, () => sources).join("");
  const book = ask("你最近读那本书读到喜欢的地方了吗？");
  assert.match(book, /那本书/u);
  assert.doesNotMatch(book, /那家小店/u);
  assert.match(ask("上回说喜欢什么来着？"), /薯饼/u);
});

test("已经纠正的错记和眼前的决定不再串题，旧承诺里拆开的动作可作为线索", () => {
  const old = [peer(1, "等栀子开了，记得让我闻一闻。"), peer(2, "这盆海棠真精神。"),
    peer(3, "我也舍不得换桌子。"), line(4, "我从柜子里翻出一本旧画册。"), line(5, "想好在哪儿买花了吗？")];
  const ask = (text: string) => roomRecollections(line(210, text), 150, () => old).join("");
  assert.equal(ask("原来我记反了啊。什么样的书你会舍不得借出去？"), "");
  assert.equal(ask("我在柜子里翻出一把。你们想好哪只留院里了吗？"), "");
  const reply = ask("之前说等它开花想闻一闻的是谁呀？现在这家伙可精神了。");
  assert.match(reply, /栀子/u);
  assert.doesNotMatch(reply, /海棠/u);
  assert.match(ask("是我记错了。你记得以前的画册放哪儿了吗？"), /旧画册/u);
  assert.match(ask("上次那盆海棠。你们想好放哪了吗？"), /海棠/u);
});

test("问近况和临行叮嘱不靠前句的撞词翻旧事，附带真正的问题仍能查", () => {
  const phone = (text: string) => line(130, text, { channel: "phone" });
  const lines = [line(1, "我绕操场跑了一圈。"), line(2, "我把椅子搬到了阳台。"), line(3, "外套放在楼下。")];
  for (const words of ["水果能在办公室分一圈。你们周末怎么样？", "那把椅子还挺结实。你们这几天过得怎么样？",
    "我也把外套找出来，省得明早出门忘了。", "外套我先搁在门边，免得一忙又忘了。",
    "这两天降温，你们出门记得带件外套。", "椅子给你搬过来了。你也记得吃饭。", "好，记得把喜欢的篇目告诉我。"]) {
    assert.deepEqual(roomRecollections(phone(words), 100, () => assert.fail(words)), []);
  }
  for (const words of ["你们周末怎么样？上次那件外套放哪了？", "你还记得外套在哪儿吗？记得吃饭。",
    "我记得外套放在楼下。", "你记得带外套了吗？", "上次那件外套后来怎么样了？",
    "我记得外套还在楼下，省得明天忘了。"]) {
    assert.match(roomRecollections(phone(words), 100, () => lines).join(""), /外套放在楼下/u, words);
  }
});

test("接话、眼前的邀请和新安排不翻旧场景，位置词不能把两样东西混在一起", () => {
  for (const text of ["外面有人愿意当一回客人吗？", "你要进来避一会儿吗？", "谁想去另一头试试？",
    "我站在旁边提醒你。", "我刚才去开门，差点没认出镜子里那个人。", "我想先回去避雨。清雨，你呢？"]) {
    assert.deepEqual(roomRecollections(line(198, text), 80, () => assert.fail(text)), []);
  }
  const lines = [line(1, "我把那把伞放在旁边了。"), line(2, "那会儿我只让她带走纸巾。")];
  assert.deepEqual(roomRecollections(line(198, "你记得旁边有谁吗？"), 80, () => lines), []);
  assert.deepEqual(roomRecollections(line(198, "我上次带走了几本书？"), 80, () => lines), []);
  const follow = roomRecollections(line(198, "你记得谁拿了纸巾？"), 80, () => lines);
  assert.match(follow.join(""), /带走纸巾/);
});

test("没说出物品名时只提示本次出门确实做过的寄放、取回，手机、他人、假设与前一天不算", () => {
  const old = [
    line(1, "【场景：周五上午 故居】"), line(2, "（我把外套放在沙发上。）"),
    line(3, "【场景：周六上午九点 书店门口】（我把蓝帽子挂在衣架上。）"),
    line(4, "（我在木架最低处放好画筒，把围巾搭在绳子上。）“这里有人吗？”"),
    line(5, "（我准备把相册放在门外。）"), peer(6, "（我把纸箱放在桌上。）"),
    line(7, "（我取回帽子。）"), line(8, "“我把鞋子放在哪儿比较好？”"),
  ];
  const back = line(154, "【场景：周六傍晚 书店门口】（我两只手空空的。）“我好像少拿了什么？”",
    { boundary: { sourceTurnId: "s154", sourceRevision: 1, generation: 5, reason: "explicit_later_scene" } });
  const answer = roomRecollections(back, 120, () => old).join("");
  assert.match(answer, /蓝帽子.*画筒.*取回帽子/su);
  assert.doesNotMatch(answer, /外套|纸箱|鞋子|相册/u);
  assert.deepEqual(roomRecollections(back, 120, () => [...old, line(9, "到家了。", { channel: "phone" })]), []);
  for (const text of ["你是不是少拿了什么？", "如果我落下了东西怎么办？", "少拿点就好了。", "我忘了说什么？"]) {
    assert.doesNotMatch(roomRecollections(line(160, text), 130, () => old).join(""), /帽子|画筒/u);
  }
});

test("找东西说到一半只问物件名时，回看确实交接过的原话和后续变动", () => {
  const past = [
    line(1, "（我把柜子钥匙扣在水壶提环上。）"),
    line(2, "（我把地图放在书包里。）"),
    line(3, "（我把钥匙交给同行的旅客。）"),
    line(4, "钥匙真漂亮。"),
  ];
  const answer = roomRecollections(line(109, "（我摸了摸口袋。）“等会儿，柜子钥匙呢？”"), 80, () => past).join("");
  assert.match(answer, /水壶提环.*交给同行/su);
  assert.doesNotMatch(answer, /地图|漂亮/u);
  assert.deepEqual(roomRecollections(line(109, "你们呢？"), 80, () => assert.fail()), []);
});

test("时间够不够要同时看到改签、返程和中途的期限，当前场记不是新约定", () => {
  const past = [
    line(1, "【场景：周三下午两点 旅馆】（我站在门前。）“四点退房。”"),
    line(2, "九点那班赶不上了，改坐十点二十的。", { channel: "phone" }),
    line(3, "回来的没变，下午四点四十。", { channel: "phone" }),
    line(4, "【场景：周六上午九点一刻 客运站】“这边可以坐吗？”"),
    line(5, "（我收好了背包。）“下午三点半得还车。”"),
    line(6, "【场景：周六中午十二点 古镇】"),
    line(7, "咱们两点一刻碰头。"), line(8, "我还想看看。改到两点二十五吧。", { channel: "phone" }),
  ];
  const answer = (text: string, lines = past) => roomRecollections(line(207, text), 152, () => lines).join("");
  assert.match(answer("还来得及买吗？", past.slice(0, 4)), /改坐十点二十.*下午四点四十/su);
  for (const question of ["两点五十走，来回四十五分钟，能挤得出这点时间吗？", "下一批四点半出，有点舍不得。"]) {
    const text = answer(question);
    assert.match(text, /下午四点四十.*三点半得还车.*改到两点二十五/su);
    assert.doesNotMatch(text, /退房|古镇|客运站/u);
  }
  assert.equal(answer("现在改口还来得及吗？"), "");
});

test("返程提醒不混入上一天的安排，保留出门前的短信和同日换场后的改口", () => {
  const past = [
    line(1, "【场景：周五下午 旅馆】"), line(2, "明早八点退房，记住了。"),
    line(3, "晚上九点那班是末班。"),
    line(4, "周六下午五点回程。", { channel: "phone" }),
    line(5, "【场景：周六上午 火车站】"), line(6, "山上书店两点半就打烊。"),
    line(7, "【场景：周六中午 山脚】"),
    line(8, "回程改到六点了。", { channel: "phone" }),
  ];
  const ask = (rows: RoomTurn[]) => roomRecollections(line(190, "还来得及在这儿吃饭吗？"), 160, () => rows).join("");
  assert.match(ask(past), /五点回程.*两点半.*六点/su);
  assert.doesNotMatch(ask(past), /退房|末班/u);
  assert.equal(ask([...past, line(9, "【场景：次日凌晨 旅馆】")]), "");
  const bus = ask([...past, line(9, "我订了明早八点的班车。", { channel: "phone" }),
    line(10, "【场景：次日清晨 旅馆门外】")]);
  assert.match(bus, /班车/u);
  assert.doesNotMatch(bus, /回程/u);
});

test("独立换日标记同时截断旧行程和寄放记录，跳过不便重提的原文仍要记住日期", () => {
  const old = [line(1, "（我把雨衣放在门后。）"), line(2, "晚上九点那班是末班。")];
  const ask = (query: string, lines: RoomTurn[]) => roomRecollections(line(108, query), 92, () => lines).join("");
  for (const cue of ["【第二天】", "【次日清晨】", "【场景：次日早上 展馆】这件事别说出去。七点要赶班车。"]) {
    const rows = [...old, line(3, cue), line(4, "（我把帽子放在木架上。）"), line(5, "下午四点闭馆。")];
    const items = ask("我少拿了什么？", rows);
    assert.match(items, /帽子/u);
    assert.doesNotMatch(items, /雨衣/u, cue);
    const plans = ask("还来得及吃饭吗？", rows);
    assert.match(plans, /闭馆/u);
    assert.doesNotMatch(plans, /末班|班车|别说/u, cue);
  }
  const next = line(108, "【翌日】还来得及吃饭吗？", {
    boundary: { sourceTurnId: "s108", sourceRevision: 1, generation: 2, reason: "explicit_later_scene" },
  });
  const plans = roomRecollections(next, 92, () => [...old, line(3, "明早八点的班车。", { channel: "phone" })]).join("");
  assert.match(plans, /班车/u);
  assert.doesNotMatch(plans, /末班/u);
});

test("同一周次同一天的场记间仍可提醒寄放物和期限，隔周再次到访不沿用", () => {
  const rows = [line(1, "【场景：第三周周三上午 车站】"), line(2, "（我把纸袋放在长椅上。）"), line(3, "今晚九点之前还车。")];
  const boundary = { sourceTurnId: "s108", sourceRevision: 1, generation: 2, reason: "explicit_later_scene" as const };
  const ask = (query: string) => roomRecollections(line(108, query, { boundary }), 92, () => rows).join("");
  assert.match(ask("【场景：第三周周三下午 车站】我少拿了什么？"), /纸袋/u);
  assert.match(ask("【场景：第三周的周三傍晚 公园】还来得及吗？"), /还车/u);
  assert.doesNotMatch(ask("【场景：第四周周三上午 车站】我少拿了什么？"), /纸袋/u);
  assert.doesNotMatch(ask("【场景：第四周周三傍晚 公园】还来得及吗？"), /还车/u);
});

test("相隔几周的同名星期不沿用旧期限和寄放记录，主动查旧事仍可回看", () => {
  const old = [line(1, "周六下午五点，出发去钟楼。"), line(2, "【场景：周六早上 车站】"),
    line(3, "（我把雨衣放在门后。）"), line(4, "我们晚上九点之前还车。")];
  const boundary = { sourceTurnId: "s108", sourceRevision: 1, generation: 2, reason: "explicit_later_scene" as const };
  const ask = (query: string, rows: RoomTurn[]) => roomRecollections(line(108, query, { boundary }), 92, () => rows).join("");
  for (const cue of ["【场景：又一个周六上午 车站】", "【场景：三周后的周六上午 车站】", "【场景：三周后 周六上午】"]) {
    assert.equal(ask(cue + "到了。", old), "");
    const rows = [...old, line(5, cue), line(6, "（我把纸袋放在长椅上。）"), line(7, "下午四点闭馆。")];
    const events = ask("【场景：周六中午 美术馆】还来得及看看吗？", rows);
    assert.match(events, /闭馆/u);
    assert.doesNotMatch(events, /钟楼|还车/u);
    assert.doesNotMatch(ask("【场景：周六下午 美术馆】到了。", rows), /钟楼/u);
    assert.match(ask("我少拿了什么？", rows), /纸袋/u);
    assert.doesNotMatch(ask("我少拿了什么？", rows), /雨衣/u);
    assert.match(ask("还记得上次去钟楼几点出发吗？", rows), /五点/u);
  }
});

test("同日换区、同一时段、尚未成行的安排和引述不触发换日", () => {
  for (const time of ["周三上午", "周末上午", "上午十点"]) {
    const rows = [line(1, "【场景：" + time + " 展馆】"), line(2, "下午四点闭馆。"),
      line(3, "【场景：" + time + " 茶室】"), line(4, "【场景：上午十点 咖啡厅】"),
      line(5, "书上写着，【次日】"), line(6, "第二天，打算去看海吗？"),
      line(7, "明早七点动身。", { channel: "phone" })];
    assert.match(roomRecollections(line(108, "还来得及逛逛吗？"), 92, () => rows).join(""), /闭馆/u, time);
  }
});

test("找物件不把试探、假设和转述当成交接依据，主动回忆仍只查一次", () => {
  const old = [
    line(1, "（我把钥匙挂在腰带上。）"),
    line(2, "（我准备把钥匙交给他。）"), line(3, "要不把钥匙放在柜台？"),
    line(4, "假如我把钥匙塞到车里呢？"), line(5, "（我回想起上次把钥匙放在花盆里。）"),
  ];
  const answer = roomRecollections(line(110, "钥匙呢？"), 89, () => old).join("");
  assert.match(answer, /腰带/u);
  assert.doesNotMatch(answer, /交给他|柜台|车里|花盆/u);
  let count = 0;
  const recall = roomRecollections(line(111, "上次的门牌呢？"), 89, () => { count++; return [line(1, "门牌是青瓷的。")]; });
  assert.match(recall.join(""), /青瓷/u);
  assert.equal(count, 1);
});

test("只问别称也能沿同件物品找到后续交接，不能拿同伴搬走的另一件东西充数", () => {
  const old = [
    line(1, "（我拿出一把雨伞。）“不怕雨的老朋友也来了。”"),
    peer(2, "雨伞看起来跟新的一样。"), peer(3, "我带来了纸巾。"),
    peer(4, "我把纸巾放在柜子里。"), line(5, "（我把雨伞留在剧场正门的门卫室。）"),
    line(8, "我把雨伞交给她了。"), line(10, "【场景：周五早上 不怕雨的咖啡馆】我正在喝咖啡。"),
  ];
  const ask = (query: string) => roomRecollections(line(130, query, { channel: "phone" }), 42, () => old).join("\n");
  const result = ask("我带来那件不怕雨的东西，上次放在哪儿来着？");
  assert.match(result, /第1棒.*雨伞.*\n.*第8棒.*交给她/u);
  assert.doesNotMatch(result, /纸巾|柜子|咖啡馆/u);
  assert.doesNotMatch(ask("有没有人带来了咖啡豆？"), /纸巾|咖啡馆/u);
});

test("长篇动作开头的物件和结尾的反悔都在同一份限长原文中", () => {
  const line1 = line(1, "（我把铜铃挂在后门的窗框上。）" + "那天的风吹得很轻。".repeat(27) + "我反悔了，别把它送人。");
  const shown = roomRecollections(line(152, "之前说的铜铃呢？"), 52, () => [line1]);
  assert.equal(shown.length, 1);
  assert.match(shown[0]!, /节选.*铜铃.*窗框.*我反悔了，别把它送人/u);
  assert.ok(shown[0]!.length < 192);
});

test("长消息先聊近况再追问，后半段被拆成单字的物件名仍能定位到旧话", () => {
  const earlier = [line(1, "小顾在店里办个小放映。"), line(7, "那条瘸腿长凳修好了，原先用半本《园艺图鉴》给它垫脚。")];
  const ask = line(187, "过了两天，小顾找我要一张小画贴在店里的放映簿上。我就画了条缺了一截腿的长凳。" +
    "@清雨 你记得我那天在群里说，垫凳脚的书叫什么吗？我想把书脊也画上。", { channel: "phone" });
  const recalled = roomRecollections(ask, 128, (_before, terms) => {
    assert.ok(terms?.includes("长凳"));
    assert.ok(terms!.length <= 18);
    return earlier;
  });
  assert.match(recalled.join(""), /第7棒.*园艺图鉴/u);
});

test("只有明确切入现场的一天才唤起此前提过的同日约定，消息和旧场记都不证明赴约", () => {
  const scene = line(112, "【场景：周五上午 车站】（我打开窗子。）", {
    boundary: { sourceTurnId: "s112", sourceRevision: 1, generation: 3, reason: "explicit_later_scene" },
  });
  const prior = [
    line(1, "周五九点有人来取纸伞，我没答应留座。", { channel: "phone" }),
    line(2, "周二九点轮休。"), line(3, "【场景：周五下午 码头】有人约我们喝茶。"),
    line(4, "下周五九点记得拿新外套。"),
  ];
  const recall = (request: RoomTurn) => roomRecollections(request, 83, () => prior).join("\n");
  assert.match(recall(scene), /短信.*纸伞.*没答应/u);
  assert.doesNotMatch(recall(scene), /新外套|喝茶|轮休/u);
  assert.equal(recall({ ...scene, content: "@清雨 " + scene.content }), recall(scene));
  assert.equal(recall({ ...scene, content: "陌生人说 " + scene.content }), "");
  assert.equal(recall({ ...scene, channel: "phone" }), "");
  assert.equal(recall(line(112, "周五上午再想想。")), "");
});

test("临近当天约定时提示，入夜不因为同日或口头语重发已过时段的提醒", () => {
  const prior = [
    line(1, "周六上午十点，花店老板来取样。"), line(2, "周六晚上八点，店里约了乐手。"),
    line(3, "大家站在外面，姐姐说她愿意过来。"),
  ];
  const boundary = { sourceTurnId: "s121", sourceRevision: 1, generation: 2, reason: "explicit_later_scene" as const };
  const recall = (query: string) => roomRecollections(line(121, query, { boundary }), 81, () => prior).join("\n");
  assert.match(recall("【场景：周六上午 展厅】"), /取样/u);
  const later = recall("【场景：周六傍晚 展厅】舍不得拆。你们呢？");
  assert.match(later, /乐手/u);
  assert.doesNotMatch(later, /取样/u);
  assert.match(recall("【场景：周六傍晚 展厅】还记得花店老板来取什么吗？"), /取样/u);
  assert.equal(recall("姐姐愿意过来吗？"), "");
});

test("又一个同名星期到场时，不拿已经跨日的旧安排或复述当作今天的事，旧原话仍可按事追问", () => {
  const rows = [
    line(1, "周日十六点在钟楼见。"), line(2, "【场景：周日下午 钟楼】"),
    line(3, "【场景：周三晚 电影院】"), peer(4, "十六点是上次周日在钟楼见面的时间。"),
    line(5, "【场景：周五早上 楼下】"), line(6, "周日下午四点，去球馆上课。", { channel: "phone" }),
    line(7, "【场景：周日上午 街角面馆】"),
    line(8, "周日了，后天早上九点的班车。", { channel: "phone" }),
  ];
  const boundary = { sourceTurnId: "s131", sourceRevision: 1, generation: 3, reason: "explicit_later_scene" as const };
  const enter = (text: string) => roomRecollections(line(131, "【场景：周日中午 滨河公园】" + text, { boundary }), 116, () => rows).join("");
  assert.match(enter("到了。"), /球馆/u);
  assert.doesNotMatch(enter("到了。"), /钟楼|班车/u);
  assert.match(enter("还记得上回在钟楼几点见面吗？"), /十六点/u);
});

test("玩家在手机明确报出另一天后停用上一次同名星期的被动提醒，转述、邀约和同日不算", () => {
  const boundary = { sourceTurnId: "s131", sourceRevision: 1, generation: 3, reason: "explicit_later_scene" as const };
  const visit = (message: string, text = "到了。") => roomRecollections(
    line(131, "【场景：周日中午 滨河公园】" + text, { boundary }), 110, () => [
      line(3, "周日十二点面馆见。", { channel: "phone" }), line(4, "【场景：周日中午 面馆】"),
      line(5, message, { channel: "phone" }), line(6, "周日下午三点公园集合。", { channel: "phone" }),
    ]).join("");
  for (const message of ["又到周三了，我今天要加班。", "周四啦，今天真热。", "今天是星期一了！"]) {
    assert.doesNotMatch(visit(message), /面馆/u);
    assert.match(visit(message), /公园集合/u);
    assert.match(visit(message, "上次约好在面馆几点见？"), /面馆见/u);
  }
  for (const message of ["星期天了，天真热。", "是不是周三了？", "周四的话你有空吗？", "她说周三了。"])
    assert.match(visit(message), /面馆见/u, message);
});

test("碰头时间和地点一起改、改口省略碰面一词时，核对今天的闹钟能找回最终安排", () => {
  const phone = (seq: number, text: string) => line(seq, text, { channel: "phone" });
  const rows = [
    phone(1, "明早七点南门小摊见，别迟到。"), { ...peer(2, "七点见。"), channel: "phone" as const },
    phone(3, "南门修路，改东门的北口，锁匠铺旁，七点一刻。别跑错。"),
    line(4, "【场景：周六清晨 菜市场】"), phone(5, "晚上开场改到六点半。"),
    phone(6, "我把闹钟改到八点。"),
    line(7, "（我拿出手机，打开保存的照片。）"),
  ];
  const ask = (items: RoomTurn[]) => roomRecollections(phone(130, "谁记得今天我们最后约的几点、哪头碰面？我手机里怎么还留着个七点的闹钟。"),
    100, () => items).join("");
  assert.match(ask(rows), /东门的北口.*七点一刻/u);
  assert.doesNotMatch(ask(rows), /照片/u);
  assert.doesNotMatch(ask(rows.filter(t => t.seq !== 2)), /东门的北口/u);
  assert.doesNotMatch(ask(rows.map(t => t.seq === 2 ? { ...t, channel: "scene" } : t)), /东门的北口/u);
});

test("眼下分东西、递物、新邀请和假设记不住不翻旧事", () => {
  for (const text of [
    "（店员把最后一个苹果递过来。）“这个怎么分？”",
    "（我看着盘里的长面条。）“还没看见它两头露出来过。帮我递一下那把剪刀好吗？”",
    "咱们三点一刻还在这棵树下碰头，行吗？", "要是你也忘了，你会承认吗？",
    "到家了。明天下午还在公园见？", "平时你们吃鱼从哪儿下嘴？",
  ]) assert.deepEqual(roomRecollections(line(177, text), 130, () => assert.fail(text)), []);
});

test("两次活动都有同类物件，找第一件的特征时保留当初的陈述，后来的复问不能挤掉原件", () => {
  const items = [
    line(1, "（我把一只旧纸盒推到你面前，右侧有三道折痕和编号A53。）"),
    peer(2, "印刷时也要几道工序。"),
    peer(3, "那张纸的折痕还挺明显。"),
    line(4, "有人知道纸盒的记号和最后放在哪吗？"),
    line(5, "（我拿出第二次用的新纸盒，上面写着K19。这次纸盒没有折痕。）"),
    line(6, "你还记得纸盒上的记号吗？"),
    line(7, "上一次的纸盒长什么样子，有几道折痕？"),
  ];
  const result = roomRecollections(line(199, "旧的那只纸盒当时有几道折痕，记号写在哪边，写的什么？"), 132, () => items);
  assert.ok(result.length <= 4);
  assert.match(result.join(""), /第1棒.*三道折痕和编号A53/);
});

test("问起第一回时从常规窗口以外找原件，换人追问仍沿用原题", () => {
  for (const phrase of ["第一次", "头一回", "第一场", "最早"]) {
    const original = line(12, "（我把橘红色风筝交给你。）");
    const late = line(640, "（我把紫色风筝带来了。）");
    const read = (_before: number, terms?: readonly string[]) => terms?.includes("风筝") ? [original, late] : [late];
    const question = line(810, phrase + "放风筝是什么样的？");
    const reply = peer(811, "有点儿记不清了。");
    const follow = line(812, "@清雨 另一只呢？");
    assert.match(roomRecollections(question, 780, read).join(""), /橘红色风筝/u, phrase);
    assert.match(roomRecollections(follow, 780, read, { recent: [question, reply, follow] }).join(""),
      /橘红色风筝.*紫色风筝/u, phrase);
  }
});

test("追问一次分工时保留本人答复和反悔，只提到原物的请求不代表所有人都答应", () => {
  const ask = (old: RoomTurn[]) => roomRecollections(line(210, "你记得那晚的运费是你付的，还说下次换我来出？"), 99,
    () => old).join("\n");
  const offer = line(6, "运费我已经付过了，下一趟谁来？", { revision: 2 });
  const yes = { ...peer(7, "好，下回我出。"), replyToTurnId: "s6", replyToRevision: 2 };
  const another = { ...peer(8, "我找辆车。"), name: "清雨", speakerRoleId: "b", replyToTurnId: "s7" };
  const changed = line(9, "等等，还是改成各付各的。");
  const text = ask([offer, yes, another, changed]);
  assert.match(text, /第6棒.*运费.*第7棒.*下回我出.*第9棒.*各付各的/su);
  for (const wrong of [{ replyToRevision: 1 }, { channel: "phone" as const }, { seq: 8 },
    { includesOtherSpeaker: 1 }, { replyToTurnId: "s5" }]) {
    assert.doesNotMatch(ask([offer, { ...yes, ...wrong }]), /我出/u);
  }
});

test("同一次接话里的后半句不复述名词，比远处碰巧撞词的泛泛评价优先", () => {
  const start = peer(12, "我最得意的事？下雨的时候给风车撑了伞。");
  const reply = { ...peer(13, "得意的是谁？"), name: "清雨", speakerRoleId: "b", replyToTurnId: "s12" };
  const answer = { ...peer(14, "是它。我只是帮忙的。"), replyToTurnId: "s13" };
  const question = line(240, "记得有回下雨，你说过一件特别得意的事。风车那段后面怎么说的来着？");
  const rows = [start, reply, answer, line(68, "特别好看。"), line(79, "这是后面才说的。")];
  const result = roomRecollections(question, 102, () => rows);
  assert.ok(result.length <= 4);
  assert.match(result.join(""), /第12棒.*第13棒.*第14棒.*只是帮忙的/u);
});

test("长追问里开头的物件名和当初的场记能分清两件东西，后来重复的相同愿望只需一条", () => {
  const first = line(1, "【场景：周日下午 雁塔书店】（我把带刻痕的铅笔盒放在桌上，底下是小猫。）");
  const second = line(3, "【场景：周四下午 艺术中心】（我把另一个没有刻痕的铅笔盒递过去，里面有个铃铛。）");
  const repeated = Array.from({ length: 10 }, (_, i) => peer(30 + i, "想要一只带刻痕的铅笔盒。"));
  const question = line(643, "我想请人找找最老的铅笔盒。咱们有两只长得像，要怎么说才找不错？你记得雁塔书店那只的刻痕和图案在哪儿吗？");
  const follow = line(645, "那另一只呢？里面放的什么？");
  const old = [first, second, ...repeated];
  const result = roomRecollections(question, 560, () => old);
  assert.match(result.join(""), /第1棒.*小猫/u);
  assert.ok(result.filter(v => v.includes("想要一只")).length <= 1);
  const next = roomRecollections(follow, 560, () => old, { recent: [question, peer(644, "我不记得了。")] });
  assert.match(next.join(""), /第3棒.*铃铛/u);
  // 演员从当前棒开始查，刚问过的问题会逐字命中，不能让问句和同伴猜想代替原件。
  const answer = peer(644, "雁塔书店的铅笔盒有刻痕，图案是风车。");
  const direct = roomRecollections(follow, 646, () => [...old, question, answer], { recent: [question, answer, follow] });
  assert.match(direct.join(""), /第3棒.*铃铛/u);
  assert.doesNotMatch(direct.join(""), /风车|第643棒/u);
});

test("群友逐一回应后玩家能简短改口，别跨过另一件事或缺席棒次补错更正", () => {
  const note = line(1, "合影的相框先用湖蓝。");
  const audience = [peer(2, "选得好。"), peer(3, "我喜欢浅的。"), peer(4, "这样也好。")];
  const change = line(5, "等等，还是改成草绿吧。");
  const ask = (prior: RoomTurn[]) => roomRecollections(line(147, "当初合影的相框用什么颜色？"), 61, () => prior).join("");
  assert.match(ask([note, ...audience, change]), /第1棒.*湖蓝.*第5棒.*草绿/su);
  assert.doesNotMatch(ask([note, ...audience.slice(1), change]), /草绿/u);
  assert.doesNotMatch(ask([note, ...audience.slice(0, 2), line(4, "我想买条绸带。"), change]), /草绿/u);
  assert.doesNotMatch(ask([note, ...audience, { ...change, channel: "phone" }]), /草绿/u);
});

test("换人追问另一件时借上一问的物件名，换幕、缺席、跨渠道或插入新话题不能沿用", () => {
  const original = [line(1, "旧纸盒里是车票。"), line(73, "（我拿出一个新纸盒，里面有颗樱桃。）")];
  const first = line(180, "@青山 当时旧纸盒里放了什么？");
  const response = peer(181, "我觉得可能有一张照片。");
  const last = line(182, "@清雨 那另一只呢？");
  const ask = (previous: RoomTurn, next = last) => roomRecollections(next, 121,
    () => [...original, line(74, "把照片留在相册里。")], { recent: [previous, response, next] }).join("");
  assert.match(ask(first), /新纸盒.*樱桃/u);
  assert.doesNotMatch(ask(first), /照片/u);
  const compare = line(184, "你觉得那两只是一回事吗？");
  const follow = (middle: RoomTurn) => roomRecollections(compare, 125, () => original,
    { recent: [first, response, middle, peer(183, "记不太清了。"), compare] }).join("");
  assert.match(follow(last), /旧纸盒.*新纸盒/su);
  assert.equal(follow(line(182, "换个话题吧。")), "");
  assert.equal(ask({ ...first, channel: "phone" }), "");
  assert.equal(ask({ ...first, witnesses: ["a"] }), "");
  assert.equal(ask({ ...first, seq: 178 }), "");
  assert.equal(ask(line(180, "先不说纸盒了。")), "");
  assert.equal(ask(first, { ...last, boundary: { sourceTurnId: "s182", sourceRevision: 1, generation: 8, reason: "explicit_later_scene" } }), "");
});

test("刚想起的旧物能带出当年的问答，换人追问时从玩家线索接续，不给缺席或旧版本补词", () => {
  const old = [
    peer(12, "我那本笔记，边角已经起皱了，我想留着。"),
    { ...peer(13, "你现在写到哪儿了，卷边那页还能看清吗？"), name: "清雨", replyToTurnId: "s12" },
    { ...peer(14, "写到中间几页。边角卷起来了，字还能看清。我想慢慢写完。"), replyToTurnId: "s13" },
    { ...peer(15, "一半还空着。我喜欢这种还没结束的感觉。"), name: "小夏", replyToTurnId: "s14" },
    { ...peer(16, "被你这么一说，我不急着写完了。"), replyToTurnId: "s15" },
    line(17, "我到家了。"),
  ];
  const start = line(120, "我到家了。我刚想起来，咱们第一次在群里提到的旧东西，有一样的边角起了皱。");
  const asked = line(122, "@清雨 你记不记得当时是谁的什么东西，你问了人家哪一件事？");
  const said = line(124, "你当时怎么形容没写完的那几页来着？记不清原句就说大意。");
  const history = [start, peer(121, "我觉得是邮票。"), asked, peer(123, "我再想想。")];
  const ask = (q: RoomTurn, earlier = old, recent = history) =>
    roomRecollections(q, 71, () => [...earlier, line(22, "邮票早寄出去了。")], { recent }).join("\n");
  assert.match(ask(start), /第12棒.*笔记/u);
  assert.doesNotMatch(ask(start), /到家/u);
  assert.match(ask(asked), /第12棒.*第13棒.*写到哪儿.*第14棒/su);
  assert.match(ask(said), /第15棒.*还没结束/u);
  assert.doesNotMatch(ask(said), /邮票/u);
  assert.doesNotMatch(ask(asked, old, [{ ...start, channel: "phone" }, ...history.slice(1)]), /笔记|卷边/u);
  assert.doesNotMatch(ask(asked, old.map(t => t.seq === 13 ? { ...t, replyToRevision: 2 } : t)), /卷边/u);
  assert.doesNotMatch(ask(asked, old.filter(t => t.seq !== 13)), /还没结束/u);
  assert.deepEqual(roomRecollections(line(131, "我刚想起来，还要下楼拿件衣服。"), 87, () => assert.fail()), []);
});

test("时间核对按同一话题带出改期原话，排除不同日期、同日另一件事和旧场记", () => {
  const items = [
    line(1, "周六十七点四十排练。"),
    line(2, "今天先把晚饭吃完。今晚谢谢你。"),
    line(3, "周四排练时间改到二十一点十分。之前的作废。"),
    line(4, "我们周四改到八点出发。"),
    line(5, "【场景：周四九点 排练室】临时改成散场后再聊。"),
  ];
  const ask = (query: string) => roomRecollections(line(174, query), 120, () => items).join("");
  const result = ask("周四排练我记的是十七点四十，我记的对不对？");
  assert.match(result, /第3棒.*二十一点十分/u);
  assert.doesNotMatch(result, /周六|出发|晚饭|排练室/u);
  assert.doesNotMatch(ask("周六排练我记的是十七点四十，我记的对不对？"), /第3棒/u);
  assert.equal(ask("今晚我记的是十七点四十散，我记的对不对？"), "");
});

test("收尾时主动请同伴回味，可回看一起聊过的小事，不凑合已重写、未共同见证或代演的回答", () => {
  const start = line(12, "想把哪种风铃挂在门前？", { revision: 2 });
  const a = { ...peer(13, "我选小一点的。"), replyToTurnId: start.turnId, replyToRevision: 2 };
  const b = { ...peer(14, "我喜欢大一点的，风小的时候能安静些。"), name: "清雨", speakerRoleId: "b",
    replyToTurnId: a.turnId, replyToRevision: 1 };
  const close = line(173, "聊聊你们最难忘的一件事吧。");
  const ask = (replacement: Partial<typeof b> & {includesOtherSpeaker?: 1}) =>
    roomRecollections(close, 101, () => [start, a, { ...b, ...replacement }]);
  assert.deepEqual(ask({}).map(s => s.slice(0, 4)), ["[第12", "[第13", "[第14"]);
  assert.deepEqual(ask({ replyToRevision: 2 }), []);
  assert.deepEqual(ask({ includesOtherSpeaker: 1 }), []);
  assert.deepEqual(ask({ channel: "phone" }), []);
  assert.deepEqual(ask({ seq: 15 }), []);
  assert.deepEqual(ask({ content: "我喜欢这个，但请保密。" }), []);
  assert.deepEqual(roomRecollections(line(173, "我想安静一会儿。"), 101, () => [start, a, b]), []);
  assert.deepEqual(roomRecollections(line(173, "我不想听你们聊最难忘的事。"), 101, () => [start, a, b]), []);
  assert.deepEqual(roomRecollections(line(173, "我想安静听你们聊完最后一件事。"), 101, () => [start, a, b]), []);
});
