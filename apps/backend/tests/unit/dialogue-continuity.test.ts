import assert from "node:assert/strict";
import test from "node:test";
import { memoryQueryTokens, recallSearchTerms } from "../../src/domain/memory-query-tokens.js";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { extractDateRange } from "../../src/application/conversation/conversation-prompt-builder.js";
import {
  hasRecentBoundary, interactionHint, isWorldbookFollowUp, keepsReturningToTopic, lastReplyProposed, phoneRelationshipHint,
  recentExpressionHint, recentRhythmHint, recallContextQuery, startsLaterScene, storyContextQuery, voiceDirection,
  worldbookFollowUpSources,
} from "../../src/application/conversation/dialogue-continuity.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";
import { formatSceneStateForPrompt, prepareSceneForNextTurn, windowSceneStateSchema } from "../../src/domain/scene-ledger.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import type { ConversationMessageView } from "../../src/domain/conversation.js";
import type { ModelRequest } from "../../src/domain/model.js";

const now = new Date("2026-12-14T17:00:00Z");
const message = (sequence: number, content: string, sender: "user" | "assistant" = "user", status = "completed"): ConversationMessageView =>
  ({ messageId: String(sequence), windowId: "main", sender, status, sequence, createdAt: now.toISOString(), content });

test("把相邻问句里的物件与单字动作一起查找，保留原始事实词与显式搜索的精度", () => {
  const q = "周末的车票，我们买了吗？";
  assert.ok(recallSearchTerms(q, "auto").tokens.includes("买票"));
  assert.ok(recallSearchTerms("木门，你关过吗？", "auto").tokens.includes("关门"));
  assert.ok(!memoryQueryTokens(q, "auto").includes("买票"));
  for (const mode of ["agent", "manual"] as const) {
    assert.deepEqual(recallSearchTerms(q, mode), { tokens: memoryQueryTokens(q, mode) });
  }
  const { nearby } = recallSearchTerms(q, "auto");
  assert.ok(nearby?.test("说好了周末的车次先不买。"));
  assert.ok(!nearby?.test("车次定了。饮料没买。"));
  assert.ok(!nearby?.test("只说不买饮料。"));
  assert.ok(!recallSearchTerms("车票。我们走开了。买了吗？", "auto").tokens.includes("买票"));
});

test("自动补词不得跨语句、虚词或用户身份，明确检索仍按原始词查询", () => {
  const tokens = (text: string) => recallSearchTerms(text, "auto").tokens;
  assert.ok(tokens("你见过砚匣里的东西吗？").includes("砚匣"));
  for (const line of ["捡了砚，匣里是空的", "捡了砚。匣里是空的", "砚和匣子都在", "砚\n匣里", "砚你匣里"])
    assert.ok(!tokens(line).includes("砚匣"));
  assert.deepEqual(tokens("自己，告诉，最近，回想，那个"), []);
  assert.deepEqual(recallSearchTerms("自己，告诉", "agent").tokens, ["自己", "告诉"]);
});

test("短指代能找回上轮主体，独立话题、打断内容和带日期的旧话不污染检索", () => {
  const history = [
    message(1, "昨天我找到了那把蓝伞。" + "雨".repeat(700)),
    message(2, "伞尾刻着你的名字。", "assistant"),
    message(3, "不完整的误导", "assistant", "interrupted"),
  ];
  const pending = [message(4, "你还记得它吗？")];
  const query = recallContextQuery(pending, [...history, ...pending], "");
  assert.ok(query.length <= 500);
  assert.match(query, /^你还记得它吗？.*蓝伞.*伞尾/u);
  assert.doesNotMatch(query, /误导/u);
  assert.equal(recallContextQuery([message(5, "下一班车呢？")], history, ""), "下一班车呢？");
  assert.equal(recallContextQuery(pending, history, "旧任务"), "你还记得它吗？ 旧任务");
  const date = (text: string) => extractDateRange(text, now, "Asia/Shanghai");
  assert.deepEqual(date("昨天借了什么？"), {dateFrom:"2026-12-14",dateTo:"2026-12-14"});
  assert.deepEqual(date("大前天借了什么？"), {dateFrom:"2026-12-12",dateTo:"2026-12-12"});
  assert.deepEqual(date("今天我又想起去年你送的蓝伞。"), {});
  assert.deepEqual(date("昨天的事和前天一样吗？"), {});
  assert.deepEqual(extractDateRange("昨天在桥上怎么约的？", now, "Asia/Shanghai", true), {});
  assert.deepEqual(date("记得 2026-01-02 的约定吗？"), {dateFrom:"2026-01-02",dateTo:"2026-01-02"});
});

