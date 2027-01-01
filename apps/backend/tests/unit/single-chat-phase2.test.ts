import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { SceneFieldStore } from "../../src/storage/conversation/scene-field-store.js";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ContextDraft } from "../../src/application/conversation/roleplay/context/provider.js";
import { ContextAssembler } from "../../src/application/conversation/roleplay/context/context-assembler.js";
import { budgetBlock } from "../../src/application/conversation/roleplay/context/prompt-budget.js";
import { voiceSamples } from "../../src/application/role/role-persona.js";
import { foregroundReviewMs, reviewOutcome } from "../../src/application/conversation/stage-progression-verifier.js";
import { createEmptyWindowSceneState } from "../../src/domain/scene-ledger.js";
import { projectEmotionalInertia, sceneFields, settlesConflict } from "../../src/domain/scene-field-overlay.js";
import { playerQuestions, classifyUserChoiceResolution } from "../../src/domain/story-progress.js";
import { verifyCausalUnits, type SummarySource } from "../../src/domain/summary-evidence.js";
import { selectDialogueSpans } from "../../src/domain/dialogue-excerpt.js";
import { BUSINESS_V83_SQL } from "../../src/storage/core/schema-business-migrations-v2.js";
import { openBusinessDatabase } from "../../src/storage/core/schema.js";
import type { StageExampleItem } from "../../src/domain/stage-card.js";

const v80 = readFileSync(new URL("../fixtures/business-v80.sql", import.meta.url), "utf8");

test("冻结 V80 升级 V84 并重开，保留角色、文风和潜台词计龄锚点", t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), "nowadays-business81-"));
  t.after(() => folder.remove());
  const file = join(folder.path, "role.sqlite");
  const db = new Database(file);
  try {
    db.exec(v80);
    assert.equal(db.pragma("user_version", {simple:true}),80);
    db.exec(`INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
        VALUES('r','原名','保留','{}',1,'{}',4,'old','old');
      INSERT INTO role_dialogue_presets(role_id,version,config_json,updated_at)
        VALUES('r',7,'{"writing":{"name":"旧文风"}}','old');
      INSERT INTO windows(window_id,role_id,kind,source,created_at,updated_at) VALUES('w','r','main','nowadays','old','old');
      INSERT INTO scene_field_versions VALUES('w','mood:role','r',7,3,11,NULL,'uncertain','old');`);
  } finally { db.close(); }
  for (let n = 0; n < 2; n++) {
    const migrated = openBusinessDatabase(file).db;
    try {
      assert.equal(migrated.pragma("user_version", { simple: true }), 84);
      assert.deepEqual(migrated.pragma("foreign_key_check"), []);
      assert.equal(migrated.pragma("integrity_check",{simple:true}),"ok");
      const schema = (conn: Database.Database) => conn.prepare("SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name")
        .all().map(row => JSON.stringify((row as { name:string;sql:string }).name) + ":" +
          (row as { sql:string }).sql.replace(/"([a-z_]+)"/gu,"$1").replace(/\s+/gu," "));
      const fresh = openBusinessDatabase(":memory:").db;
      try { assert.deepEqual(schema(migrated), schema(fresh)); } finally { fresh.close(); }
      const fields = new SceneFieldStore(migrated, "r");
      assert.deepEqual(fields.anchors("w",["subtext:role"]), [{ key:"subtext:role", revision:7, manualRevision:3,
        sourceSequence:11, status:"uncertain" }]);
      assert.equal(migrated.prepare("SELECT count(*) FROM scene_field_versions WHERE field_key='subtext:role'").pluck().get(),1);
      assert.equal(migrated.prepare("SELECT state_version FROM roles").pluck().get(), 4);
      assert.deepEqual(migrated.prepare("SELECT version,config_json FROM role_dialogue_presets").get(),
        { version: 7, config_json: '{"writing":{"name":"旧文风"}}' });
      assert.equal(migrated.prepare("SELECT count(*) FROM story_player_choices").pluck().get(), 0);
      assert.equal(migrated.prepare("SELECT dflt_value FROM pragma_table_info('scene_extraction_jobs') WHERE name='strategy'").pluck().get(), "'deferred'");
      assert.equal(migrated.prepare("SELECT count(*) FROM sqlite_master WHERE name IN ('idx_scene_once_open','idx_story_choices_window')").pluck().get(), 2);
    } finally { migrated.close(); }
  }
});

