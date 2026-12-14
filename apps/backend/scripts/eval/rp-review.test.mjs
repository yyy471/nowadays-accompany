import test from "node:test";
import assert from "node:assert/strict";
import { review } from "./rp-review.mjs";

const make = (name,text,channel="room")=>({channel,replies:[{name,text}]});
const example={ok:true,id:"demo",calls:[{stop:"stop"},{error:"timeout"}],turns:[
  make("温言","*她慢慢站起来。*“好的。”"),
  make("千叶诗织","*她慢慢站起来。*“知道了。”"),
  make("温言","[温言 对 玩家] *她慢慢站起来了。*“方才夫君提过。”"),
  make("温言","知道了，夫君。","phone"),
]};

test("评读分开统计同一角色的重复、渠道、称呼和失败调用，不把角色间相同片段计为自我重复",()=>{
  const result=review([example]);
  assert.equal(result.replies,4);
  assert.equal(result.sameActorPairs,1);
  assert.equal(result.sharedNarration,1);
  assert.equal(result.markerLeaks,1);
  assert.equal(result.groupPrivateNames,1);
  assert.equal(result.wenRegisterFlags,1);
  assert.equal(result.alternating,2);
  assert.equal(result.completedRequests,1);
  assert.equal(result.failedRequests,1);
  assert.throws(()=>review([{...example,ok:false}]),/INCOMPLETE_CASE/u);
});