test("故事续写为末问和末答留出独立空间，长旧事不会顶掉最新线索", () => {
  const q = storyContextQuery([message(1,"旧事".repeat(600)), message(2,"霜叶号靠岸了。"+"甲".repeat(600)),
    message(3,"我看到了。"+"乙".repeat(900)+"北码头。","assistant"), message(4,"未发布","assistant","failed")]);
  assert.ok(q.length <= 500);
  assert.match(q,/霜叶号.*北码头。$/u);
  assert.doesNotMatch(q,/未发布/u);
});

test("进展追问只有缺少具体对象时才延续旧话题，分批输入保留本轮主体", () => {
  const recent = [message(1, "博物馆的印章不见了。"), message(2, "我托人去问了。", "assistant")];
  for (const content of ["之前是谁管的？后来处理到哪一步了？", "那件事有结果了吗？", "当时到底是谁给的？"]) {
    assert.match(recallContextQuery([message(3,content)],recent,""),/印章/u);
  }
  for (const content of ["后来图书馆的事有结果了吗？", "上次车票是谁给的？", "谁来接我？"]) {
    assert.equal(recallContextQuery([message(3,content)],recent,""),content);
  }
  assert.doesNotMatch(recallContextQuery([message(3,"聊聊那只小猫。"),message(4,"后来呢？")],recent,""),/印章/u);
  assert.match(interactionHint(["那件事有结果了吗？"],true,true),/有依据的最后一步/u);
  assert.equal(interactionHint(["那件事有结果了吗？"],true,false),"");
  assert.equal(interactionHint(["我已经完成了。"],true,true),"");
  const limits = ["只允许借展一天。", "不许带出大厅。"];
  assert.match(interactionHint(limits, true, true), /每一项都按当事人允许的范围/u);
  assert.equal(interactionHint(limits, true, false), "");
  assert.doesNotMatch(interactionHint(["我只想吃一口。"], true, true), /每一项/u);
});

test("识别本人连续的提问和动作结构，不把一句旁白或一次中断当作征求同意", () => {
  const replies = ["*他转过身。*“等一班车吗？”", "*他把杯子放下。*“你愿意帮我吗？”"];
  assert.equal(recentRhythmHint(replies,false), "");
  assert.match(recentRhythmHint([...replies, "*他侧过身。*“要我留下来吗？”"],false),/先铺动作/u);
  assert.equal(recentRhythmHint([replies[0]!,"“走吧。”"],false),"");
  assert.equal(recentRhythmHint(["干嘛？","怎么了？"],true), "");
  assert.equal(lastReplyProposed([message(1,replies[0]!,"assistant")]),true);
  assert.equal(lastReplyProposed([message(1,replies[0]!,"assistant","interrupted")]),false);
  assert.equal(lastReplyProposed([message(1,"*为什么会这样？*“走吧。”","assistant")]),false);
  assert.equal(lastReplyProposed([message(1,"可以吗？","assistant"),message(2,"我再看看")]),false);
  assert.equal(lastReplyProposed([message(1,"“你负责核对账本，我去门口等。”","assistant")]),true);
  assert.match(interactionHint(["刚才有人拿错了我的包。"],true,true),/物主/u);
  assert.equal(interactionHint(["刚才有人拿错了我的包。"],true,false),"");
});

