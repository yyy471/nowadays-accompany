import { strict as assert } from "node:assert";
import test from "node:test";
import { MobileRoomRun, roomPrice } from "../../src/application/conversation/mobile-room-run.js";

const upper = { identity:"offline", currency:"CNY" as const, micros:500, maxInputTokens:8192, maxOutputTokens:512 };
const scope = { hostId:"host", deviceId:"device", chatId:"chat", roomId:"room", audienceVersion:"audience",
  action:"continue" as const, scopeVersion:1, fromSequence:10 };

test("有限许可按最贵的适用模型计上界，不混币、不补足缺失报价、绝不派发第六次", () => {
  assert.equal(roomPrice([upper,undefined]),undefined);
  assert.equal(roomPrice([upper,{...upper,currency:"USD"}]),undefined);
  assert.equal(roomPrice([{...upper,micros:Number.MAX_SAFE_INTEGER}]),undefined);
  const priced=roomPrice([upper,{...upper,micros:250}])!;
  const run=new MobileRoomRun(scope,1,null,5,priced);
  assert.throws(()=>run.reserve(priced));
  run.state="authorized";
  for(let n=1;n<=5;n++) {
    run.reserve(priced);
    assert.equal(run.calls,n);
    assert.equal(run.reservedMicros,n*upper.micros);
  }
  assert.throws(()=>run.reserve(priced));
  assert.equal(run.state,"budgetExhausted");
  assert.equal(run.publicState().remainingCalls,0);
  assert.equal(run.calls,5);
});

test("改价或失联只收回剩余额度，重连不能复活旧许可", t => {
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1});
  const price=roomPrice([upper])!;
  const run=new MobileRoomRun(scope,1,null,3,price);
  run.state="authorized";
  run.reserve(price);
  let expired=0;
  run.watch(()=>expired++);
  t.mock.timers.tick(10000);
  run.touch();
  t.mock.timers.tick(12001);
  assert.equal(expired,1);
  assert.equal(run.state,"expired");
  run.touch();
  assert.throws(()=>run.reserve(price));
  assert.equal(run.calls,1);
  const changed=new MobileRoomRun(scope,1,null,3,price);
  changed.state="authorized";
  assert.throws(()=>changed.reserve(roomPrice([{...upper,identity:"other"}])));
  assert.equal(changed.calls,0);
  assert.equal(changed.matches({...scope,scopeVersion:2}),false);
  assert.equal(changed.matches({...scope,audienceVersion:"other"}),false);
});
