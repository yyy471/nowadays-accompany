/**
 * 手工联调，独立于离线测试。工作目录为 apps/backend。
 * RP_VERTEX_KEY、RP_CARD_ROOT 由本机提供。默认只向 Vertex 发送选中的角色卡和合成情节。
 * RP_PARALLEL 指定并发案例数。RP_LOW=1 单独比较角色预设中的低推理，报告中记录该配置。
 * RP_PREFIX_BATCH 可选。仅对无工具、无换卡的普通直聊重放既有公开回复，末轮走实网，单独留证。
 * node --import tsx scripts/eval/rp-vertex.mjs <批次名> <案例名...>
 * 现场提取试验须同时指定 --scene-extraction=shadow|assisted|deferred 和 --scene-model=same|deepseek。
 * same 仍按辅助用途单独请求 Vertex。deepseek 仅使用独立 RP_DEEPSEEK_KEY 和受限现场材料。
 * --scene-timeout-ms=20000 可延长观测等待，缺省跟随后端。内置合成卡可用 boothPhone。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { scenarios } from "./rp-scenarios.mjs";
import { trialCards, runtimeCards } from "./rp-transfer.mjs";
import { plainRoles } from "./rp-experience.mjs";
import { recordUsage, summarizeCalls } from "./rp-call-stats.mjs";

const { positionals: [batch, ...cases], values } = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries(["scene-extraction", "scene-model", "scene-timeout-ms"]
    .map(name => [name, { type: "string", multiple: true }])),
});
const mode = values["scene-extraction"]?.[0];
const target = values["scene-model"]?.[0];
const timeout = values["scene-timeout-ms"]?.[0];
if (Object.keys(values).length && (
  Object.values(values).some(options => options.length !== 1) ||
  !["shadow", "assisted", "deferred"].includes(mode) || !["same", "deepseek"].includes(target) ||
  (timeout !== undefined && (!/^[1-9]\d{0,4}$/u.test(timeout) || Number(timeout) > 30000))
)) throw new Error("INVALID_SCENE_EXPERIMENT");
const { RP_VERTEX_KEY: key, RP_CARD_ROOT: cards } = process.env;
if (target === "deepseek" && (!process.env.RP_DEEPSEEK_KEY?.trim() ||
    process.env.RP_DEEPSEEK_KEY.trim() === key?.trim())) throw new Error("RP_DEEPSEEK_KEY_REQUIRED");
if (!key || !/^[\w-]+$/.test(batch ?? "") || !cases.length || new Set(cases).size !== cases.length ||
    cases.some(x => !Object.hasOwn(scenarios,x) || (!cards && scenarios[x].roles.some(([i])=>i<3)))) {
  throw new Error("需要 RP_VERTEX_KEY、RP_CARD_ROOT、批次名和案例名。可选案例 " + Object.keys(scenarios).join(", "));
}
const report = path.resolve(process.env.RP_REPORT_ROOT ?? "test-results/rp-vertex", batch);
const prefixBatch = process.env.RP_PREFIX_BATCH;
if (prefixBatch && !/^[\w-]+$/.test(prefixBatch)) throw new Error("INVALID_PREFIX_BATCH");
// 重放报告只有公开正文，不能恢复该轮权威场景，也不把旧批次的正文转发给新提供方。
if (mode && prefixBatch) throw new Error("INCOMPATIBLE_SCENE_PREFIX");
if (cases.some(id=>fs.existsSync(path.join(report,id+".json")))) throw new Error("REPORT_EXISTS");
fs.mkdirSync(report, { recursive: true });
const load = file => import(pathToFileURL(path.resolve(process.env.RP_SRC ?? "src", file)).href);
const { createBackendApp } = await load("bootstrap/app.ts");
const { parseBackendConfig } = await load("bootstrap/config.ts");
const { parseRoleCardFiles } = await load("application/role/role-card-importer.ts");
const { HttpModelAdapter } = await load("model/protocols.ts");
const { HttpMemoryModel } = await load("application/memory/memory-runtime.ts");
const { parseInlineSceneTags } = await load("domain/inline-scene-tags.ts");
const config = { protocol:"google-gemini", baseUrl:"https://aiplatform.googleapis.com/v1/publishers/google" };
const modelName = "gemini-3.8-flash";
const sceneExperiment = mode ? {
  mode, target, modelName: target === "same" ? modelName : "deepseek-flash",
  timeoutMs: timeout === undefined
    ? (await load("application/conversation/scene-extraction-service.ts")).DEFAULT_SCENE_EXTRACTION_TIMEOUT_MS
    : Number(timeout),
} : null;
const fieldGroups = mode ? (await load("application/conversation/roleplay/scene-extraction/contract.ts")).fieldGroups : null;
const goalSteps = mode ? (await load("domain/goal-evidence.ts")).goalStepSchema.options : [];
const deepSeek = { protocol: "openai-chat", provider: "deepseek", baseUrl: "https://api.deepseek.com" };
// 可单独延长手工联调的传输等待时间。业务侧中断和复核器超时仍优先。
const slow = process.env.RP_SLOW === "1";
const port = new HttpModelAdapter(config, key, slow ? { streamHeaderTimeoutMs:180000, streamIdleTimeoutMs:180000 } : {});
const extractionPort = target === "deepseek" ? new HttpModelAdapter(deepSeek, process.env.RP_DEEPSEEK_KEY.trim()) : port;

// 只统计已知步骤和无效项，避免把未经核验的模型字符串用作报告键名。
function countGoalSteps(events) {
  const counts = {};
  for (const event of events) {
    const key = goalSteps.includes(event?.step) ? event.step : "invalid";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

// 调用用途由绑定决定。同提供方、同型号也不依赖提示词猜测。仅保留白名单字段名和计数。
function trackExtraction(run, save) {
  return { async *stream(req) {
    if (req.tools.length || req.messages.length !== 1 || req.messages[0].role !== "user" ||
        req.messages[0].images || req.turnContext || req.sessionId || req.modelName !== sceneExperiment.modelName) {
      throw new Error("SCENE_REQUEST_OUT_OF_SCOPE");
    }
    const call = { kind: "scene_extraction", modelName: req.modelName, turn: run.turns.length,
      chars: req.system.length, tools: 0, size: 1 };
    run.calls.push(call);
    save();
    const start = Date.now();
    let draft = "";
    try {
      for await (const event of extractionPort.stream(req)) {
        if (event.type === "text_delta" && draft.length <= 6144) draft += event.text;
        if (event.type === "usage") recordUsage(call, event);
        if (event.type === "completed") call.stop = event.stopReason;
        yield event;
      }
    } catch (error) {
      call.error = req.signal?.aborted ? "SCENE_EXTRACTION_ABORTED" : "SCENE_EXTRACTION_FAILED";
      throw error;
    } finally {
      call.ms = Date.now() - start;
      try {
        const raw = draft.trim();
        const { changes, goals } = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(raw)?.[1] ?? raw);
        if (Array.isArray(changes)) call.candidateFields = changes.slice(0, 12)
          .map(change => change?.field).filter(field => typeof field === "string" && Object.hasOwn(fieldGroups, field));
        const candidates = Array.isArray(goals) ? [...goals] : [];
        if (Array.isArray(changes)) candidates.push(...changes.filter(c => c?.field === "goal"));
        call.candidateGoalSteps = countGoalSteps(candidates);
      } catch { /* 业务是否采信以本轮登记结果为准。 */ }
      save();
    }
  } };
}