test("话题惯性仅依据多轮本人发言，用户主动接续时不施加换题偏好", () => {
  const replies = ["“火车票，行李箱，都找到了吗？”","火车票放进行李箱吧。"];
  assert.equal(keepsReturningToTopic(replies,["花园里哪棵开花了？"]),true);
  assert.equal(keepsReturningToTopic(replies,["行李箱有几个？"]),false);
  assert.equal(keepsReturningToTopic(replies,["那件事有结果了吗？"]),false);
  assert.equal(keepsReturningToTopic(["*火车票，行李箱。*“走吧。”",replies[1]!],["今天吃什么？"]),false);
});

test("重复提醒只比较不同回复的旁白，保护台词与短称呼，短信单独统计", () => {
  assert.ok(hasRecentBoundary([message(1, "明早我自己走，别来接我。")]));
  assert.equal(hasRecentBoundary([message(1, "明天先别来。", "assistant")]), false);
  const narration = "*她慢慢低下头，松开手。*";
  assert.equal(recentExpressionHint([narration+narration],false),"");
  assert.equal(recentExpressionHint(["“我始终记得那一天。”","“我始终记得那一天。”"],false),"");
  assert.match(recentExpressionHint([narration,"*她慢慢低下头。*"],false),/近几轮重复/u);
  assert.equal(recentExpressionHint(["师姐，你好。","师姐，晚安。"],true),"");
  assert.match(recentExpressionHint(["早点休息吧。","早点休息吧。"],true),/客套/u);
  assert.equal(voiceDirection("现代白话，不用古装腔，动作与台词 1:1",true,true).includes("动作"),false);
  assert.equal(voiceDirection("古风对白，刻意使用文言",false,true),"");
  assert.equal(voiceDirection("不要现代白话，整段用文言。动作与台词不要求1:1。",false,true),"");
  assert.equal(voiceDirection("动作与台词切勿 1:1 机械对应。",false,true),"");
  assert.match(voiceDirection("动作与台词 1:1，现代温婉白话，严禁古装腔。",false,true),/白话.*一对一/u);
  assert.doesNotMatch(voiceDirection("动作与台词 1：1",false,false), /一两拍/u);
});

const scene = windowSceneStateSchema.parse({
  progression:{currentStageId:"a"},
  roleAttire:{state:"custom",effectiveClothing:"紫色围巾"},
  present:[{name:"阿琴",kind:"role",subtext:"暂时不敢提借书",mood:"迟疑"},
    {name:"旁人",kind:"npc",subtext:"旁人隐情"},{name:"用户",kind:"protagonist",subtext:"用户隐情"}],
  relationshipAndTone:{relationshipDynamics:"失约后尚未和好"},
  goals:[{title:"借谱",status:"active",progress:"等乐团回信"},{title:"换弦",status:"completed",progress:"已换弦"}],
  timeAndScene:{location:"旧车站"},
});

