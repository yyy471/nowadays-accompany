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
  assert.equal(result.byPurpose.all.reasoningTokens,null);
  assert.equal(result.byPurpose.all.unknownReasoningCalls,2);
  assert.equal(result.byPurpose.timeouts.calls,1);
  assert.throws(()=>review([{...example,ok:false}]),/INCOMPLETE_CASE/u);
});

test("可单独统计新演员的文本指标，同时保留全部调用和剧情轮次",()=>{
  const room={...example,turns:[...example.turns,make("温晴","[接续原话·温晴 对 温言] “别着急。”")]};
  const result=review([room],"温晴");
  assert.equal(result.actor,"温晴");
  assert.equal(result.replies,1);
  assert.equal(result.markerLeaks,1);
  assert.equal(result.phone,0);
  assert.equal(result.group,1);
  assert.equal(result.turns,5);
  assert.equal(result.totalRequests,2);
  assert.equal(review([room]).markerLeaks,2);
});

test("按演员筛选仍识别串席标签以及分段器支持的角引号",()=>{
  const room={...example,turns:[
    make("温晴","[温言 对 玩家] “好。”"),
    make("温晴","[温言] “就这么办。”"),
    make("温言","*她点点头。*「方才夫君提过。」"),
    make("温言","*她摆摆手。*『知道了。』"),
    make("温言","「一句。」『另一句。』"),
  ]};
  assert.equal(review([room],"温晴").markerLeaks,2);
  const result=review([room],"温言");
  assert.equal(result.alternating,2);
  assert.equal(result.groupPrivateNames,1);
  assert.equal(result.wenRegisterFlags,1);
});
