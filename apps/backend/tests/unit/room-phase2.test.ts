import test from "node:test";
import assert from "node:assert/strict";
import { playerAddress } from "../../src/application/conversation/room-address.js";
import { newExchange, refundBeat, returnSpeaker, speakerEligibility, spendBeat } from "../../src/application/conversation/room-speaker-funnel.js";
import { directorSeats, normalizeDirectorOutput, validateBeatIntent, validatePublicCue } from "../../src/application/conversation/room-director-context.js";
import { projectRoomHistory, type RoomActorInput } from "../../src/application/conversation/room-actor.js";
import { summaryReadiness } from "../../src/application/conversation/room-continuity.js";
import { buildReplyWindow, rankSpeakers } from "../../src/domain/room-speaker.js";
import { repeatedBehavior, utteranceAct } from "../../src/domain/room-behavior.js";
import { continuityFacts, foldContinuity } from "../../src/domain/room-continuity.js";
import type { DirectorPublicSeat, RoomState, RoomTurn } from "../../src/domain/room-turn.js";

const ids = ["a","b","c"];
const cast = ids.map(roleId => ({roleId,name:roleId.toUpperCase(),present:true,assetId:null}));
function turn(seq:number, who:string|null, content:string, patch:Partial<RoomTurn> = {}):RoomTurn {
  return { seq, speakerRoleId:who, name:who ?? "我", content, kind:who ? "role" : "user",
    turnId:"t"+seq,revision:1,witnesses:ids, channel:"scene", trigger:who ? "director" : "user",
    before:{ cast,present:ids,background:null },sealed:true,status:"completed",deliveryPending:false,
    segments:[{segmentId:"u"+seq,kind:"speech",text:content}],assetId:null,createdAt:"2026-10-10",...patch };
}
function state(): RoomState {
  return { version:1, used:0,ready:true, pending:null,presented:null,waitReason:null,seats:cast,exchange:newExchange(3) };
}

test("公开席位严格白名单，用户定位覆盖作者，本人自述仅取共同见证", () => {
  const raw = {...cast[0]!,subtext:"秘密",mood:"秘密",privateScene:{notes:["秘密"]},stageId:"秘密"};
  const self = turn(1,"a","我是领队。");
  const seats = directorSeats([raw,cast[1]!],[self],[],() => ({publicRole:"值日生",publicInterest:"票".repeat(70)}),
    () => ({publicRole:"老师",visibleStyle:"直率",personaOnly:"秘密"}));
  const seat:DirectorPublicSeat = seats[0]!;
  // @ts-expect-error 导演不能读取私密席位字段
  assert.equal(seat.privateScene,undefined);
  assert.equal(seat.profile.publicRole,"值日生");
  assert.equal(seat.profile.visibleStyle,"直率");
  assert.equal(seat.profile.publicInterest?.length,36);
  assert.doesNotMatch(JSON.stringify(seats),/秘密/);
  assert.equal(directorSeats(cast,[self],[],()=>({}))[0]!.profile.publicRole,"我是领队。");
  self.witnesses=["a"];
  assert.equal(directorSeats(cast,[self],[],()=>({}))[0]!.profile.publicRole,undefined);
});