test("明确跳时才结束持续动作，保留人物、持有物与上次见面留下的关系", () => {
  for (const cue of ["第二晚，还是这段河堤，只剩我们俩。", "（三天后）我推开琴房门。", "次日清晨，我来了。",
    "（次日清晨）要不要吃早饭？", "三天后，我按约好的时间来找你。", "第二天一早", "又过了一周。",
    "两周过去了。我重新推开门。", "转眼过去了几个月。你还记得我吗？", "*转眼间，过了两天*"]) {
    assert.equal(startsLaterScene([message(1, cue)]), true, cue);
  }
  for (const cue of ["“第二天，我们再来。”", "如果第二天还下雨呢？", "第二天，我应该穿什么？", "明早再见。",
    "第二天，打算去哪里？", "三天后，我们再见吧。", "第二天，你还来吗？",
    "“转眼过去了两周。”这段旁白怎么改？", "转眼过去了两周吗？", "两个月后，我们再见吧。",
    "两天后，我会来取文件。", "两周后，请你提醒我带票。", "两天后，记得把登记册带来。", "两个月后，我想再来一次。"]) {
    assert.equal(startsLaterScene([message(1, cue)]), false, cue);
  }
  const before = windowSceneStateSchema.parse({
    ...scene, spatialRelations: "并肩", contactPresence: "face_to_face",
    timeAndScene: { clockMode: "story", storyTime: "初一深夜", fixedAppearance: "木桥", lightingAndEnv: "月光", weather: "雨" },
    present: [{ ...scene.present[0], position: "左侧半步", action: "牵着手", actionOngoing: true, holding: "琴盒" }],
  });
  assert.equal(prepareSceneForNextTurn(before).present[0]?.action, "牵着手");
  assert.equal(prepareSceneForNextTurn(before, { allowedBuiltinGroups: new Set() }, true), before);
  assert.equal(prepareSceneForNextTurn(before, { allowedBuiltinGroups: new Set(["present_and_spatial"]) }, true).timeAndScene.storyTime, "初一深夜");
  assert.equal(prepareSceneForNextTurn(before, { allowedBuiltinGroups: new Set(["time_and_scene"]) }, true).present[0]?.action, "牵着手");
  const after = prepareSceneForNextTurn(before, {}, true);
  assert.deepEqual(after.timeAndScene, { ...before.timeAndScene, storyTime: "", lightingAndEnv: "", weather: "" });
  assert.equal(after.contactPresence, "unknown");
  assert.equal(after.spatialRelations, "");
  assert.equal(after.present[0]?.position, "");
  assert.equal(after.present[0]?.action, "");
  assert.equal(after.present[0]?.actionOngoing, undefined);
  assert.equal(after.present[0]?.holding, "琴盒");
  assert.match(formatSceneStateForPrompt(before), /【在场人物】.*手持琴盒/u);
  const returning = formatSceneStateForPrompt(before, { prior: true });
  assert.match(returning, /【上次相处状态】用户与角色面对面/u);
  assert.match(returning, /【上次空间关系】并肩/u);
  assert.match(returning, /【上次在场】.*当时手持琴盒/u);
  const earlier = formatSceneStateForPrompt(after, { prior: true });
  assert.match(earlier, /【上次在场】.*当时手持琴盒/u);
  assert.doesNotMatch(earlier, /【在场人物】|牵着手|左侧半步|初一深夜/u);
  assert.equal(after.present[0]?.subtext, "暂时不敢提借书");
  assert.deepEqual(after.relationshipAndTone, before.relationshipAndTone);
  assert.equal(before.present[0]?.action, "牵着手");
});

function build(channel: "phone"|"scene", groupChat=false, locked=false, large=false, story=false, previousUserAt="2026-12-12T01:05:00Z", pending="", goals=false, returningFromPhone=false) {
  const preset = createDefaultRoleDialoguePresetConfig();
  preset.builtinGroups.present_and_spatial.enabled = true;
  preset.builtinGroups.relationship_and_tone.enabled = true;
  preset.builtinGroups.time_and_scene.enabled = true;
  preset.builtinGroups.goals.enabled = goals;
  if (story) preset.interiority="allow_inline";
  const card = {spec:STAGE_CARD_BUNDLE_SPEC,name:"阿琴",defaultStageId:"a",greetings:[],stages:[
    {stageId:"a",order:1,title:"初见",profile:"修琴师",style:"轻快简净",
      phoneVoiceHint:"短信使用敬称",examples:[
        {user:"第一问",assistant:"“琴弦还没调好。”"},
        {user:"次问",assistant:"“第二例"+(large?"练".repeat(9000):"")+"。”"},
      ],transitions:[{toStageId:"b",trigger:"{{user}}与{{char}}明确决定一起登台"}]},
    {stageId:"b",order:2,title:"搭档",profile:"未来设定",transitions:[],examples:[]},
  ]};
  return createPromptBuilder({now:()=>now}).buildSystemPrompt({
    roleContext:{builtinKey:null,isBuiltin:false,displayName:"阿琴",bioText:"",definitionText:"",definitionPayload:{stageCardSet:card},state:{},stateVersion:1},
    recallBriefs:[],recallWarning:null,skillBriefs:[],warnings:[],tools:[],pendingMessages:pending?[message(2,pending)]:[],taskBrief:null,continuation:null,autonomy:null,
    outfitBrief:null,segmentHalt:null,groupChat,replyChannel:channel,dialoguePreset:resolveEffectiveRolePreset(preset),
    previousUserAt, returningFromPhone,
    sceneLedger:{enabled:true,state:{...scene,progression:{currentStageId:"a",stageLocked:locked},
      ...(story ? {timeAndScene:{...scene.timeAndScene,clockMode:"story",storyTime:"前一日傍晚"}} : {})}},
  });
}

