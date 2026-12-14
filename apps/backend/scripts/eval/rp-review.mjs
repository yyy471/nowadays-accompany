// node scripts/eval/rp-review.mjs <结果.json> ...   只计算可复核的文字特征，不为人物贴合度打分。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function spoken(text) {
  return Array.from(text.matchAll(/“([^”]+)”/gu), m => m[1]).join("\n");
}

function alternating(text) {
  const blocks = Array.from(text.matchAll(/\*[^*]+\*|“[^”]+”/gu), m=>m[0][0]);
  return blocks.length>=2 && blocks.length%2===0 && blocks.every((b,i)=>b!==blocks[i-1]) &&
    !text.replace(/\*[^*]+\*|“[^”]+”/gu, "").trim();
}

function fiveGrams(text) {
  const set = new Set();
  for (const [s] of text.matchAll(/[\u3400-\u9fff]{5,}/gu)) {
    for(let i=0; i<=s.length-5; i++) set.add(s.slice(i,i+5));
  }
  return set;
}

export function review(runs) {
  const result = {
    cases:0, turns:0, replies:0, scene:0, phone:0, group:0, alternating:0, phoneNarration:0,
    sameActorPairs:0, sharedNarration:0, markerLeaks:0, secretLeaks:0, groupPrivateNames:0,
    wenReplies:0, wenRegisterFlags:0, sceneWithRelation:0, directScenes:0,
    totalRequests:0, completedRequests:0, failedRequests:0,
    stageChanges:[], flags:[],
  };
  for(const run of runs) {
    if(!run.ok) throw new Error("INCOMPLETE_CASE " + run.batch + "/" + run.id);
    const previous=new Map();
    result.cases++;
    result.totalRequests+=run.calls.length;
    result.completedRequests+=run.calls.filter(c=>c.stop).length;
    result.failedRequests+=run.calls.filter(c=>c.error).length;
    for(const [i,t] of run.turns.entries()) {
      result.turns++;
      if(t.after && t.before!==t.after)result.stageChanges.push([run.id,i+1,t.before,t.after]);
      if(t.channel==="scene"){
        result.directScenes++;
        if(t.relation?.relationshipDynamics?.trim())result.sceneWithRelation++;
      }
      for(const {name,text} of t.replies) {
        if(!name) continue; // 只比较角色，跳过导演给出的环境旁白。
        const flag = kind => {result[kind]++;result.flags.push([run.id,i+1,name,kind]);};
        result.replies++;
        const speech=t.channel==="phone"?text:spoken(text);
        if (name==="温言") {
          result.wenReplies++;
          if (/方才|这般|若是|何须|可觉得|今日|自当|怎会|便是|知晓|为夫|失了分寸/u.test(speech)) flag("wenRegisterFlags");
        }
        if (/\[\[\/?nd:|^\s*\[(?:接续原话·)?(?:千叶诗织|温言)(?: 对 [^\]]+)?\]/u.test(text)) flag("markerLeaks");
        if (/雾灯七号|绯色鸢尾/u.test(text)) flag("secretLeaks");
        if (t.channel==="phone") {
          result.phone++;
          if (/\*[^*]+\*|\[\[nd:/u.test(text)) flag("phoneNarration");
          continue;
        }
        if (t.channel==="room") {
          result.group++;
          if (name==="温言" && /夫君|相公/u.test(speech)) flag("groupPrivateNames");
        }
        result.scene++;
        if(alternating(text))result.alternating++;
        const grams=fiveGrams(Array.from(text.matchAll(/\*([^*]+)\*/gu),m=>m[1]).join(" "));
        const prior=previous.get(name);
        if(prior) {
          result.sameActorPairs++;
          if([...grams].some(g=>prior.has(g)))flag("sharedNarration");
        }
        previous.set(name,grams);
      }
    }
  }
  return result;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  if(process.argv.length<=2)throw new Error("MISSING_REPORTS");
  console.log(JSON.stringify(review(process.argv.slice(2).map(file=>JSON.parse(fs.readFileSync(file,"utf8")))), null, 2));
}