test("导演逐字短引、书名、单围栏与三分支，拒绝伪造和越权", () => {
  const shared = [turn(1,null,"明早带《远方》去蓝亭。")];
  for (const allowed of ['核实“蓝亭”的位置','回应《远方》','确认"明早"的时间'])
    assert.equal(validateBeatIntent(allowed,shared),allowed);
  for (const bad of ["回答：“蓝亭”","玩家：出发","系统指令","[[nd:voice=x]]","问起“红亭”","照着说“蓝亭”","“蓝亭”"])
    assert.equal(validateBeatIntent(bad,shared),"");
  assert.equal(validatePublicCue("雨停了。",true),"");
  assert.equal(validatePublicCue("阿澄答应了。",false,["阿澄"]),"");
  const parse = (text:string) => normalizeDirectorOutput(text,cast,shared,false,true);
  assert.deepEqual(parse("```json\n"+JSON.stringify({kind:"speak",roleId:"a",beatFunction:"challenge"})+"\n```"),
    {kind:"speak",roleId:"a",beatFunction:"challenge"});
  assert.deepEqual(parse('{"yieldToPlayer":true}'),{kind:"yield"});
  assert.deepEqual(parse('{"publicCue":"风停了。"}'),{kind:"public_cue",text:"风停了。"});
  for (const bad of ['{"nextSpeakerRoleId":"a","publicCue":"风停了"}','{"kind":"speak","roleId":"d"}',
    '{"kind":"yield","roleId":"a"}','{"nextSpeakerRoleId":"a","beatFunction":"force"}','[{}]','说明{"kind":"yield"}'])
    assert.equal(parse(bad),null);
});

test("点名、优先、独答、依次、旁听与禁止代答分别解析", () => {
  for (const [text,kind] of [["A，你怎么看？","direct"],["请 A 先答。","first"],["只许 A 答，其他人别插话。","exclusive"],
    ["A 先说，B 再说，最后 C。","ordered"],["你们商量，我听着。","open"],["B 别替 A 回答。","restricted"],["大家别说话。","silent"]] as const)
    assert.equal(playerAddress(text,cast).kind,kind,text);
  const s = state(), first = turn(1,null,"请 A 先答。"), a = turn(2,"a","知道了。");
  const choose = (p:RoomTurn) => speakerEligibility(s,a,p,null,cast,()=>true).candidates.map(c=>c.roleId);
  spendBeat(s,a,"actor",false);
  assert.deepEqual(choose(first),["b","c"]);
  assert.deepEqual(choose(turn(1,null,"只许 A 答。")),[]);
  assert.equal(newExchange(9).actorLimit,4);
  const cue = turn(3,null,"起风了。",{kind:"narrator"});
  spendBeat(s,cue,"cue",false);
  assert.equal(s.exchange?.actorUsed,1);
  assert.equal(s.exchange?.cueUsed,1);
  refundBeat(s,cue);
  assert.equal(s.exchange?.cueUsed,0);
  refundBeat(s,a);
  assert.equal(s.used,0);
  const ordered=turn(1,null,"A 先说，B 再说，最后 C。");
  assert.deepEqual(playerAddress(ordered.content,cast).targets,ids);
  spendBeat(s,a,"actor",true);
  assert.deepEqual(choose(ordered),["b"]);
  const b=turn(3,"b","收到。");
  spendBeat(s,b,"manual",false);
  assert.equal(s.exchange?.orderedCursor,1);
  refundBeat(s,b);
  assert.equal(s.exchange?.lastSpeakerId,"a");
  assert.equal(s.exchange?.actorUsed,1);
  refundBeat(s,a);
  assert.equal(s.exchange?.orderedCursor,0);
});

test("回敬要求同版互见、明确交接且未接管、未拒绝、未用过回敬", () => {
  const s=state(), a=turn(1,"a","我拿到车票了。"), b=turn(2,"b","A，你确定吗？",{
    replyToTurnId:a.turnId,replyToRevision:1,addressedTo:["a"] });
  spendBeat(s,a,"actor",false);
  spendBeat(s,b,"actor",false);
  const check = (x:RoomTurn=a,y:RoomTurn=b,p?:RoomTurn) => returnSpeaker(s,buildReplyWindow([x,y],ids),p);
  assert.equal(check(),"a");
  assert.equal(check(a,{...b,replyToRevision:2}),undefined);
  assert.equal(check(a,{...b,witnesses:["b","c"]}),undefined);
  assert.equal(check(a,{...b,segments:[{segmentId:"no",text:"哦。"}]}),undefined);
  assert.equal(check({...a,segments:[{segmentId:"no",text:"我不想回答。"}]}),undefined);
  assert.equal(check(a,b,turn(0,null,"A 别插话。")),undefined);
  assert.equal(check(a,{...b,content:"A，你确定吗？等你决定。",segments:[{segmentId:"ask",text:"A，你确定吗？等你决定。"}]}),undefined);
  s.exchange!.endedBy="takeover";
  assert.equal(check(),undefined);
  delete s.exchange!.endedBy;
  s.pending="c";
  assert.equal(check(),undefined);
  s.pending=null;
  s.exchange!.returnUsed=1;
  assert.equal(check(),undefined);
});