test("仅有一行设定的角色沿用同一套选择与语体规则，兼顾显式节奏、护栏和群聊", () => {
  const make = (channel: "phone"|"scene", groupChat=false, enabled=true, rich=false) => {
    const preset = createDefaultRoleDialoguePresetConfig();
    preset.guardrailsEnabled = enabled;
    if (rich) preset.replyPacing = "rich";
    return createPromptBuilder({now:()=>now}).buildSystemPrompt({
      roleContext:{builtinKey:null,isBuiltin:false,displayName:"秦城",bioText:"",definitionText:"住在山里的木工。",definitionPayload:{},state:{},stateVersion:1},
      recallBriefs:[],recallWarning:null,skillBriefs:[],warnings:[],tools:[],pendingMessages:[message(3,"下雨了。")],taskBrief:null,continuation:null,autonomy:null,
      outfitBrief:null,segmentHalt:null,groupChat,replyChannel:channel,dialoguePreset:resolveEffectiveRolePreset(preset),
      dialogueMode:groupChat?"story":"chat",recentReplies:["*她放下书。*“还等一会儿吗？”","*点头。*“走吗？”","*走近。*“来吗？”"],previousProposal:true,repeatedTopic:true,
    });
  };
  const scene = make("scene");
  assert.match(scene.requiredFooter!,/转开话题不算答应.*自己在意的事.*眼下的小偏好/u);
  assert.match(scene.optional.join("\n"),/反复提过/u);
  assert.match(scene.optional.join("\n"),/先铺动作/u);
  assert.doesNotMatch(scene.turnRequired!,/先铺动作/u);
  assert.doesNotMatch(JSON.stringify(scene),/nd:scene|角色阶段核心设定/u);
  assert.match(make("phone").sessionStable!,/只接短信里能知道的事/u);
  assert.match(make("scene",true).sessionStable!,/交给下一位/u);
  assert.doesNotMatch(make("scene",true,true,true).sessionStable!,/交给下一位/u);
  assert.doesNotMatch(JSON.stringify(make("scene",false,false)),/转开话题不算答应|先铺动作|反复提过|眼下的小偏好/u);
  assert.doesNotMatch(JSON.stringify(build("scene")),/眼下的小偏好|交给下一位/u);
});

test("手机聊完回到现场，先前站位仅作上次见面记录，不推断已经跳时或改动关系", () => {
  const last = JSON.stringify(build("scene", false, false, false, false, undefined, "回来了。", false, true));
  assert.match(last, /【上次见面记录】.*【上次场景】.*旧车站.*【上次在场】/u);
  assert.match(last, /失约后尚未和好/u);
  assert.doesNotMatch(last, /已切到另一日|【当前场景账本（最新一份，仅此一份）】/u);
  assert.match(JSON.stringify(build("scene")), /【时空与场景】.*旧车站/u);
});

test("核对进展时只提醒当前可见的未决目标，禁用或转短信不带入私有账本",()=>{
  const check = (channel: "scene"|"phone", pending: string, goals = true) =>
    build(channel,false,false,false,false,undefined,pending,goals).requiredFooter ?? "";
  const cue = check("scene","后来有结果了吗？");
  assert.match(cue,/此刻的事实边界.*等乐团回信/u);
  assert.doesNotMatch(cue,/已换弦/u);
  assert.doesNotMatch(check("scene","晚饭吃什么？"),/等乐团回信/u);
  assert.doesNotMatch(check("scene","后来有结果了吗？",false),/等乐团回信/u);
  assert.doesNotMatch(check("phone","后来有结果了吗？"),/等乐团回信/u);
});

