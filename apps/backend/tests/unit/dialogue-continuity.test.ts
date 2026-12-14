import assert from "node:assert/strict";
import test from "node:test";
import { createPromptBuilder } from "../fixtures/prompt-builder.js";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { extractDateRange } from "../../src/application/conversation/conversation-prompt-builder.js";
import {
  hasRecentBoundary, phoneRelationshipHint, recentExpressionHint, recallContextQuery, startsLaterScene, storyContextQuery, voiceDirection,
} from "../../src/application/conversation/dialogue-continuity.js";
import { STAGE_CARD_BUNDLE_SPEC } from "../../src/domain/stage-card.js";
import { prepareSceneForNextTurn, windowSceneStateSchema } from "../../src/domain/scene-ledger.js";
import { createDefaultRoleDialoguePresetConfig, resolveEffectiveRolePreset } from "../../src/domain/dialogue-preset.js";
import type { ConversationMessageView } from "../../src/domain/conversation.js";
import type { ModelRequest } from "../../src/domain/model.js";

const now = new Date("2026-12-14T17:00:00Z");
const message = (sequence: number, content: string, sender: "user" | "assistant" = "user", status = "completed"): ConversationMessageView =>
  ({ messageId: String(sequence), windowId: "main", sender, status, sequence, createdAt: now.toISOString(), content });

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
  timeAndScene:{location:"旧车站"},
});

test("明确跳时才结束持续动作，保留人物、持有物与上次见面留下的关系", () => {
  for (const cue of ["第二晚，还是这段河堤，只剩我们俩。", "（三天后）我推开琴房门。", "次日清晨，我来了。",
    "（次日清晨）要不要吃早饭？", "三天后，我按约好的时间来找你。", "第二天一早", "又过了一周。"]) {
    assert.equal(startsLaterScene([message(1, cue)]), true, cue);
  }
  for (const cue of ["“第二天，我们再来。”", "如果第二天还下雨呢？", "第二天，我应该穿什么？", "明早再见。",
    "第二天，打算去哪里？", "三天后，我们再见吧。", "第二天，你还来吗？"]) {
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
  assert.equal(after.present[0]?.subtext, "暂时不敢提借书");
  assert.deepEqual(after.relationshipAndTone, before.relationshipAndTone);
  assert.equal(before.present[0]?.action, "牵着手");
});

function build(channel: "phone"|"scene", groupChat=false, locked=false, large=false, story=false, previousUserAt="2026-12-12T01:05:00Z", pending="") {
  const preset = createDefaultRoleDialoguePresetConfig();
  preset.builtinGroups.present_and_spatial.enabled = true;
  preset.builtinGroups.relationship_and_tone.enabled = true;
  preset.builtinGroups.time_and_scene.enabled = true;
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
    previousUserAt,
    sceneLedger:{enabled:true,state:{...scene,progression:{currentStageId:"a",stageLocked:locked},
      ...(story ? {timeAndScene:{...scene.timeAndScene,clockMode:"story",storyTime:"前一日傍晚"}} : {})}},
  });
}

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

test("只在预算不足时缩减整组示例，保留演员提示、原卡、完整近史和正文要求",()=>{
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
    const chosen=select(6500);
    assert.match(chosen.system,/修琴师.*轻快简净.*琴弦还没调好.*本席私有要求/su);
    assert.doesNotMatch(chosen.system,/第二例|未来设定/u);
    assert.equal(chosen.messages[0]?.content,"答应过周五调琴");
    request.messages[0]!.content = "超长".repeat(25000);
    assert.match(select(19000).system,/第二例/u, "缩短示例仍放不下的历史不应挤走任何示例");
    request.messages[0]!.content = "答应过周五调琴";
    assert.match(chosen.turnContext??"",/明确决定一起登台/u);
    assert.equal(prompt.sessionStable,original);
    assert.throws(()=>select(260),{code:"MODEL_CONTEXT_EXCEEDED"});
  }
});