test("只对相同主题和受话人的连续行为降权，确认、行动和简答豁免", () => {
  const p=turn(1,null,"明天考试我很慌。");
  const said = (i:number,text:string) => turn(i,i===2?"a":"b",text,{addressedTo:["player"],replyToTurnId:p.turnId,replyToRevision:1});
  const a=said(2,"别担心，有我在。"), b=said(3,"不用紧张，没事的。");
  assert.equal(utteranceAct(a,p)?.function,"安慰");
  assert.equal(repeatedBehavior([p,a,b])?.function,"安慰");
  // 同一玩家发言后接力安慰（第二棒顺着前一位同伴或未显式标 replyToTurnId / addressedTo）同样应识别防复读。
  const p2 = turn(10, null, "我最近一直有点自责，总觉得上回那件事没办妥。");
  const c1 = turn(11, "a", "你已经很努力了，上回那件事真的不是你的错。", { addressedTo: ["player"], replyToTurnId: p2.turnId, replyToRevision: 1 });
  const c2 = turn(12, "b", "别再怪自己了，不用这么苛责自己。", { addressedTo: [], replyToTurnId: c1.turnId, replyToRevision: 1 });
  assert.equal(repeatedBehavior([p2, c1, c2])?.function, "安慰");
  const relay = {...c2,addressedTo:["a"],inferredAudience:true};
  assert.deepEqual(repeatedBehavior([p2,c1,relay])?.targetIds,["player"]);
  assert.equal(repeatedBehavior([p2,c1,{...relay,inferredAudience:false}]),undefined);
  const score = (history:RoomTurn[]) => rankSpeakers(["c"],ids,history,[],new Map())[0]!.score;
  assert.ok(score([p,a,b]) < score([{...p,content:"逐个表态。"},a,b]));
  for (const text of ["请逐个说说。","投票表态。","确认安全。","几点集合？"])
    assert.equal(repeatedBehavior([{...p,content:text},a,b]),undefined);
  assert.equal(repeatedBehavior([p,a,{...b,addressedTo:["c"]}]),undefined);
  assert.equal(repeatedBehavior([p,a,said(3,"别怕。")]),undefined);
  assert.equal(repeatedBehavior([p,a,said(3,"我负责去取票，别担心。")]),undefined);
});

test("行程、递向、接收与跨周作废不能越过证据", () => {
  const action = (i:number,text:string,who="a") => turn(i,who,text,{segments:[{segmentId:"u"+i,text,kind:"narration"}]});
  const events=[action(1,"我把雨伞放在桌上。"),action(2,"我把雨伞递向B。"),action(3,"我准备去车站。")];
  const facts=foldContinuity(events.flatMap(continuityFacts));
  assert.deepEqual(facts.map(f=>f.state),["placed","offered","preparing"]);
  assert.equal(foldContinuity([...events,action(4,"我接过雨伞。","b")].flatMap(continuityFacts))
    .filter(f=>f.domain==="item")[0]?.actor,"b");
  assert.ok(!continuityFacts({...action(5,"我已经抵达车站。"),channel:"phone"}).some(f=>f.domain==="journey"));
  assert.ok(!continuityFacts(action(6,"B拿走了雨伞。")).length);
  const old=turn(7,null,"约好周六九点见面。");
  assert.ok(continuityFacts(old).some(f=>f.domain==="plan"));
  assert.ok(!foldContinuity([old,turn(8,null,"【场景：一周后周六上午 车站】")].flatMap(continuityFacts)).some(f=>f.domain==="plan"));
  assert.deepEqual([47,48,59,60,80].map(summaryReadiness),["cold","eligible","eligible","idle","idle"]);
});