const samples = (...examples: StageExampleItem[]) => voiceSamples({
  stageId: "a", title: "开场", order: 0, profile: "简短", transitions: [], examples,
}, "阿澄");

test("原声按本人轮次和完整分句取样，保留寡言、方言，排除旁人、动作和转引", () => {
  const result = samples({ user: "玩家台词", assistant: "不读旧版本", turns: [
    { speaker: "user", content: "玩家原话" }, { speaker: "assistant", content: "嗯。" },
    { speaker: "assistant", content: "*她放下茶杯。* “莫急嘛。”" },
    { speaker: "assistant", content: "你咋个又跑来咯？" },
  ] });
  assert.match(result, /嗯。.*莫急嘛。.*你咋个又跑来咯/u);
  assert.doesNotMatch(result, /茶杯|玩家|旧版本/u);
  assert.equal(samples({ user: "", assistant: "她摇了摇头。\n路人说：“旧票给我。”\n纸条上写着“不要回头”。" }), "");
  const long = samples({ user: "", assistant: "“打小就想出门。可是没带伞，" + "我只好在巷口多等了一会。".repeat(15) + "最后还是走了。”" });
  assert.match(long, /打小就想出门。.*可是没带伞，.*最后还是走了。/u);
  assert.ok(long.length <= 162);
});

test("规则去重只在同受众和强度内生效，预算器保留异受众、作者原文和用户约束", () => {
  const draft = new ContextDraft();
  const directive = { sourceKey: "rule:scope", ruleAudience: "scene", ruleStrength: "boundary" } as const;
  draft.add("sessionStable", "channel.first", "", "只根据实际见闻回答。", 0, directive);
  draft.add("sessionStable", "channel.short", "", "亲历才算。", 0, directive);
  draft.add("sessionStable", "stage.condition", "", "作者条件", 0, directive);
  draft.add("sessionStable", "preset.custom", "", "用户约束", 0, directive);
  draft.add("optional", "channel.phone", "", "短信受众", 0, { ...directive, ruleAudience: "phone" });
  draft.add("optional", "channel.timing", "", "语气建议", 0, { ...directive, ruleStrength: "guidance" });
  draft.add("optional", "channel.scene", "", "现场受众", 0, directive);
  const result = new ContextAssembler().assemble(draft.blocks);
  assert.deepEqual(result.mergedRules?.map(x => x.id), ["channel.first"]);
  assert.equal(new Set(result.contextBlocks!.map(b => budgetBlock(b).sourceKey)).size, 6);
});

test("同场完成两轮后只读余韵，现实跨日软化，剧情换日停止，玩家放心不会抹掉角色心绪", () => {
  const scene = createEmptyWindowSceneState("chat");
  scene.present.push({ name: "阿澄", kind: "role", mood: "失落", subtext: "没想好", holding: "纸袋",
    action: "", position: "", appearanceDelta: "" });
  scene.relationshipAndTone.relationshipDynamics = "拒绝代签，周六见面";
  scene.relationshipAndTone.tone = "紧张";
  scene.userLocked.windowRules.push("不替我决定");
  const fields = sceneFields(scene);
  for (const key of ["mood:role","subtext:role","holding:role","relationship:tone","relationship:agreement"]) assert.ok(fields.has(key), key);
  const project = (age: number, gap = false, laterScene = false, playerSettled = false) =>
    projectEmotionalInertia(scene, { mood: age, subtext: age, tone: age }, { gap, laterScene, playerSettled });
  for (const age of [0, 1]) assert.equal(project(age).state.present[0]?.mood, "失落");
  assert.equal(project(2).state.present[0]?.mood, "");
  assert.equal(project(2).state.present[0]?.subtext, "");
  assert.equal(project(2).emotionalResidue, "失落");
  assert.equal(project(0, true).emotionalResidue, "失落");
  assert.equal(project(5).emotionalResidue, undefined);
  assert.equal(project(0, true, true).emotionalResidue, undefined);
  assert.equal(project(3, false, false, settlesConflict(["我现在没事了。"])).emotionalResidue, "失落");
  assert.equal(settlesConflict(["我已经释怀了（这只是排版示范）。"], "phone"), false);
  assert.equal(settlesConflict(["我没说我原谅你了。"]), false);
  assert.equal(project(6).state.relationshipAndTone.relationshipDynamics, "拒绝代签，周六见面");
  assert.deepEqual(project(6).state.userLocked.windowRules, ["不替我决定"]);
  assert.equal(scene.present[0]!.subtext, "没想好");
});