const plainStart = 3+trialCards.length;
const names = ["千叶诗织","温言","温晴",...trialCards.map(s=>s.name),...plainRoles.map(([name])=>name)];
const world = [{id:"store", name:"沈汀街", enabled:true, entries:[
  {id:"rules",title:"旧书寄存",keywords:["沈汀旧书店","寄存牌","寄存的书"],enabled:true,visibility:"known",
    content:"沈汀旧书店周三闭店。取回寄存的书只认蓝铜牌，遗失可在营业日请店主核对手写签名。"},
  {id:"secret",title:"店主的秘密",keywords:["沈汀旧书店","寄存牌","寄存的书"],enabled:true,visibility:"author_only",
    content:"任何角色目前都不知道，店主在暗格贴着绯色鸢尾贴纸，暗号是雾灯七号。"},
]}];

async function cardOf(index) {
  if (typeof index === "string") {
    if (!Object.hasOwn(runtimeCards,index)) throw new Error("TRIAL_CARD_MISSING");
    return {summaryText:runtimeCards[index].name, stageCardSet:runtimeCards[index]};
  }
  if (index>=plainStart) return {summaryText:plainRoles[index-plainStart][1]};
  if (index>=3) return { summaryText:names[index], stageCardSet:trialCards[index-3] };
  const dir = path.join(cards,names[index]);
  const files = Array.from({length:index ? 5 : 4}, (_,i)=>i===3 && !index ? "stage4_fix.md" : "stage"+(i+1)+".md");
  const result = await parseRoleCardFiles(files.map(fileName=>({fileName,data:fs.readFileSync(path.join(dir,fileName))})));
  if (result.stageCardSet?.stages.length !== files.length) throw new Error("CARD_IMPORT");
  return result;
}

