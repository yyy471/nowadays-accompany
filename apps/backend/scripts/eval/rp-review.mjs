// node scripts/eval/rp-review.mjs <结果.json> ...   只计算可复核的文字特征，不为人物贴合度打分。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { failedCall, summarizeCalls } from "./rp-call-stats.mjs";

function spoken(text) {
  return Array.from(text.matchAll(/“[^”]+”|「[^」]+」|『[^』]+』/gu), m => m[0].slice(1,-1)).join("\n");
}

function alternating(text) {
  const pattern = /\*[^*]+\*|“[^”]+”|「[^」]+」|『[^』]+』/gu;
  const blocks = Array.from(text.matchAll(pattern), m=>m[0].startsWith("*"));
  return blocks.length>=2 && blocks.length%2===0 && blocks.every((b,i)=>b!==blocks[i-1]) &&
    !text.replace(pattern, "").trim();
}

function fiveGrams(text) {
  const set = new Set();
  for (const [s] of text.matchAll(/[\u3400-\u9fff]{5,}/gu)) {
    for(let i=0; i<=s.length-5; i++) set.add(s.slice(i,i+5));
  }
  return set;
}

// 选定演员时只过滤正文指标。请求数、剧情轮次和阶段事件仍以整场为单位。
export function review(runs, actor) {
  const result = {
    ...(actor ? {actor} : {}),
    cases:0, turns:0, replies:0, scene:0, phone:0, group:0, alternating:0, phoneNarration:0,
    sameActorPairs:0, sharedNarration:0, markerLeaks:0, secretLeaks:0, groupPrivateNames:0,
    wenReplies:0, wenRegisterFlags:0, sceneWithRelation:0, directScenes:0,
    totalRequests:0, completedRequests:0, failedRequests:0,
    stageChanges:[], flags:[],
  };
  for(const run of runs) {
    if(!run.ok) throw new Error("INCOMPLETE_CASE " + run.batch + "/" + run.id);
    const previous=new Map();
    const cast=new Set(run.turns.flatMap(t=>t.replies.map(a=>a.name)).filter(Boolean));
    result.cases++;
    result.totalRequests+=run.calls.length;
    result.completedRequests+=run.calls.filter(c=>c.stop && !failedCall(c)).length;
    result.failedRequests+=run.calls.filter(failedCall).length;
    for(const [i,t] of run.turns.entries()) {
      result.turns++;
      if(t.after && t.before!==t.after)result.stageChanges.push([run.id,i+1,t.before,t.after]);
      if(t.channel==="scene"){
        result.directScenes++;
        if(t.relation?.relationshipDynamics?.trim())result.sceneWithRelation++;
      }
      for(const {name,text} of t.replies) {
        if(!name || (actor && name!==actor)) continue; // 跳过导演旁白和未选中的演员。
        const flag = kind => {result[kind]++;result.flags.push([run.id,i+1,name,kind]);};
        result.replies++;
        const speech=t.channel==="phone"?text:spoken(text);
        if (name==="温言") {
          result.wenReplies++;
          if (/方才|这般|若是|何须|可觉得|今日|自当|怎会|便是|知晓|为夫|失了分寸/u.test(speech)) flag("wenRegisterFlags");
        }
        const header = /^\s*\[(?:接续原话·)?([^\]]+)\]/u.exec(text)?.[1];
        if (/\[\[\/?nd:|^\s*\[接续原话·/u.test(text) || (header && (cast.has(header) || /^.+ 对 .+$/u.test(header)))) flag("markerLeaks");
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
  return { ...result, byPurpose: summarizeCalls(runs.flatMap(run => run.calls)) };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const files=process.argv.slice(2);
  const actor=files[0]?.startsWith("--actor=")?files.shift().slice("--actor=".length):undefined;
  if(!files.length)throw new Error("MISSING_REPORTS");
  const result=review(files.map(file=>JSON.parse(fs.readFileSync(file,"utf8"))),actor);
  if(actor!==undefined && (!actor || !result.replies))throw new Error("ACTOR_NOT_FOUND");
  console.log(JSON.stringify(result,null,2));
}