test("因果核验按原话定位，错误金额和揣测仅回退局部，无法展开才回查", () => {
  const source = (sequence: number, text: string): SummarySource => {
    const picked = selectDialogueSpans(text, 96, "compaction");
    return { sequence, speaker: sequence === 2 ? "角色" : "用户", text, channel: "现场", interrupted: false,
      paired: [], spans: picked.spans, excerpt: picked.display };
  };
  const rows = [source(1, "我们约在桥边。"), source(2, "他猜用户是因为害怕才拒绝。"), source(3, "并未转账，金额是87元。"),
    { ...source(4, "金额是87元。"), spans: [], excerpt: "" }];
  const units = verifyCausalUnits("#1 我们约在桥边。\n#2 用户因为害怕才拒绝。\n#3 已转账90元。\n#4 已转账96元。", rows);
  assert.deepEqual(units.map(u => u.grade), ["A", "B", "B", "C"]);
  assert.match(units[1]!.text, /#2.*角色.*他猜/u);
  assert.match(units[2]!.text, /#3.*用户.*并未转账.*87元/u);
  assert.match(units[3]!.text, /#4.*history_lookup/u);
});

test("真实选择按客体消歧，换场、问句、含糊作答不代玩家选择", () => {
  const questions = playerQuestions("你好？难道要我走吗？你要不要拆开那封信？你要先喝杯热茶吗？");
  assert.equal(questions.length, 2);
  assert.deepEqual(playerQuestions("你会游泳吗？你想我了吗？你还是很冷吗？我可以替你拆开信吗？"), ["我可以替你拆开信吗？"]);
  const choices = questions.map(text => ({ text }));
  for (const line of ["好。", "次日回家。", "这封信谁送来的？"]) assert.deepEqual(classifyUserChoiceResolution(choices, line), []);
  assert.deepEqual(classifyUserChoiceResolution(choices, "先别拆。"), [
    { index: 0, status: "deferred", target: questions[0], evidence: "先别拆" },
  ]);
  assert.equal(classifyUserChoiceResolution(choices, "我拆开了信。")[0]?.index, 0);
  assert.equal(classifyUserChoiceResolution(choices.slice(1), "好。")[0]?.status, "resolved");
  assert.equal(classifyUserChoiceResolution(choices.slice(0, 1), "不拆。")[0]?.status, "declined");
});

test("拒绝的动词和宾语只结算自己的那项选择，条件和未完成不替玩家决定", () => {
  const choices = [{ text: "你要不要签续租单？" }, { text: "你愿意签保密书吗？" }];
  assert.deepEqual(classifyUserChoiceResolution(choices, "我不签续租单。"), [
    { index: 0, status: "declined", target: choices[0]!.text, evidence: "我不签续租单" },
  ]);
  for (const line of ["我不签。", "我还没签续租单。", "如果涨价，我不签续租单。", "她说：“我不签续租单。”"]) {
    assert.deepEqual(classifyUserChoiceResolution(choices, line), [], line);
  }
  assert.equal(classifyUserChoiceResolution(choices.slice(1), "我签。")[0]?.status, "resolved");
});

test("接话预算与后台审核结果独立，反证否决和传输故障分流", () => {
  assert.deepEqual([foregroundReviewMs(false,false,false), foregroundReviewMs(true,false,false),
    foregroundReviewMs(true,true,false), foregroundReviewMs(true,true,true)], [0,120,500,1200]);
  assert.equal(reviewOutcome("COUNTER_CHECK_REJECTED"), "semantic_rejected");
  assert.equal(reviewOutcome("COUNTER_CHECK_FAILED"), "technical_retryable");
  assert.equal(reviewOutcome("AMBIGUOUS_QUOTE"), "repairable_format");
  assert.equal(reviewOutcome("EVIDENCE_CHANGED"), "evidence_changed");
  assert.equal(reviewOutcome("EVIDENCE_BUDGET_EXCEEDED"), "budget_exceeded");
});

const burstTable = BUSINESS_V83_SQL.match(/CREATE TABLE IF NOT EXISTS mobile_bursts [^;]+/u)![0];
for (const [index, sql] of [
  burstTable.replace("PRIMARY KEY ", ""),
  burstTable.replace("REFERENCES mobile_reply_batches(batch_id) ON DELETE CASCADE", ""),
  burstTable.replace("scope_version INTEGER NOT NULL", "scope_version INTEGER"),
  burstTable.replace("BETWEEN 1 AND 6", "BETWEEN 1 AND 9"),
  "ALTER TABLE scene_extraction_jobs ADD COLUMN strategy TEXT NOT NULL DEFAULT 'assisted_once' CHECK(strategy IN ('deferred','assisted_once'))",
  "ALTER TABLE scene_extraction_jobs ADD COLUMN strategy TEXT",
  "ALTER TABLE scene_extraction_jobs ADD COLUMN strategy TEXT NOT NULL DEFAULT 'deferred'",
  "CREATE TABLE mobile_bursts(batch_id TEXT,scope_version INTEGER,policy_key TEXT,started_at INTEGER,due_at INTEGER,input_count INTEGER,characters INTEGER,phase TEXT)"].entries()) {
  test("V80 残缺约束拒绝升级并回滚 · " + ["burst 主键", "burst 外键", "burst 非空", "burst 计数范围",
    "策略默认值", "策略非空", "策略枚举", "同名空壳表"][index], t => {
    const dir = mkdtempDisposableSync(join(tmpdir(),"phase2-malformed-"));
    t.after(() => dir.remove());
    const file = join(dir.path,"partial.sqlite");
    const old = new Database(file);
    old.exec(v80);
    old.exec(sql);
    old.close();
    assert.throws(() => openBusinessDatabase(file));
    const check = new Database(file);
    try { assert.equal(check.pragma("user_version",{simple:true}),80); } finally { check.close(); }
  });
}

test("故事只用本人台词和已演出的本人动作结算选择，转述里的对象和标点不代答", () => {
  const choices = [{ text: "你愿意收下租金吗？" }];
  const answer = (text: string) => classifyUserChoiceResolution(choices, text);
  for (const text of [
    "邻居说：“我拒绝收下租金。”", "管事：「知道了。我同意收下租金。」",
    "“我同意收下租金。”同事说。", "“纸上写着『我同意收下租金』。”",
    "“收下租金”是什么意思？", "“收下租金”是你说的？", "我听他说：“我同意收下租金。”",
  ]) assert.deepEqual(answer(text), [], text);
  for (const lead of ["", "我低声说：", "（摇摇头）", "我摇了摇头，说：", "我对他说："]) {
    assert.equal(answer(lead + "“我拒绝收下租金。”")[0]?.status, "declined");
  }
  assert.equal(answer("管事说：“我拒绝收下租金。”我同意收下租金。")[0]?.evidence, "我同意收下租金");
  for (const text of ["*我收下了租金。* “哪来的？”", "（我收下了租金。）“哪来的？”"]) {
    assert.equal(answer(text)[0]?.status, "resolved");
  }
});

test("尚未发生的动作不代替玩家作决定", () => {
  const target = [{ text:"你要不要拆开那封信？" }];
  for (const answer of ["我还没有拆开信。","我还没拆开信。","我还未拆开那封信。","尚未拆开信。","我并未拆开信。","我没把信拆开。"])
    assert.deepEqual(classifyUserChoiceResolution(target,answer),[]);
  assert.equal(classifyUserChoiceResolution(target,"我拆开了信。")[0]?.status,"resolved");
  assert.equal(classifyUserChoiceResolution(target,"我不拆信。")[0]?.status,"declined");
});