test("同日短信提供发送间隔线索，剧情时钟和跨日不会硬贴今天",()=>{
  const before = new Date(now.getTime()-20*60_000).toISOString();
  assert.match(build("phone",false,false,false,false,before).turnRequired!,/上一条用户发言也在今天/u);
  assert.doesNotMatch(build("phone",false,false,false,true,before).turnRequired!,/上一条用户发言也在今天/u);
  assert.doesNotMatch(build("phone",false,false,false,false,before,"第二天，我在楼下了。").turnRequired!,/上一条用户发言也在今天/u);
  assert.doesNotMatch(build("phone").turnRequired!,/上一条用户发言也在今天/u);
});

test("手机读本人关系余波，现场、服饰和他人潜台词留在原处，尊重关闭分组",()=>{
  const text=JSON.stringify(build("phone"));
  assert.match(text,/短信使用敬称/u);
  assert.match(text,/失约后尚未和好/u);
  assert.match(text,/暂时不敢提借书/u);
  assert.doesNotMatch(text,/紫色围巾|旁人隐情|用户隐情|旧车站|轻快简净|琴弦还没调好|stageProposal|未来设定/u);
  assert.equal(phoneRelationshipHint(scene,new Set(),"阿琴"),"");
  assert.doesNotMatch(phoneRelationshipHint(scene,new Set(["present_and_spatial"]),"他人"),/暂时不敢/u);
});

test("短信回场保留完整关系条件，不截掉末尾的撤回，也不拼接他人心声", () => {
  const state = structuredClone(scene);
  const old = "那天两人聊了许多关于周末的安排。".repeat(11) + "开头曾答应同行，后来明确撤回，不用去等。";
  state.relationshipAndTone.relationshipDynamics = old;
  assert.ok(old.length > 180);
  const phone = phoneRelationshipHint(state, undefined, "阿琴");
  assert.ok(phone.includes(old));
  assert.doesNotMatch(phone, /用户隐情|旁人隐情/u);
  state.relationshipAndTone.relationshipDynamics = old.repeat(3);
  assert.ok(!phoneRelationshipHint(state, undefined, "阿琴").includes("周末的安排"));
  assert.ok(!phoneRelationshipHint(state, new Set(), "阿琴"));
});

test("锁定与群聊不向演员提供跳转指令，群聊不重复灌入直聊工具说明",()=>{
  const story=build("scene",false,false,false,true);
  assert.equal(story.dialogueClock,undefined);
  assert.match(story.turnRequired??"",/剧情推进时钟/u);
  assert.doesNotMatch(story.turnRequired??"",/实际发送时间/u);
  assert.doesNotMatch(story.requiredFooter??"",/只写镜头能拍到/u);
  const direct=JSON.stringify(build("scene"));
  assert.match(direct,/stageProposal/u);
  assert.match(direct,/用户与阿琴明确决定一起登台/u);
  assert.match(direct,/上一次发言的实际发送时间为 2026-12-12/u);
  assert.doesNotMatch(JSON.stringify(build("scene",false,true)),/stageProposal|明确决定一起登台/u);
  const group=JSON.stringify(build("scene",true));
  assert.doesNotMatch(group,/stageProposal|明确决定一起登台|可用工具规则|本次说定的事/u);
  assert.match(group,/轻快简净/u);
});

