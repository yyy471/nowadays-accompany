import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {createRoomFixture} from "../fixtures/room-fixture.js";
import {actorScene,updateRoomLedger,publicRoomLedger} from "../../src/application/conversation/room-ledger.js";

test("同名演员按角色编号更新位置，每人只读自己的潜台词",()=>{
  const a={roleId:"a",name:"阿蓝"},b={roleId:"b",name:"阿蓝"},cast=[a,b];
  const left=updateRoomLedger(actorScene(undefined,a,cast),{upsertPresent:[{name:a.name,position:"左侧",subtext:"私人甲"}]},a,cast);
  const right=updateRoomLedger(actorScene(publicRoomLedger(left),b,cast),{upsertPresent:[{name:b.name,position:"右侧",subtext:"私人乙"},{name:"role:a",action:"挥手",subtext:"越权"}]},b,cast);
  const publicState=publicRoomLedger(right);
  assert.deepEqual(publicState.positions.map(p=>[p.name,p.position]),[["role:a","左侧"],["role:b","右侧"]]);
  assert.doesNotMatch(JSON.stringify(publicState),/私人|越权/);
  assert.deepEqual(actorScene(publicState,a,cast).present.map(p=>p.subtext),["私人甲",""]);
  assert.deepEqual(actorScene(publicState,b,cast).present.map(p=>p.subtext),["","私人乙"]);
});

test("经房间节点图提交公开场景，交棒隔离潜台词，撤回恢复棒前快照",async()=>{
  const requests:string[]=[];
  let ids:string[]=[];
  const f=createRoomFixture({async *stream(req){
    const i=requests.length;
    requests.push(JSON.stringify([req.system,req.turnContext,req.messages]));
    const location=i===0?"蓝色站台":"绿色站台";
    const patch={timeAndScene:{location},upsertPresent:[{name:ids[i],position:"售票口",subtext:i===0?"手里藏着邀请函":"正打算改签"}]};
    yield {type:"text_delta",text:"到了。[[nd:scene]]"+JSON.stringify(patch)+"[[/nd:scene]]"};
    yield {type:"completed",stopReason:"stop"};
  }});
  try{
    ids=[f.roleId,f.secondId];
    for(const roleId of ids){
      const {defaultWindowId}=f.app.services.roles.getRole(roleId);
      f.app.roleAccess.withStore(roleId,s=>s.business.updateWindowSettings({roleId,windowId:defaultWindowId,dialogueMode:"story",sceneLedgerEnabled:true}));
    }
    const rooms=f.app.services.rooms,id=rooms.create("站台",ids).roomId;
    const completed=async(index:number)=>{
      for(let i=0;i<200;i++){
        const t=rooms.view(id).turns[index];
        if(t?.status==="completed")return t;
        await delay(15);
      }
      assert.fail("场景棒未完成");
    };
    rooms.nominate(id,randomUUID(),f.roleId,null,null);
    const a=await completed(0);
    assert.equal(a.content,"到了。");
    assert.equal(a.afterLedger?.timeAndScene.location,"蓝色站台");
    rooms.nominate(id,randomUUID(),f.secondId,a.turnId,a.revision);
    rooms.presented(id,a.turnId,a.revision,a.segments.at(-1)!.segmentId);
    const b=await completed(1);
    assert.equal(b.afterLedger?.timeAndScene.location,"绿色站台");
    assert.match(requests[1]!,/蓝色站台/);
    assert.doesNotMatch(requests[1]!,/手里藏着邀请函/);
    assert.doesNotMatch(JSON.stringify(rooms.view(id)),/手里藏着邀请函|正打算改签/);
    rooms.revise(id,randomUUID(),b.turnId,b.revision,"retract");
    assert.deepEqual(rooms.view(id).ledger,a.afterLedger);
  }finally{await f.close();}
});