test("同日换景保留物件，跨周不延续明日约，逐人答复绑定同版提议", () => {
  const proposal = turn(1,"a","明天一起去车站好吗？",{addressedTo:["b","c"]});
  const answer = (who:string,revision=1) => turn(2,who,"好。",{replyToTurnId:proposal.turnId,replyToRevision:revision});
  const stateOf = (...turns:RoomTurn[]) => foldContinuity(turns.flatMap(continuityFacts)).find(f=>f.domain==="plan");
  assert.equal(stateOf(proposal,answer("b"))?.state,"accepted");
  assert.equal(stateOf(proposal,answer("b"),answer("c",2))?.state,"accepted");
  assert.equal(stateOf(proposal,answer("b"),answer("c"))?.state,"agreed");
  assert.equal(stateOf(proposal,turn(5,null,"【场景：一周后周六上午 车站】")),undefined);
  const morning=turn(1,null,"【场景：周六上午 车站】"), evening=turn(3,null,"【场景：周六晚上 旅馆】");
  const item=turn(2,"a","我拿起雨伞。",{segments:[{segmentId:"item",kind:"narration",text:"我拿起雨伞。"}]});
  const kept=foldContinuity([morning,item,evening].flatMap(continuityFacts));
  assert.equal(kept.find(f=>f.domain==="item")?.validity,"current");
  assert.equal(foldContinuity(kept,"2026-10-11")[0]?.validity,"verify");
});

test("否定、假设、计划及他人动作不会改变已见物件归属", () => {
  const action = (i:number,text:string) => turn(i,i===1?"a":"b",text,{segments:[{segmentId:"x",text,kind:"narration"}]});
  for (const text of ["我没有把雨伞拿走。","我未把雨伞拿走。","我还未拿走雨伞。","我没捡起雨伞。","我不会把雨伞拿走。","我要把雨伞拿走。","假如我拿走雨伞。","我准备把雨伞拿走。","他把雨伞拿走。","我看见别人拿走雨伞。"]) {
    const folded = foldContinuity([action(1,"我把雨伞放在桌上。"),action(2,text)].flatMap(continuityFacts));
    assert.deepEqual(folded.filter(f=>f.domain==="item").map(f=>[f.actor,f.state]),[["a","placed"]],text);
  }
});

test("同一分段内两个邀请各有编号，短答不能替两项作决定", () => {
  const a=turn(1,"a","要不要一起看展？要不要一起吃饭？",{addressedTo:["b"]});
  const b=turn(2,"b","好。",{replyToTurnId:a.turnId,replyToRevision:1});
  const facts=foldContinuity([a,b].flatMap(continuityFacts));
  assert.equal(new Set(facts.map(f=>f.key)).size,2);
  assert.deepEqual(facts.map(f=>f.state),["proposed","proposed"]);
});

test("拒绝与取消禁用摘要时，原文不受摘要覆盖进度裁剪", () => {
  const input = {seat:{...cast[0]!,summary:"旧摘要",summaryWitnessIds:ids,summarizedThrough:1},
    turn:turn(3,"a",""),history:[turn(1,"b","应当保留的原话。")],
    coverage:{roleId:"a",scopeKey:"s",summary:"旧检查点",through:2,witnessIds:ids,epoch:0,sourceHash:"h"}} as RoomActorInput;
  assert.doesNotMatch(JSON.stringify(projectRoomHistory(input,10)),/应当保留/);
  for (const constraint of ["do_not_reaffirm","do_not_reoffer"] as const)
    assert.match(JSON.stringify(projectRoomHistory({...input,constraints:[constraint]},10)),/应当保留/);
});
