import {createEmptyWindowSceneState,mergeSceneLedgerPatch,type SceneLedgerPatch,type WindowSceneState} from "../../domain/scene-ledger.js";

type Person = WindowSceneState["present"][number];
export interface RoomLedger {
  timeAndScene: WindowSceneState["timeAndScene"];
  positions: Omit<Person,"subtext">[];
  spatialRelations: string;
  userLocked: WindowSceneState["userLocked"];
}
interface Actor {roleId:string;name:string;subtext?:string;attire?:WindowSceneState["roleAttire"]}
type Cast=ReadonlyArray<{roleId:string;name:string}>;

export function actorScene(ledger:RoomLedger|undefined, actor:Actor, cast:Cast):WindowSceneState {
  const state=createEmptyWindowSceneState("story");
  if(ledger){
    state.timeAndScene=ledger.timeAndScene;
    state.spatialRelations=ledger.spatialRelations;
    state.userLocked=ledger.userLocked;
    state.present=ledger.positions.filter(p=>!p.name.startsWith("role:")||cast.some(s=>"role:"+s.roleId===p.name))
      .map(p=>({...p,subtext:p.name==="role:"+actor.roleId?actor.subtext??"":""}));
  }
  if(actor.attire)state.roleAttire=actor.attire;
  return state;
}

export function updateRoomLedger(previous:WindowSceneState,patch:SceneLedgerPatch,actor:Actor,cast:Cast,options:Parameters<typeof mergeSceneLedgerPatch>[2]={}) {
  const ownKey="role:"+actor.roleId;
  const resolveName=(name:string)=>{
    if(name===actor.name||name===actor.roleId||name===ownKey)return ownKey;
    const role=cast.find(s=>s.roleId===name||"role:"+s.roleId===name);
    if(role)return "role:"+role.roleId;
    const matches=cast.filter(s=>s.name===name);
    if(matches.length===1)return "role:"+matches[0]!.roleId;
    if(matches.length||name.startsWith("role:"))return null;
    return name.startsWith("npc:")?name:"npc:"+name;
  };
  // 模型的在场名单只是观察，不能增删真实席位。人物用稳定身份合并，私密信息只归当前演员。
  const observations=[...(patch.present??[]),...(patch.upsertPresent??[])].flatMap(p=>{
    const key=resolveName(p.name);
    if(!key)return [];
    return [{...p,name:key,kind:key.startsWith("role:")?"role" as const:p.kind,
      subtext:key===ownKey?(p.subtext??actor.subtext??""):""}];
  });
  const {state}=mergeSceneLedgerPatch(previous,{
    ...(patch.roleAttire?{roleAttire:patch.roleAttire}:{}),
    ...(patch.timeAndScene?{timeAndScene:patch.timeAndScene}:{}),
    ...(patch.spatialRelations!==undefined?{spatialRelations:patch.spatialRelations}:{}),
    upsertPresent:observations,
    removePresentNames:(patch.removePresentNames??[]).map(resolveName).filter((key):key is string=>!!key&&key.startsWith("npc:")),
  },options);
  actor.attire=state.roleAttire;
  actor.subtext=state.present.find(p=>p.name===ownKey)?.subtext??actor.subtext??"";
  return state;
}

export function publicRoomLedger(state:WindowSceneState):RoomLedger {
  return {timeAndScene:state.timeAndScene,spatialRelations:state.spatialRelations,userLocked:state.userLocked,
    positions:state.present.map(({subtext,...visible})=>visible)};
}