test("多阶段作者示例整组必保，容不下时明确报错，不改动原卡与原话",()=>{
  const prompt=build("scene",false,false,true);
  prompt.sessionStable+="\n本席私有要求";
  const original=prompt.sessionStable;
  const request:ModelRequest={modelName:"offline",system:"",tools:[],messages:[
    {role:"assistant",content:"答应过周五调琴",source:{messageId:"prior"}},
    {role:"user",content:"今天可以了吗？",source:{currentUserRequest:true}},
  ]};
  for(const protocol of ["openai-chat","google-gemini","anthropic-messages"] as const){
    const select=(maxInputChars:number)=>selectAgentContext({request,protocol,baseUrl:"https://offline.invalid/v1",
      prompt,maxInputChars,maxOutputChars:128,evidenceQuery:"调琴",resuming:false});
    assert.match(select(30000).system,/第二例/u);
    assert.throws(()=>select(6500),{code:"MODEL_CONTEXT_EXCEEDED"});
    const chosen=select(19000);
    assert.match(chosen.system,/修琴师.*轻快简净.*琴弦还没调好.*本席私有要求/su);
    assert.ok(chosen.system.includes("第二例"+"练".repeat(9000)));
    assert.equal(chosen.promptBudgetReport.protectedExamples,2);
    assert.doesNotMatch(chosen.system,/未来设定/u);
    assert.equal(chosen.messages[0]?.content,"答应过周五调琴");
    request.messages[0]!.content = "超长".repeat(25000);
    assert.match(select(19000).system,/第二例/u, "放不下的旧历史不应挤走任何示例");
    request.messages[0]!.content = "答应过周五调琴";
    assert.match(chosen.turnContext??"",/明确决定一起登台/u);
    assert.equal(prompt.sessionStable,original);
    assert.throws(()=>select(260),{code:"MODEL_CONTEXT_EXCEEDED"});
  }
});

test("阶段二 #5（Codex M5-1/M5-2）：世界书回指收紧新话题误召回、支持成对引号、严守渠道缺省与历史连续性", () => {
  for (const ok of ["那票呢？", "“那票呢？”", "后来呢？", "那边周末开不开？", "那边还在下雨吗", "那边还在下雨吗？"]) {
    assert.equal(isWorldbookFollowUp([{ content: ok }]), true, ok);
  }
  for (const nope of ["那今晚吃什么？", "其实我买了新鞋。", "这周天气如何？", "第二天，那票呢？", "", "她还在睡觉。", "她还在睡觉呢。", "她还在呢。", "她知道怎么回家。", "他还有一双新鞋。", "刚才我还在上班。", "那边还在下雨呢。", "那家正在装修呢。"]) {
    assert.equal(isWorldbookFollowUp([{ content: nope }]), false, nope);
  }
  const sceneHistory = [
    message(1, "灰塔车站现在开吗？", "user", "received"),
    message(2, "只在傍晚开。", "assistant", "completed"),
  ];
  // 缺省 channel 视为 scene，不得借用到 phone 渠道
  assert.deepEqual(worldbookFollowUpSources([message(3, "那票呢？", "user", "received")], sceneHistory, "phone"), []);
  assert.equal(worldbookFollowUpSources([message(3, "那票呢？", "user", "received")], sceneHistory, "scene").length, 2);
  // 遇到序号断口或未达/已删用户消息停止回扫
  assert.deepEqual(worldbookFollowUpSources([message(5, "那票呢？", "user", "received")], sceneHistory, "scene"), []);
  assert.deepEqual(worldbookFollowUpSources(
    [message(3, "那票呢？", "user", "received")],
    [message(1, "灰塔车站现在开吗？", "user", "pending"), message(2, "只在傍晚开。", "assistant", "completed")],
    "scene",
  ).length, 1);
  assert.deepEqual(worldbookFollowUpSources(
    [message(2, "那票呢？", "user", "received")],
    [message(1, "灰塔车站现在开吗？", "user", "deleted")],
    "scene",
  ), []);
  // Codex M6-1：明确停止与身体边界在近期边界核对中亦生效
  for (const stopLine of ["别亲我。", "停下，离我远点！", "我拒绝。", "停！", "“停！”", "停一下！", "停！别继续了。", "停手！", "别吻我。", "别搂我。"]) {
    assert.equal(hasRecentBoundary([message(1, stopLine, "user", "received")]), true, stopLine);
  }
});