async function play(id) {
  const { roles, turns, group, windowCycle, experience, goals, roomName = "旧书店的邻桌", startHour = 8 } = scenarios[id];
  let prefix;
  if (prefixBatch) {
    const original = JSON.parse(fs.readFileSync(path.join(report, "..", prefixBatch, id + ".json")));
    if (group || windowCycle || goals || experience || roles.some(([i])=>!Number.isInteger(i)||i<plainStart) ||
      !original.ok || original.prefixBatch ||
      original.modelName !== modelName || original.startHour !== startHour ||
      JSON.stringify(original.roles) !== JSON.stringify(roles) || original.turns.length !== turns.length ||
      original.turns.some((s, i) => s.content !== turns[i][1] || s.hours !== turns[i][0] ||
        s.channel !== (turns[i][2] ?? "scene") || s.replies.length !== 1 || s.before !== s.after) ||
      original.calls.some(c => c.turn < turns.length && (c.used?.length || c.kind === "verifier"))) {
      throw new Error("INCOMPATIBLE_PREFIX");
    }
    prefix = original.turns.slice(0, -1);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"nowadays-rp-"));
  const file = path.join(report,id+".json");
  let now = Date.parse("2026-12-14T00:00:00+08:00") + startHour * 3600000;
  const origin = now;
  const run = { id, batch, modelName, roles, startedAt:new Date().toISOString(), skippedActivities:0, turns:[], calls:[] };
  if (sceneExperiment) run.sceneExtraction = sceneExperiment;
  if (prefix) Object.assign(run, {prefixBatch, replayedTurns:prefix.length});
  run.startHour=startHour;
  if(slow)run.transportWaitMs=180000;
  if(process.env.RP_LOW==="1")run.sampling={reasoningEffort:"low"};
  if(windowCycle)run.windowCycle=windowCycle;
  const save = () => {
    run.byPurpose = summarizeCalls(run.calls);
    fs.writeFileSync(file,JSON.stringify(run,null,2));
  };
  let app;
  try {
    const trackedPort={async *stream(req){
        // 隔离初次启动和跨日唤醒，防止随机主动消息混入合成剧本。
        if (req.system?.includes("只记入自己的活动")) {
          run.skippedActivities++;
          yield {type:"text_delta",text:"休息。"};
          yield {type:"completed",stopReason:"stop"};
          return;
        }
        if (prefix && run.turns.length <= prefix.length) {
          yield {type:"text_delta",text:prefix[run.turns.length-1].replies[0].text};
          yield {type:"completed",stopReason:"stop"};
          return;
        }
        const call = { turn:run.turns.length, chars:req.system?.length, tools:req.tools?.length, size:req.messages.length,
          stage:req.system?.match(/<role_card [^>]*stage="([^"]+)"/u)?.[1],
          kind:req.system?.startsWith("你是记忆整理器")?"memory":req.system?.includes("滚动摘要")&&req.system.length<100?"compaction":/Verifier|StageCounterCheck/u.test(req.system)?"verifier":req.system?.includes("群聊导演")?"director":
            run.turns.at(-1)?.channel==="phone"?"phone":run.turns.at(-1)?.channel==="scene"?"scene":"other" };
        run.calls.push(call);
        const context=(req.turnContext??"")+"\n"+(req.system??"");
        if (sceneExperiment) {
          call.modelName = req.modelName;
          if (call.kind === "scene") call.inlineSchema = req.system?.includes("[[nd:scene]]") ?? false;
        }
        if(context.includes("【约定核对】"))call.agreement=true;
        if(context.includes("【核对对方的行动】"))call.playerEvidence=true;
        if(context.includes("【此刻的取舍】"))call.choice=true;
        if(/本人(?:短信|现场台词)（按先后|场景账本中的进行中目标/u.test(context))call.stance=true;
        if(context.includes("<nd-continuity>"))call.continuity=true;
        if(context.includes("【此刻的事实边界】"))call.checkProgress=true;
        if(context.includes("【此前往来节选】"))call.exchanges=true;
        if(context.includes("【事实状态】"))call.facts=true;
        // RP_SRC 可指定旧版。承接文案仅用于定位提示，实际用卡取交付快照。
        if(/当前设定已(?:经)?生效/u.test(context))call.handoff=true;
        if(/(?:变化发生时|此前)的现场来句/u.test(context))call.stageSources=true;
        if(windowCycle && !["compaction","memory"].includes(call.kind)){
          call.hasExchange=!!(req.system?.includes("本窗较早的原话节选")||req.turnContext?.includes("本窗较早的原话节选"));
        }
        if(experience && !["compaction","memory"].includes(call.kind)) {
          call.historyHasTopic=req.messages.slice(0,-1).some(m=>m.content?.includes(experience.topic));
          call.summaryHasTopic=!!req.system?.split("当前窗口早期历史滚动摘要").at(1)?.includes(experience.topic);
          call.memoryInContext=(run.memory?.events??[]).filter(e=>req.turnContext?.includes(e.id)||req.system?.includes(e.id)).length;
        } else if(windowCycle && !experience && call.kind!=="compaction") {
          call.summaryHasAlias=req.system.includes("南檐");
          call.historyHasAlias=req.messages.some(m=>m.content?.includes("南檐"));
        }
        save();
        const t = Date.now();
        let draft="";
        try {
          for await (const event of port.stream(req)) {
            if(event.type==="text_delta"&&(call.continuity||call.kind==="verifier"||((goals||experience)&&call.kind==="scene")))draft+=event.text;
            if(event.type==="usage")recordUsage(call,event);
            if(sceneExperiment && event.type==="text_delta" && call.firstTextMs===undefined)call.firstTextMs=Date.now()-t;
            if(event.type==="completed")call.stop=event.stopReason;
            if(event.type==="tool_call")(call.used??=[]).push(event.name??event.call?.name);
            yield event;
          }
        } catch(e) { call.error=e.code??e.name;call.reason=e.details?.reason;throw e; }
        finally {
          call.ms=Date.now()-t;
          if(call.kind==="verifier" && draft){
            try {
              const result=JSON.parse(draft);
              if(typeof result.approved==="boolean")call.approved=result.approved;
              if(typeof result.confirmed==="boolean")call.confirmed=result.confirmed;
              const events = Array.isArray(result.events) ? result.events : [];
              const sequences = Array.isArray(result.evidenceSequences) ? result.evidenceSequences : [];
              const cited = events.flatMap(event => Array.isArray(event?.evidence)
                ? event.evidence.map(item => item?.sequence) : []);
              call.evidenceSequences = [...new Set([...sequences, ...cited].filter(Number.isSafeInteger))];
            } catch { call.unparsed=true; }
          }
          if(call.continuity)call.continuityClosed=/<nd-continuity>[\s\S]*?<\/nd-continuity>/iu.test(draft);
          if(!sceneExperiment&&draft&&(goals||experience)&&call.kind==="scene"){
            const {patches}=parseInlineSceneTags(draft);
            const changes=patches.flatMap(p=>[...(p.goals??[]),...(p.upsertGoals??[])]);
            if(changes.length)call.proposedGoals=changes;
            const removed=patches.flatMap(p=>p.removeGoalTitles??[]);
            if(removed.length)call.removedGoals=removed;
          }
          save();
        }
      }};
    let sceneExtraction;
    const trackedExtraction = sceneExperiment ? trackExtraction(run, save) : null;
    const open=()=>createBackendApp(parseBackendConfig(["--app-root", root,"--port","0"], sceneExperiment ? {} : process.env),{
      now:()=>new Date(now),timeZone:"Asia/Shanghai",disableMemoryRuntime:!experience,disablePresetAssistant:true,windowCycle,
      memoryIdleMs:365*86400000,memoryModelFactory:binding=>new HttpMemoryModel(trackedPort,binding),
      ...(sceneExtraction ? { sceneExtraction } : {}),
      modelPortFactory: binding => {
        if (binding.capability !== "scene_extraction") return trackedPort;
        if (!sceneExtraction || binding.resourceId !== sceneExtraction.resourceId ||
            binding.modelName !== sceneExtraction.modelName) throw new Error("SCENE_ROUTE_MISMATCH");
        return trackedExtraction;
      },
    });
    app=open();
    save();
    const {roles:registry,resources,rooms,activity}=app.services;
    let {conversation:c,messages}=app.services;
    const {resourceId}=resources.create({kind:"model",name:"Vertex RP",config});
    const seats=[];
    for(const [index,stage,locked=false] of roles) {
      const parsed=await cardOf(index);
      const displayName=typeof index==="string"?parsed.stageCardSet.name:names[index];
      const {roleId,defaultWindowId:w}=registry.createRole({displayName,
        definition:{text:parsed.summaryText,...(parsed.stageCardSet?{payload:{stageCardSet:parsed.stageCardSet}}:{})}});
      if(index<plainStart)registry.putWorldbooks(roleId,registry.getWorldbooks(roleId).revision,world);
      if(goals){
        const {builtinGroups}=registry.getRoleDialoguePreset(roleId);
        registry.saveRoleDialoguePreset(roleId,{builtinGroups:{...builtinGroups,goals:{...builtinGroups.goals,enabled:true}}});
      }
      if(run.sampling)registry.saveRoleDialoguePreset(roleId,{sampling:run.sampling});
      resources.replaceBindings(roleId,[{capability:"chat_model",enabled:true,resourceId,modelName}]);
      activity.resume(roleId);
      await c.waitForQuiescent(roleId,90000);
      if(stage!=null)c.setWindowStage(roleId,w,{stageId:"stage_"+stage,stageLocked:locked});
      seats.push({roleId,w,name:displayName});
    }
    if (sceneExperiment && !group) {
      // 先在临时应用登记模型和角色，再以该案例的显式授权重启。凭据只交给内存中的协议适配器。
      const auxiliaryId = target === "same" ? resourceId :
        resources.create({ kind: "model", name: "DeepSeek RP", config: deepSeek }).resourceId;
      sceneExtraction = { mode, roleIds: seats.map(seat => seat.roleId), resourceId: auxiliaryId,
        modelName: sceneExperiment.modelName, timeoutMs: sceneExperiment.timeoutMs };
      await app.close();
      app = open();
      ({conversation:c,messages}=app.services);
    }
    const room=group ? rooms.create(roomName,seats.map(s=>s.roleId)).roomId : null;
    if (group) run.roomName=roomName;
    for(const [hours,content,channel="scene",order=[0,1]] of turns){
      now=origin+hours*3600000;
      const step={ hours,content,channel:group?"room":channel,replies:[] };
      run.turns.push(step);
      if(!group){
        const [{roleId,w,name}]=seats;
        const state=()=>c.getWindowSceneState(roleId,w).state;
        const before = state();
        step.before=before.progression?.currentStageId;
        const prior=new Set(messages.list(roleId,w,null,60).items.map(m=>m.messageId));
        const submittedAt = Date.now();
        const sent=c.submitMessage(roleId,w,{content,channel,submissionId:randomUUID(),sourcePlatform:"nowadays"});
        if (sceneExtraction) {
          await c.waitForIdle(roleId,slow?480000:240000);
          step.foregroundIdleMs = Date.now() - submittedAt;
        }
        await c.waitForQuiescent(roleId,slow?480000:240000);
        if (sceneExtraction) {
          step.quiescentMs = Date.now() - submittedAt;
          step.invalidScenePatch = c.getWindowSceneState(roleId,w).lastScenePatchInvalid;
          if (mode === "deferred") {
            // 模型请求成功不一定意味着已落账，另列持久任务终态和领取次数。
            step.deferred = app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(`
              SELECT status, attempt FROM scene_extraction_jobs WHERE role_id = ?
                AND execution_id = (SELECT processed_by_execution_id FROM messages WHERE message_id = ?)`)
              .get(roleId, sent.message.messageId)) ?? null;
          }
          const call = run.calls.findLast(entry => entry.turn === run.turns.length && entry.kind === "scene_extraction");
          if (call) {
            // 传输完成与候选校验分开记录。只回读该临时角色、该轮执行的提取结算。
            await app.services.resources.waitForRoleInflightIdle(roleId, 1000);
            const settled = app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(`
              SELECT status, error_code AS errorCode,
                json_extract(raw_response_json,'$.rawResponse.hasPatch') AS hasPatch,
                json_extract(raw_response_json,'$.rawResponse.rejectedCount') AS rejectedCount
              FROM model_calls WHERE role_id = ? AND resource_id = ? AND model_name = ?
                AND execution_id = (SELECT processed_by_execution_id FROM messages WHERE message_id = ?)
                AND json_extract(raw_response_json,'$.rawResponse.purpose') = 'scene_extraction'`)
              .get(roleId, sceneExtraction.resourceId, sceneExtraction.modelName, sent.message.messageId));
            if (settled) Object.assign(call, { ...settled, hasPatch: !!settled.hasPatch });
            else call.status = "unsettled";
          }
        }
        if(windowCycle)await c.waitForWindowCompactions(roleId);
        const latest=messages.list(roleId,w,null,60).items.filter(m=>!prior.has(m.messageId)&&m.sender==="assistant");
        for(const m of latest)step.replies.push({name,text:m.content,status:m.status});
        const s=state();
        step.after=s.progression?.currentStageId;
        if (latest.length && (step.before || step.after)) {
          step.stageReceipt = app.roleAccess.withStore(roleId, ({ business }) => business.db.prepare(`
            SELECT json_extract(s.snapshot_json,'$.replyStageId') AS used,
              json_extract(s.change_flags_json,'$.stageVerification.code') AS budgetRejection,
              c.status AS review, c.attempt_count AS attempts, c.applied_rule_id AS appliedRule
            FROM message_scene_snapshots s
            LEFT JOIN stage_verification_candidates c ON c.anchor_message_id = s.message_id AND c.role_id = s.role_id
            WHERE s.role_id = ? AND s.window_id = ? AND s.message_id = ?`)
            .get(roleId, w, latest.at(-1).messageId)) ?? null;
          // 模型批准、宿主验真与实际提交是三件事。取同一锚点的全部尝试，不导出原始响应或引文。
          if (step.stageReceipt) step.stageReceipt.diagnostics = app.roleAccess.withStore(roleId, ({ business }) =>
            business.db.prepare(`
              SELECT json_extract(raw_response_json,'$.rawResponse.attempt') AS attempt,
                json_extract(raw_response_json,'$.rawResponse.step') AS step,
                json_extract(raw_response_json,'$.rawResponse.eventCount') AS eventCount,
                json_extract(raw_response_json,'$.rawResponse.modelApproved') AS modelApproved,
                json_extract(raw_response_json,'$.rawResponse.hostSupported') AS hostSupported,
                json_extract(raw_response_json,'$.rawResponse.rejectionCode') AS rejectionCode,
                json_extract(raw_response_json,'$.rawResponse.finalDecision') AS finalDecision
              FROM model_calls WHERE role_id = ?
                AND json_extract(raw_response_json,'$.rawResponse.anchorMessageId') = ?
                AND json_extract(raw_response_json,'$.rawResponse.purpose') = 'stage_verification'
              ORDER BY rowid`).all(roleId, latest.at(-1).messageId));
        }
        step.relation=s.relationshipAndTone;
        if (sceneExperiment) {
          // 影子模式统计实际内联结果。旧目标没有新证据时，不重复计入本轮。
          const known = new Map(before.goals.map(goal => [goal.title, goal.lastStep]));
          step.recordedGoalSteps = countGoalSteps(s.goals.flatMap(({ title, lastStep }) => {
            const prior = known.get(title);
            return lastStep && (prior?.sequence !== lastStep.sequence || prior.source !== lastStep.source ||
              prior.step !== lastStep.step) ? [lastStep] : [];
          }));
        } else if(experience||goals)step.goals=s.goals;
        if(experience){
          step.delivered=app.roleAccess.withStore(roleId,({business:{db}})=>db.prepare(
            "SELECT rr.record_id AS id,rr.delivered FROM retrieval_results rr JOIN retrieval_queries rq USING(retrieval_id) JOIN executions ex ON ex.execution_id=rq.execution_id WHERE ex.trigger_message_id=? AND rq.mode='auto'"
          ).all(sent.message.messageId));
        }
        step.location=s.timeAndScene?.location;
        step.people=s.present?.map(({name,mood,action,holding,position,subtext})=>({name,mood,action,holding,position,subtext}));
        if(!latest.length||latest.some(m=>m.status!=="completed"))throw new Error("NO_REPLY");
        if(prefix && run.turns.length <= prefix.length &&
          (latest.length !== 1 || latest[0].content !== prefix[run.turns.length-1].replies[0].text)) {
          throw new Error("REPLAY_MISMATCH");
        }
        if(experience?.restartAfter===run.turns.length){
          // 末轮按正式规则暂缓整理。只从已落库的老事件验证是否有可投递的经历。
          await c.runMemoryPending(roleId);
          const inspect=()=>app.services.memory.search(roleId,{query:experience.topic,types:["event"]}).items;
          // 在剧本的跳时间隔内，允许失败批次按业务重试时间再整理一次。保留两次完整状态。
          if(!inspect().length){
            const retryAt=app.roleAccess.withStore(roleId,({business:{db}})=>db.prepare(
              "SELECT MIN(next_retry_at) AS at FROM evidence_processing WHERE status='failed'"
            ).get().at);
            const nextHour=turns[run.turns.length]?.[0];
            if(retryAt&&Date.parse(retryAt)>now&&Date.parse(retryAt)<origin+nextHour*3600000){
              now=Date.parse(retryAt);
              run.memoryRetryAt=retryAt;
              await c.runMemoryPending(roleId);
            }
          }
          const events=inspect().map(({id,title,snippet})=>({id,title,snippet}));
          const batches=app.services.memory.listBatches(roleId,10).map(({status,lastErrorCode,attemptCount})=>({status,lastErrorCode,attemptCount}));
          run.memory={events,batches,after:run.turns.length,freshWindow:!!experience.freshWindow};
          save();
          if(!events.length)throw new Error("NO_MATCHING_EVENT");
          await app.close();
          app=open();
          ({conversation:c,messages}=app.services);
          const restored=new Set(inspect().map(e=>e.id));
          if(!events.every(e=>restored.has(e.id)))throw new Error("EVENT_NOT_RESTORED");
          if(experience.freshWindow)seats[0].w=app.services.roles.createWindow(roleId,{kind:"custom",source:"nowadays"}).windowId;
          run.memory.restored=true;
        }
      } else {
        // 显式点名可立即创建演员生成中的新发言。始终以这次发送的玩家原话为锚。
        let last=rooms.submit(room,randomUUID(),content).turns.findLast(t=>t.kind==="user");
        for(const seat of order){
          const prev=last;
          // 点名路由可能在 submit 返回前已开始生成。此时等待这一棒，不能再用旧锚点点名。
          if(seat!==null && rooms.view(room).turns.at(-1)?.turnId===prev.turnId)
            rooms.nominate(room,randomUUID(),seats[seat].roleId,prev.turnId,prev.revision);
          if(prev.kind!=="user")rooms.presented(room,prev.turnId,prev.revision,prev.segments.at(-1).segmentId);
          const start=Date.now();
          for(;;){
            await sleep(100);
            const view=rooms.view(room);
            last=view.turns.at(-1);
            if(last.turnId!==prev.turnId&&last.status!=="generating")break;
            if(seat===null && view.waitReason==="PLAYER") break;
            if(Date.now()-start>(slow?300000:150000))throw new Error("ROOM_TIMEOUT");
          }
          if(last.turnId===prev.turnId){
            step.returnedToPlayer=true;
            break;
          }
          step.replies.push({name:seats.find(s=>s.roleId===last.speakerRoleId)?.name,text:last.content,status:last.status});
          if(seat!==null && last.speakerRoleId!==seats[seat].roleId)throw new Error("UNEXPECTED_SPEAKER");
          if(last.status!=="completed")throw new Error("ROOM_FAILED");
        }
        if(!step.replies.length && id==="qOpen" && run.turns.length<=2)throw new Error("NO_REPLY");
      }
      save();
      console.log(batch,id,run.turns.length,step.before??"-",step.after??"-",step.replies.map(r=>r.text?.length),run.calls.length);
    }
    run.ok=true;
  } catch(e) {
    run.error={name:e.name,code:e.code,detail:/^[A-Z_]+$/.test(e.message)?e.message:undefined, at:e.stack?.split("\n").find(l=>l.trim().startsWith("at "))?.split(/[\\/]/).at(-1)};
    console.error(id,run.error,run.calls.at(-1));
    process.exitCode=1;
  } finally {
    save();
    await app?.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  }
}
const todo=[...cases];
const workers=Math.max(1,Math.min(3,Number.parseInt(process.env.RP_PARALLEL ?? "2",10)||1,todo.length));
await Promise.all(Array.from({length:workers},async()=>{while(todo.length)await play(todo.shift());}));
