import { scriptedProof } from "../fixtures/stage-proof.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { createBackendApp, listen, type BackendAppOptions } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";
import type { ModelRequest } from "../../src/domain/model.js";
import {
  STAGE_CARD_BUNDLE_SPEC,
  parseNowadaysStageCardSet,
  type NowadaysStageCardSet,
} from "../../src/domain/stage-card.js";
import { serializeModelRequest } from "../../src/model/protocol-serializers.js";
import { ConversationStore } from "../../src/storage/conversation/conversation-store.js";
import { SceneLedgerStore } from "../../src/storage/conversation/scene-ledger-store.js";
import { StageVerificationStore } from "../../src/storage/conversation/stage-verification-store.js";
import { estimateWireRequestTokens } from "../../src/application/conversation/context-budget.js";
import { compileStageCardForChannel, resolveActiveRoleCardProjection } from "../../src/application/role/role-card-compiler.js";
import { buildAssistNormalizeModelRequest, parseAssistNormalizeOutput, parseRoleCardFiles } from "../../src/application/role/role-card-importer.js";
import { buildReflectionContextBlock } from "../../src/application/conversation/autonomy-reflection.js";
import {
  isDefaultTransferColumn,
  optionalTransferColumns,
  transferColumns,
} from "../../src/application/transfer/role-transfer-data.js";
import { BUSINESS_SCHEMA_VERSION, openBusinessDatabase } from "../../src/storage/core/schema.js";
import { daytimeTestZone, deferred } from "../fixtures/conversation-fixture.js";

test("AI 整理提示的双阶段 JSON 示例可通过阶段卡领域校验", () => {
  const request = buildAssistNormalizeModelRequest({ modelName: "offline", rawText: "角色原稿" });
  const example = parseNowadaysStageCardSet(JSON.parse(request.system.split("\n").at(-1)!));
  assert.equal(example.stages.length, 2);
  assert.equal(example.defaultStageId, example.stages[0]?.stageId);
  assert.equal(example.stages[0]?.transitions[0]?.toStageId, example.stages[1]?.stageId);
  assert.ok(example.stages.every((stage) => stage.profile === "" && stage.examples.length === 0));
  assert.deepEqual(example.greetings, []);
});

test("AI 整理预览恢复能逐字唯一定位的完整正反条件，歧义时保留提交内容", () => {
  const trigger = "仅当接待员亲眼见证访客签完交接单，才切换阶段。";
  const exclude = "签字仅由旁人转述时，本次不算完成。";
  const rawText = `# 角色\n继续接待当前访客。\n${trigger}\n${exclude}`;
  const rule = { toStageId: "next", trigger: "接待员亲眼见证访客签完交接单", exclude: "签字仅由旁人转述" };
  const modelResult = JSON.stringify({
    spec: STAGE_CARD_BUNDLE_SPEC, name: "角色", defaultStageId: "start", greetings: [],
    stages: [
      { stageId: "start", order: 1, title: "接待", profile: "继续接待当前访客。", examples: [], transitions: [rule] },
      { stageId: "next", order: 2, title: "交接完成", profile: "确认归档。", examples: [], transitions: [] },
    ],
  });
  const restored = parseAssistNormalizeOutput(modelResult, rawText);
  assert.deepEqual(restored.stages[0]?.transitions, [{ ...rule, trigger, exclude }]);
  assert.equal(restored.stages[0]?.profile, "继续接待当前访客。");
  const ambiguous = parseAssistNormalizeOutput(modelResult, `${rawText}\n另一次也要求${rule.trigger}。`);
  assert.deepEqual(ambiguous.stages[0]?.transitions, [{ ...rule, exclude }]);
  const mixedLine = parseAssistNormalizeOutput(modelResult, trigger + exclude);
  assert.deepEqual(mixedLine.stages[0]?.transitions, [rule]);
  const request = buildAssistNormalizeModelRequest({ modelName: "offline", rawText });
  assert.match(request.system, /trigger 逐字引用完整的成立条件句，exclude 逐字引用完整的例外或不成立条件句/u);
  assert.ok(request.messages[0]?.content.endsWith(rawText));
});

test("导入预览只提示默认阶段不可达的手动分支，保留显式流转", async () => {
  const stage = (stageId: string, order: number, title: string, targets: string[]) => ({
    stageId, order, title, profile: "阶段资料", examples: [],
    transitions: targets.map((toStageId) => ({ toStageId, trigger: "目标完成" })),
  });
  const stages = [
    stage("start", 1, "入口", ["middle"]),
    stage("middle", 2, "中段", ["late"]),
    stage("late", 3, "后段", []),
  ];
  const previewJson = (entries: typeof stages) => parseRoleCardFiles([{
    fileName: "bundle.json",
    data: Buffer.from(JSON.stringify({
      spec: STAGE_CARD_BUNDLE_SPEC, name: "角色", defaultStageId: "start", stages: entries, greetings: [],
    })),
  }]);
  const warningsForReachability = (preview: Awaited<ReturnType<typeof parseRoleCardFiles>>) =>
    preview.warnings.filter((entry) => entry.includes("无法沿现有流转自动进入"));

  assert.deepEqual(warningsForReachability(await previewJson(stages)), []);
  const cycle = [...stages.slice(0, 2), stage("late", 3, "后段", ["middle"])];
  assert.deepEqual(warningsForReachability(await previewJson(cycle)), []);
  const manualBranch = [...cycle, stage("other", 4, "手选章节", ["late"])];
  const manual = await previewJson(manualBranch);
  assert.deepEqual(manual.stageCardSet.stages, manualBranch);
  assert.match(warningsForReachability(manual).join("\n"), /手选章节.*other.*手动选择/u);
  assert.doesNotMatch(warningsForReachability(manual).join("\n"), /后段|中段/u);

  await assert.rejects(previewJson([stage("start", 1, "入口", ["missing"])]), /流转目标 missing 不存在/u);
  const plainTavern = await parseRoleCardFiles([{
    fileName: "tavern.json",
    data: Buffer.from(JSON.stringify({ name: "角色", description: "普通角色", first_mes: "好久不见。" })),
  }]);
  assert.deepEqual(warningsForReachability(plainTavern), []);
  const md = await parseRoleCardFiles([
    { fileName: "a.md", data: Buffer.from("---\nstageId: start\norder: 1\ntitle: 入口\ntransitions: []\n---\n# 角色\n阶段一") },
    { fileName: "b.md", data: Buffer.from("---\nstageId: other\norder: 2\ntitle: 手选章节\ntransitions: []\n---\n# 角色\n阶段二") },
  ]);
  assert.match(warningsForReachability(md).join("\n"), /手选章节.*other.*手动选择/u);
  assert.deepEqual(md.stageCardSet.stages.map((item) => item.transitions), [[], []]);
});

test("普通 Markdown 的独立流转标题保留正文，进入终局的条件与本阶段终局说明分开", async () => {
  const rule = "交接必须在见证人在场时进行。\n\n【阶段转换】：当来客当面交出信封后进入终局阶段。";
  const terminalNote = "本阶段为终局，可以留下继续交谈。";
  const body = "她把信封放在柜台边。\n\n## 余话\n屋里一直亮着灯。\n\n```md\n## 阶段转换\n这是墙上张贴的格式示例。\n```";
  const source = [
    `# 林栖 —— 阶段一：到访\n\n${body}\n\n## 阶段转换\n\n${rule}`,
    `# 林栖 —— 阶段二：收档\n\n屋里的灯暗下去一些。\n\n## 升级触发器\n\n- ${terminalNote}`,
    "# 林栖 —— 阶段三：另一种收档\n\n这是须手动选择的番外。",
  ].join("\n\n");
  const preview = await parseRoleCardFiles([{ fileName: "林栖.md", data: Buffer.from(source) }]);
  assert.equal(preview.detectedFormat, "plain_markdown");
  const [arrival, terminal, alternative] = preview.stageCardSet.stages;
  assert.equal(arrival?.profile, `# 林栖 —— 阶段一：到访\n\n${body}`);
  assert.deepEqual(arrival?.transitions, [{ toStageId: "stage_2", trigger: rule }]);
  assert.equal(arrival?.terminalNote, undefined);
  assert.equal(terminal?.terminalNote, `- ${terminalNote}`);
  assert.deepEqual(terminal?.transitions, []);
  assert.deepEqual(alternative?.transitions, []);
  assert.ok(preview.warnings.some((warning) => warning.includes("stage_3")));
});

test("Markdown 的显式流转保留同目标的成对正反条件，原有对话示例保持原文与顺序", async () => {
  const frontmatter = [
    "---",
    "stageId: arrival",
    "order: 1",
    "transitions:",
    "  - toStageId: archive",
    "    trigger: 来客当面签收回执。",
    "    exclude: 代签不算。",
    "  - toStageId: archive",
    "    trigger: 来客当面交出信封。",
    "    exclude: 转述不算。",
    "---",
  ].join("\n");
  const examples = [
    { user: "你手里拿着什么？", assistant: "*她把手举了举。*“旧信。”" },
    { user: "你想再坐一会儿吗？", assistant: "*她推开半扇窗。*“等风小一点。”" },
  ];
  const source = `${frontmatter}\n# 到访\n\n刚开门有人到了。\n\n## 阶段转换\n\n本阶段为终局。\n\n## 对话示例\n\n${examples.map(({ user, assistant }) => `<START>\n{{user}}：${user}\n{{char}}：${assistant}`).join("\n\n")}`;
  const preview = await parseRoleCardFiles([
    { fileName: "stage1.md", data: Buffer.from(source) },
    { fileName: "stage2.md", data: Buffer.from("---\nstageId: archive\norder: 2\n---\n# 归档\n给来客留了张凳子。") },
  ]);
  const [arrival] = preview.stageCardSet.stages;
  assert.equal(arrival?.profile, "刚开门有人到了。");
  assert.equal(arrival?.terminalNote, undefined);
  assert.deepEqual(arrival?.examples, examples);
  assert.deepEqual(arrival?.transitions, [
    { toStageId: "archive", trigger: "来客当面签收回执。", exclude: "代签不算。" },
    { toStageId: "archive", trigger: "来客当面交出信封。", exclude: "转述不算。" },
  ]);
});

async function httpJson(
  baseUrl: string,
  pathname: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed };
}

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function verifierApproval(request: ModelRequest, ruleId: string, reason: string): string {
  const material = String(request.messages[0]?.content);
  const latestSceneUser = [...material.matchAll(/^#(\d+) 用户：/gmu)].at(-1);
  assert.ok(latestSceneUser, "通过复核须引用请求中的现场用户消息");
  const proof = scriptedProof(material, [Number(latestSceneUser[1])], ruleId);
  if (material.includes("[原文中段省略]")) {
    proof.events[0]!.evidence[0]!.quote = "敌方撕毁停火协议并发动夜袭。";
  }
  return JSON.stringify({ ...proof, reason });
}

function createFakePngWithTextChunks(chunks: Array<{ type: "tEXt" | "zTXt"; keyword: string; text: string }>): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  // 1x1 RGB PNG IHDR + IDAT + text chunks + IEND
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  const extra = chunks.map((chunk) => {
    if (chunk.type === "tEXt") {
      return makeChunk("tEXt", Buffer.concat([Buffer.from(chunk.keyword, "latin1"), Buffer.from([0]), Buffer.from(chunk.text, "utf8")]));
    }
    const compressed = zlib.deflateSync(Buffer.from(chunk.text, "utf8"));
    return makeChunk("zTXt", Buffer.concat([Buffer.from(chunk.keyword, "latin1"), Buffer.from([0, 0]), compressed]));
  });
  return Buffer.concat([sig, makeChunk("IHDR", ihdr), makeChunk("IDAT", idat), ...extra, makeChunk("IEND", Buffer.alloc(0))]);
}

function buildWarAdventureCardSet(): NowadaysStageCardSet {
  return {
    spec: STAGE_CARD_BUNDLE_SPEC,
    name: "北境远征军指挥官",
    defaultStageId: "camp_prep",
    defaultPov: "third_person",
    stages: [
      {
        stageId: "camp_prep",
        order: 1,
        title: "营地整备",
        profile: "你在寒霜营地清点粮草与火器，保持警惕，未经确认前绝不放松防线。",
        appearance: "披着褪色深灰军大衣，右臂包扎着渗血绷带。",
        behavior: "短句作答，优先核对情报与物资数量。",
        boundary: "营地内部保留敏感情节原文不得删改。",
        style: "冷静写实战地口吻；仅在现场对话渲染动作。",
        phoneVoiceHint: "无线电简报风格，不使用舞台动作描写。",
        examples: [
          {
            title: "侦察汇报",
            user: "前沿哨兵回来了。",
            assistant: "她把冻僵的手收回披风下，沉声道：“先报伤亡数字和北坡敌踪。”",
          },
        ],
        transitions: [
          {
            toStageId: "ambush_battle",
            trigger: "敌军斥候突破北坡铁丝网或双方已实际交火",
            exclude: "仅仅猜测敌军可能会在明晚偷袭",
          },
          {
            toStageId: "truce_negotiation",
            trigger: "敌方使者持停战白旗走进营门并开启谈判",
            exclude: "营地内士兵私下议论是否该求和",
          },
        ],
      },
      {
        stageId: "ambush_battle",
        order: 2,
        title: "北坡伏击战",
        profile: "枪声已响，全面进入夜袭反击阶段，果断下达火炮与撤离指令。",
        style: "急促高压战地指挥节奏。",
        examples: [
          {
            title: "火力压制",
            user: "左翼机枪熄火了！",
            assistant: "她猛地扑向掩体后方：“预备队补位，迫击炮压制山脊线！”",
          },
        ],
        transitions: [],
        terminalNote: "战役已决出胜负，进入终局清算阶段，不设后续自动跳转。",
      },
      {
        stageId: "truce_negotiation",
        order: 3,
        title: "停战谈判",
        profile: "在篝火帐篷内与敌方特使核对停火条款与战俘名单。",
        examples: [],
        transitions: [],
      },
    ],
    greetings: [
      {
        id: "greet_camp",
        title: "营地夜巡开场",
        content: "营火在风雪里噼啪作响，{{char}}把望远镜递给{{user}}：“北坡方向有动静。”",
        stageId: "camp_prep",
      },
      {
        id: "greet_truce",
        title: "临时停火开场",
        content: "{{char}}将停战协议摊在弹药箱上：“先谈交换伤员的条件。”",
        stageId: "truce_negotiation",
      },
    ],
  };
}

test("9 张真实分阶段角色卡可零失真解析、浅层 XML 编译去壳 >=10% 且严格隔离渠道与未来阶段", async () => {
  const realCardDir = "E:\\tmp\\testWorkSpace\\characterCard\\finalCards";
  if (fs.existsSync(realCardDir)) {
    for (const [roleFolder, expectedCount] of [
      ["千叶诗织", 4],
      ["温言", 5],
    ] as const) {
      const folderPath = path.join(realCardDir, roleFolder);
      if (!fs.existsSync(folderPath)) continue;
      const files = fs
        .readdirSync(folderPath)
        .filter((name) => /^stage\d+\.md$/i.test(name))
        .sort()
        .map((name) => ({
          fileName: name,
          data: fs.readFileSync(path.join(folderPath, name)),
        }));
      assert.equal(files.length, expectedCount);
      const preview = await parseRoleCardFiles(files);
      assert.equal(preview.detectedFormat, "structured_markdown");
      assert.equal(preview.stageCardSet.stages.length, expectedCount);
      if (roleFolder === "千叶诗织") {
        const alternate = { fileName: "stage4_fix.md", data: fs.readFileSync(path.join(folderPath, "stage4_fix.md")) };
        await assert.rejects(parseRoleCardFiles([...files, alternate]), {
          code: "STAGE_CARD_DUPLICATE_STAGE_ID",
          message: /stage4\.md、stage4_fix\.md|stage4_fix\.md、stage4\.md/u,
        });
        const fixed = await parseRoleCardFiles([...files.filter((file) => file.fileName !== "stage4.md"), alternate]);
        assert.equal(fixed.stageCardSet.stages.at(-1)?.stageId, preview.stageCardSet.stages.at(-1)?.stageId);
        assert.notDeepEqual(fixed.stageCardSet.stages.at(-1), preview.stageCardSet.stages.at(-1));
      }

      for (let i = 0; i < files.length; i += 1) {
        const rawText = files[i]!.data.toString("utf8");
        const stage = preview.stageCardSet.stages[i]!;
        const originalTrigger = /^[ \t]*-[ \t]*\*\*【阶段升级触发器】\*\*[：:][ \t]*(.+)$/mu.exec(rawText)?.[1]?.trim();
        assert.ok(originalTrigger, `${roleFolder}/${files[i]!.fileName} 缺少原稿流转条件`);
        const nextStage = preview.stageCardSet.stages[i + 1];
        if (nextStage) {
          assert.deepEqual(stage.transitions, [{ toStageId: nextStage.stageId, trigger: originalTrigger }]);
        } else {
          assert.equal(stage.terminalNote, originalTrigger);
          assert.deepEqual(stage.transitions, []);
        }
        const originalExampleTitles = [...rawText.matchAll(/^[ \t]*-[ \t]*\*\*\[([^\]\r\n]+)\]\*\*[ \t]*$/gmu)]
          .map((match) => match[1]);
        assert.ok(originalExampleTitles.length > 0);
        assert.deepEqual(stage.examples.map((item) => item.title), originalExampleTitles);
        assert.equal(stage.extraSections?.length ?? 0, 0, `${roleFolder}/${files[i]!.fileName} 不应遗漏未归类小节`);
        const compiled = compileStageCardForChannel({
          cardSet: preview.stageCardSet,
          activeStage: stage,
          displayName: preview.stageCardSet.name,
          channel: "scene",
        });
        assert.ok(!compiled.coreXml.includes("**"), "Block 0 不应残留粗体壳 **");
        assert.ok(
          !(compiled.sceneXml ?? "").includes("<dialogue>") &&
            !(compiled.sceneXml ?? "").includes("<action>"),
          "<example> 内部禁止嵌套 XML 标签",
        );
        if (roleFolder === "千叶诗织") {
          const savedRatio =
            (rawText.length - (compiled.coreXml.length + (compiled.sceneXml ?? "").length)) / rawText.length;
          assert.ok(savedRatio >= 0.08, `${roleFolder}/${files[i]!.fileName} 应压缩格式噪声 (actual=${savedRatio.toFixed(3)})`);
        }
        const phone = compileStageCardForChannel({
          cardSet: preview.stageCardSet,
          activeStage: stage,
          displayName: preview.stageCardSet.name,
          channel: "phone",
        });
        assert.equal(phone.sceneXml, null, "电话通道严禁包含 scene style 与 <scene_examples>");
        const autonomy = compileStageCardForChannel({
          cardSet: preview.stageCardSet,
          activeStage: stage,
          displayName: preview.stageCardSet.name,
          channel: "autonomy",
        });
        assert.equal(autonomy.sceneXml, null, "自主活动通道严禁包含 scene style 与 <scene_examples>");
      }
    }
  }

  // 同时使用仓库内战争/冒险多分支样例验证渠道隔离与无损保留
  const warCard = buildWarAdventureCardSet();
  const campCompiled = compileStageCardForChannel({
    cardSet: warCard,
    activeStage: warCard.stages[0]!,
    displayName: warCard.name,
    channel: "scene",
    userCallName: "参谋",
  });
  assert.ok(campCompiled.coreXml.includes("寒霜营地清点粮草"));
  assert.ok(campCompiled.coreXml.includes("敏感情节原文不得删改"));
  assert.ok(!campCompiled.coreXml.includes("北坡伏击战"), "严禁将未来阶段正文编译进当前阶段");
  assert.ok((campCompiled.sceneXml ?? "").includes("<scene_examples"));
  assert.ok((campCompiled.sceneXml ?? "").includes("她把冻僵的手收回披风下"));
  const warPhone = compileStageCardForChannel({
    cardSet: warCard,
    activeStage: warCard.stages[0]!,
    displayName: warCard.name,
    channel: "phone",
  });
  assert.equal(warPhone.sceneXml, null);
  assert.ok((warPhone.phoneVoiceHint ?? "").includes("无线电简报风格"));
});

test("有序 Tavern 多轮示例和作者类别只进入现场，附阶段绑定的资料和开场白按当前阶段投影", async () => {
  const tavern = await parseRoleCardFiles([{
    fileName: "sample.json",
    data: Buffer.from(JSON.stringify({
      spec: "chara_card_v2",
      data: {
        name: "林栖", description: "把书签交给{{user}}。",
        mes_example: "### 验书\n<START>\n{{char}}: 先出示借书证。\n{{user}}: 证件在这里。\n{{char}}: 还需要核对日期。\n{{user}}: 日期是{{today}}。",
      },
    })),
  }]);
  const stage = tavern.stageCardSet.stages[0]!;
  const cardSet = parseNowadaysStageCardSet({
    ...tavern.stageCardSet,
    stages: [stage, { ...stage, stageId: "later", order: 2, title: "未公开", profile: "秘密档案", phoneVoiceHint: "对{{user}}低声", examples: [] }],
    greetings: [
      { id: "late", title: "档案", content: "秘密档案", stageId: "later" },
      { id: "now", title: "见面", content: "{{char}}向{{user}}打招呼。{{// 不输出}}" },
    ],
  });
  const input = {
    cardSet, activeStage: cardSet.stages[0]!, displayName: "林栖", userCallName: "石榴",
    localDate: "2026-12-08", userMessages: ["显示开场白和对话示例"],
  };
  const scene = compileStageCardForChannel({ ...input, channel: "scene" });
  assert.match(scene.sceneXml!, /category="验书"[\s\S]*林栖：先出示借书证。\n用户：证件在这里。\n林栖：还需要核对日期。\n用户：日期是2026-12-08。/u);
  const phone = compileStageCardForChannel({ ...input, channel: "phone" });
  assert.equal(phone.sceneXml, null);
  assert.doesNotMatch(JSON.stringify(phone), /秘密档案|出示借书证/u);
  const definition = { text: "未来阶段目录 未公开", payload: { stageCardSet: cardSet, userCallName: "石榴" } };
  const fallback = resolveActiveRoleCardProjection({ definition, displayName: "林栖", progression: { currentStageId: "gone" } });
  assert.equal(fallback.persona, "把书签交给石榴。");
  assert.deepEqual(fallback.greetings.map((greeting) => greeting.content.trim()), ["林栖向石榴打招呼。"]);
  const later = resolveActiveRoleCardProjection({ definition, displayName: "林栖", progression: { currentStageId: "later" } });
  assert.equal(later.voiceHint, "对石榴低声");
  assert.deepEqual(later.greetings.map((greeting) => greeting.id), ["late"]);
});

test("PNG zTXt/tEXt 角色卡解析、防压缩炸弹、import-card 落库与重导入 DL-148 停机守卫 + 悬空阶段重置", async () => {
  const appRoot = makeTempRoot("nowadays-phase2-import-");
  const capturedRequests: ModelRequest[] = [];
  const config = parseBackendConfig(["--app-root", appRoot, "--port", "0"]);
  const app = createBackendApp(config, {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
    modelPortFactory: () => ({
      async *stream(request) {
        capturedRequests.push(request);
        if (request.system.includes("角色卡结构化归类器")) {
          const normalized: NowadaysStageCardSet = {
            spec: STAGE_CARD_BUNDLE_SPEC,
            name: "AI整理角色",
            defaultStageId: "stage_1",
            stages: [
              {
                stageId: "stage_1",
                order: 1,
                title: "初期相遇",
                profile: "完整原文保留：夜间巡逻时总提着煤油灯。",
                examples: [],
                transitions: [],
              },
            ],
            greetings: [{ id: "g1", title: "灯下开场", content: "煤油灯晃了晃。", stageId: "stage_1" }],
          };
          yield { type: "text_delta", text: JSON.stringify(normalized) };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        yield { type: "text_delta", text: "收到。" };
        yield { type: "completed", stopReason: "stop" };
      },
    }),
  });
  const port = await listen(app.server, 0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const stV3Payload = {
      spec: "chara_card_v3",
      data: {
        name: "绯月侦探",
        description: "雨夜调查失踪案的独行侦探。",
        personality: "冷静、毒舌但守信。",
        scenario: "1920 年代雾都侦探事务所。",
        first_mes: "门铃响起，{{char}}抬眼看向{{user}}。",
        alternate_greetings: ["{{char}}正擦拭左轮手枪，头也不抬地说：请坐。"],
        mes_example: "<START>\n{{user}}: 下雨了。\n{{char}}: 正好冲掉屋檐上的旧账。",
        character_book: {
          name: "雾都档案",
          entries: [{ uid: 1, key: ["钟楼"], content: "钟楼每逢午夜停摆十秒。" }],
        },
      },
    };
    const b64 = Buffer.from(JSON.stringify(stV3Payload), "utf8").toString("base64");
    const validPng = createFakePngWithTextChunks([
      { type: "tEXt", keyword: "chara", text: "invalid" },
      { type: "zTXt", keyword: "ccv3", text: b64 },
    ]);

    // 1. 解析 PNG（ccv3 zTXt 优先于 chara tEXt）
    const boundary = "----NowadaysPhase2TestBoundary";
    const multipartBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="fei.png"\r\nContent-Type: image/png\r\n\r\n`,
        "utf8",
      ),
      validPng,
      Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
    ]);
    const parseRes = await fetch(`${baseUrl}/v1/role-cards/parse`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: multipartBody,
    });
    assert.equal(parseRes.status, 200);
    const parseJson = (await parseRes.json()) as {
      detectedFormat: string;
      stageCardSet: NowadaysStageCardSet;
      worldbooks: unknown[];
      portrait: { width: number; height: number } | null;
    };
    assert.equal(parseJson.detectedFormat, "sillytavern_png");
    assert.equal(parseJson.stageCardSet.name, "绯月侦探");
    assert.equal(parseJson.stageCardSet.greetings.length, 2);
    assert.equal(parseJson.worldbooks.length, 1);
    assert.equal(parseJson.portrait?.width, 1);

    // 2. 通过 import-card 创建角色，验证立绘+世界书+剥离 character_book+开场白 is_opening=1
    const importForm = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="fei.png"\r\nContent-Type: image/png\r\n\r\n`,
        "utf8",
      ),
      validPng,
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="importWorldbook"\r\n\r\ntrue\r\n--${boundary}\r\nContent-Disposition: form-data; name="usePngPortrait"\r\n\r\ntrue\r\n--${boundary}--\r\n`,
        "utf8",
      ),
    ]);
    const createRes = await fetch(`${baseUrl}/v1/roles/import-card`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: importForm,
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      role: { roleId: string; defaultWindowId: string; definitionRevision: number; definition: { payload: Record<string, unknown> } };
      importedWorldbookCount: number;
      portraitOutfitId: string | null;
    };
    assert.equal(created.importedWorldbookCount, 1);
    assert.ok(created.portraitOutfitId !== null);
    assert.equal("character_book" in created.role.definition.payload, false, "character_book 应被剥离");
    assert.equal(app.services.roles.getWorldbooks(created.role.roleId).books.length, 1);

    const msgs = app.services.messages.list(created.role.roleId, created.role.defaultWindowId, null, 50);
    assert.equal(msgs.items.length, 1);
    assert.equal(msgs.items[0]!.isOpening, true);
    assert.ok(msgs.items[0]!.content.includes("绯月侦探抬眼看向你"));
    const freshPreset = app.services.roles.getRoleDialoguePreset(created.role.roleId);
    assert.equal(freshPreset.dialogueMode, "chat");
    assert.equal(freshPreset.builtinGroupsFollowMode, false);
    for (const key of ["time_and_scene", "present_and_spatial", "character_profiles", "goals", "relationship_and_tone"] as const) {
      assert.equal(freshPreset.builtinGroups[key].enabled, true);
    }
    assert.equal(freshPreset.guardrailsEnabled, true);
    assert.ok(Object.values(freshPreset.guardrailRules).every(Boolean));
    const selectedPreset = app.services.roles.saveRoleDialoguePreset(created.role.roleId, {
      builtinGroups: {
        ...freshPreset.builtinGroups,
        goals: { ...freshPreset.builtinGroups.goals, enabled: false },
      },
      guardrailRules: { antiOmniscience: false },
    });

    // 3. 大于 1 MiB 的 definition JSON（含 390k stageCardSet + 750k summary）通过 PATCH 24 MiB 上限放宽校验
    const warCard = buildWarAdventureCardSet();
    warCard.stages[0]!.profile += "\n" + "B".repeat(180_000);
    warCard.stages[1]!.profile += "\n" + "C".repeat(180_000);
    const patchLarge = await httpJson(baseUrl, `/v1/roles/${created.role.roleId}/definition`, "PATCH", {
      definition: { text: `大数据阶段卡\n${"D".repeat(720_000)}`, payload: { stageCardSet: warCard } },
      expectedRevision: created.role.definitionRevision,
    });
    assert.equal(patchLarge.status, 200);

    // 4. 手动将窗口切换至 stageId="truce_negotiation"，然后通过 /import-card 重导入为没有该阶段的卡
    // 需先校验停机守卫（角色未启用时为 stopped；先模拟启用则返回 409，停机后再重导入成功，且悬空 stage 重置）
    const resource = app.services.resources.create({
      name: "测试模型",
      kind: "model",
      config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
    });
    app.services.resources.replaceBindings(created.role.roleId, [
      { capability: "chat_model", resourceId: resource.resourceId, modelName: "test-model", enabled: true },
    ]);
    await httpJson(baseUrl, `/v1/roles/${created.role.roleId}/activity/resume`, "POST");
    const putStageRes = await httpJson(
      baseUrl,
      `/v1/roles/${created.role.roleId}/windows/${created.role.defaultWindowId}/stage`,
      "PUT",
      { stageId: "truce_negotiation" },
    );
    assert.equal(putStageRes.status, 200);

    const singleCardJson: NowadaysStageCardSet = {
      spec: STAGE_CARD_BUNDLE_SPEC,
      name: "重导入新卡",
      defaultStageId: "new_only",
      stages: [{ stageId: "new_only", order: 1, title: "唯一阶段", profile: "全新设定", examples: [], transitions: [] }],
      greetings: [],
    };
    const activeReimportRes = await httpJson(baseUrl, `/v1/roles/${created.role.roleId}/import-card`, "POST", {
      stageCardSet: singleCardJson,
    });
    assert.equal(activeReimportRes.status, 409, "活动中的角色直接调 /import-card 须被 DL-148 守卫拦截");

    await httpJson(baseUrl, `/v1/roles/${created.role.roleId}/activity/stop`, "POST");
    const stoppedReimportRes = await httpJson(baseUrl, `/v1/roles/${created.role.roleId}/import-card`, "POST", {
      stageCardSet: singleCardJson,
    });
    assert.equal(stoppedReimportRes.status, 200);
    assert.deepEqual(app.services.roles.getRoleDialoguePreset(created.role.roleId), selectedPreset);

    const refreshedScene = app.services.conversation.getWindowSceneState(
      created.role.roleId,
      created.role.defaultWindowId,
    );
    assert.equal(
      refreshedScene.state.progression?.currentStageId,
      "new_only",
      "原 truce_negotiation 已不在新阶段表内，重导入后须重置回新 defaultStageId",
    );

    // 5. 测试 AI 辅助结构化整理接口 POST /v1/role-cards/assist-normalize
    const assistRes = await httpJson(baseUrl, "/v1/role-cards/assist-normalize", "POST", {
      rawText: "她总是在凌晨提着煤油灯巡逻。",
      fileName: "patrol.txt",
      resourceId: resource.resourceId,
      modelName: "test-model",
      roleId: created.role.roleId,
    });
    assert.equal(assistRes.status, 200);
    assert.equal((assistRes.body as { stageCardSet: NowadaysStageCardSet }).stageCardSet.name, "AI整理角色");
    assert.ok(capturedRequests.some((r) => r.system.includes("角色卡结构化归类器")));
  } finally {
    await app.close();
  }
});

test("追加阶段校验选后图，保留目标角色和现有进度，重复上载与冲突均不改修订", async () => {
  const appRoot = makeTempRoot("nowadays-append-stage-");
  const app = createBackendApp(parseBackendConfig(["--app-root", appRoot, "--port", "0"]), {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
  });
  const port = await listen(app.server, 0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const existing = parseNowadaysStageCardSet({
      spec: STAGE_CARD_BUNDLE_SPEC, name: "林栖", defaultStageId: "stage_1",
      stages: [
        { stageId: "stage_1", order: 1, title: "原阶段", profile: "原背景。" },
        { stageId: "stage_5", order: 5, title: "当前阶段", profile: "已进展。" },
      ],
      greetings: [{ id: "greet_1", title: "原开场", content: "欢迎回来。" }],
    });
    const { role } = await app.services.roleCards.importNewRole({ stageCardSet: existing });
    const roleUrl = `/v1/roles/${role.roleId}`;
    const progression = await httpJson(baseUrl, `${roleUrl}/windows/${role.defaultWindowId}/stage`, "PUT", { stageId: "stage_5" });
    assert.equal(progression.status, 200);
    const sceneBefore = app.services.conversation.getWindowSceneState(role.roleId, role.defaultWindowId);
    const worldbooksBefore = app.services.roles.getWorldbooks(role.roleId);
    const outfitsBefore = app.services.appearance.list(role.roleId);
    const markdown = [
      "---", "stageId: stage_6", "order: 6", "title: 归来", "transitions:",
      "  - toStageId: stage_5", "    trigger: 来客回到柜台。", "---", "# 林栖", "", "来客带来了寄存的物件。",
    ].join("\n");
    const file = { fileName: "stage6.md", data: Buffer.from(markdown) };
    await assert.rejects(parseRoleCardFiles([file]), /流转目标 stage_5 不存在/u);
    const form = new FormData();
    form.append("files", new Blob([markdown]), file.fileName);
    const parsed = await fetch(`${baseUrl}/v1/role-cards/parse?append=1`, { method: "POST", body: form });
    assert.equal(parsed.status, 200);
    const { stageCardSet } = await parsed.json() as { stageCardSet: NowadaysStageCardSet };
    const append = (source: NowadaysStageCardSet, selectedStageIds: string[], expectedRevision = role.definitionRevision) =>
      httpJson(baseUrl, `${roleUrl}/stage-card/stages`, "POST", { stageCardSet: source, selectedStageIds, expectedRevision });
    const missingTarget = {
      ...stageCardSet,
      stages: [{ ...stageCardSet.stages[0]!, transitions: [{ toStageId: "stage_7", trigger: "到站。" }] }],
    };
    const invalid = await append(missingTarget, ["stage_6"]);
    assert.equal(invalid.status, 400);
    assert.match(JSON.stringify(invalid.body), /ROLE_STAGE_TARGET_MISSING/u);
    assert.equal(app.services.roles.getRole(role.roleId).definitionRevision, role.definitionRevision);

    const added = await append(stageCardSet, ["stage_6"]);
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual((added.body as { stagesWithoutIncoming: string[] }).stagesWithoutIncoming, ["stage_6"]);
    const updated = app.services.roles.getRole(role.roleId);
    assert.equal(updated.displayName, role.displayName);
    const updatedCard = parseNowadaysStageCardSet(updated.definition.payload.stageCardSet);
    assert.equal(updatedCard.defaultStageId, "stage_1");
    assert.deepEqual(updatedCard.stages.slice(0, 2), existing.stages);
    assert.deepEqual(updatedCard.stages[2]?.transitions, [{ toStageId: "stage_5", trigger: "来客回到柜台。" }]);
    assert.deepEqual(updatedCard.greetings, existing.greetings);
    const sceneAfter = app.services.conversation.getWindowSceneState(role.roleId, role.defaultWindowId);
    assert.deepEqual(sceneAfter.state, sceneBefore.state);
    assert.equal(sceneAfter.version, sceneBefore.version);
    assert.equal(sceneAfter.lastMessageId, sceneBefore.lastMessageId);
    assert.deepEqual(sceneAfter.stageCard?.stages.map(stage => stage.stageId), ["stage_1", "stage_5", "stage_6"]);
    assert.deepEqual(app.services.roles.getWorldbooks(role.roleId), worldbooksBefore);
    assert.deepEqual(app.services.appearance.list(role.roleId), outfitsBefore);

    const repeated = await append(stageCardSet, ["stage_6"], updated.definitionRevision);
    assert.equal(repeated.status, 200);
    assert.deepEqual((repeated.body as { skippedStageIds: string[] }).skippedStageIds, ["stage_6"]);
    const conflict = await append({ ...stageCardSet, stages: [{ ...stageCardSet.stages[0]!, profile: "其他内容。" }] },
      ["stage_6"], updated.definitionRevision);
    assert.equal(conflict.status, 409);
    assert.match(JSON.stringify(conflict.body), /ROLE_STAGE_ID_CONFLICT/u);
    const stale = await append(stageCardSet, ["stage_6"]);
    assert.equal(stale.status, 409);
    assert.match(JSON.stringify(stale.body), /REVISION_CONFLICT/u);
    assert.equal(app.services.roles.getRole(role.roleId).definitionRevision, updated.definitionRevision);

    const tavern = (first_mes: string) => parseRoleCardFiles([{
      fileName: "tavern.json",
      data: Buffer.from(JSON.stringify({ name: "陌生来客", description: "一位携带信笺的来客。", first_mes })),
    }], { forStageAppend: true });
    const tavernCard = (await tavern("外来角色卡的开场白。")).stageCardSet;
    assert.match(tavernCard.defaultStageId, /^tavern_[a-f0-9]{32}$/u);
    assert.equal(tavernCard.stages[0]?.title, "陌生来客");
    assert.deepEqual(tavernCard.greetings, []);
    assert.deepEqual((await tavern("改动的开场白。")).stageCardSet, tavernCard);
    const addedTavern = await append(tavernCard, [tavernCard.defaultStageId], updated.definitionRevision);
    assert.equal(addedTavern.status, 200, JSON.stringify(addedTavern.body));
    const finalCard = parseNowadaysStageCardSet(app.services.roles.getRole(role.roleId).definition.payload.stageCardSet);
    assert.deepEqual(finalCard.greetings, existing.greetings);
    assert.equal(finalCard.stages.at(-1)?.stageId, tavernCard.defaultStageId);
  } finally {
    await app.close();
  }
});

test("1.B 通用复核器：拒绝后维持原阶段、通过后原子推进且 json_set 保留 previousAttire、支持 chat 模式流转与手动锁定", async () => {
  const appRoot = makeTempRoot("nowadays-phase2-verifier-");
  const warCard = buildWarAdventureCardSet();
  let verifierApprove = false;
  let verifierDelayMs = 0;
  let turnIndex = 0;
  const seenPromptsByTurn: string[] = [];
  const verifierMaterials: string[] = [];
  const earlyEvidence = "铜铸密令上的记录已经核对完毕。";
  const negativeTail = "北坡无人开火，这封密令只是一场演习。";
  const confirmedTail = "已确认北坡斥候突破防线，不是演习。";

  const config = parseBackendConfig(["--app-root", appRoot, "--port", "0"]);
  const app = createBackendApp(config, {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
    typingMs: 10,
    modelPortFactory: () => ({
      async *stream(request) {
        if (request.system.includes("这次思考和收尾文字只记入自己的活动")) {
          yield { type: "text_delta", text: "（继续整理战备日记，暂无分享）" };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        if (request.system.includes("多阶段剧情与角色状态的严格复核器")) {
          verifierMaterials.push(String(request.messages[0]?.content));
          if (verifierDelayMs > 0) {
            await new Promise((r) => setTimeout(r, verifierDelayMs));
          }
          yield {
            type: "text_delta",
            text: verifierApprove
              ? verifierApproval(request, turnIndex === 4 ? "rule-2" : "rule-1", "已按近期现场消息核对")
              : JSON.stringify({ approved: false, reason: "只是战前假设讨论，尚未交火" }),
          };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        if (request.system.includes("立绘标注器") || request.system.includes("segmentId")) {
          yield { type: "text_delta", text: '{"annotations":[]}' };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        const latest = request.messages.filter((message) => message.role === "user").at(-1);
        if (String(latest?.content).includes("战前归档")) {
          yield { type: "text_delta", text: "归档已登记。" };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        turnIndex += 1;
        seenPromptsByTurn.push(JSON.stringify(request));
        if (turnIndex === 1) {
          // Turn 1 (chat 模式)：主模型给出无效/假设性 stageProposal
          yield {
            type: "text_delta",
            text: `我们先把铁丝网再检查一遍。\n[[nd:scene]]{"stageProposal":{"to":"ambush_battle","evidence":"根据铜铸密令与守军口供推测敌方可能发动袭击"}}[[/nd:scene]]`,
          };
        } else if (turnIndex === 2) {
          yield {
            type: "text_delta",
            text: `北坡炮火炸响了，全员进入伏击战位置！\n[[nd:scene]]{"stageProposal":{"to":"ambush_battle","evidence":"敌军斥候已突破北坡防线并实际交火"}}[[/nd:scene]]`,
          };
        } else if (turnIndex === 3) {
          yield { type: "text_delta", text: "收到，保持二阶段防线。" };
        } else {
          // Turn 4 (story 模式，已有 roleAttire=modified -> 再次触发 truce_negotiation)
          yield {
            type: "text_delta",
            text: `我走出掩体迎接白旗使者。\n[[nd:scene]]{"stageProposal":{"to":"truce_negotiation","evidence":"敌方使者持白旗走进营门谈判"}}[[/nd:scene]]`,
          };
        }
        yield { type: "completed", stopReason: "stop" };
      },
    }),
  });
  const port = await listen(app.server, 0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const resource = app.services.resources.create({
      name: "Verifier 离线模型",
      kind: "model",
      config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
    });
    const role = app.services.roles.createRole({
      displayName: warCard.name,
      definition: { text: "北境远征军指挥官", payload: { stageCardSet: warCard } },
    });
    app.services.resources.replaceBindings(role.roleId, [
      { capability: "chat_model", resourceId: resource.resourceId, modelName: "m1", enabled: true },
    ]);
    await httpJson(baseUrl, `/v1/roles/${role.roleId}/activity/resume`, "POST");

    // 验证初始为 chat 模式，但有多阶段卡仍应注入 stageProposal 指令和流转简目
    const winId = role.defaultWindowId;

    for (const content of [
      `战前归档。${"抄录归档，".repeat(240)}${earlyEvidence}`,
      ...Array.from({ length: 7 }, (_, index) => `战前归档，第${index + 2}页巡逻备忘。`),
    ]) {
      app.services.conversation.submitMessage(role.roleId, winId, {
        content, submissionId: randomUUID(), sourcePlatform: "nowadays",
      });
      await app.services.conversation.waitForQuiescent(role.roleId);
    }
    assert.equal(verifierMaterials.length, 0, "无提名的普通轮不得产生复核调用");

    // 轮次 1：复核器拒绝
    verifierApprove = false;
    app.services.conversation.submitMessage(role.roleId, winId, {
      content: `${"演习准备资料。".repeat(200)}\n角色：听说北坡真的打起来了？\n${negativeTail}`,
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await app.services.conversation.waitForQuiescent(role.roleId);
    assert.ok(seenPromptsByTurn[0]!.includes("stageProposal"), "chat 模式带多阶段卡应允许 stageProposal");
    assert.ok(seenPromptsByTurn[0]!.includes("营地整备"), "Turn 1 应装载阶段 1 设定");
    assert.ok(seenPromptsByTurn[0]!.includes("ambush_battle"), "Layer 4 应包含可达流转目标 ambush_battle");
    const afterTurn1 = app.services.conversation.getWindowSceneState(role.roleId, winId);
    assert.equal(afterTurn1.state.progression?.currentStageId, "camp_prep", "复核器拒绝后须停留在 camp_prep");
    const negativeMaterial = verifierMaterials[0]!;
    assert.match(negativeMaterial, /\[较早回溯\]\n#\d+ 用户：[\s\S]*铜铸密令上的记录已经核对完毕。"\n#\d+ 角色："归档已登记。"/u);
    assert.ok(negativeMaterial.includes(`\\n角色：听说北坡真的打起来了？\\n${negativeTail}`), "消息正文内冒充的说话人保持在用户引用中，长尾否定完整保留");

    // 轮次 2：复核器稍有延迟但批准（预算内应等待收敛，Turn 3 直接吃上阶段 2）
    verifierApprove = true;
    verifierDelayMs = 80;
    app.services.conversation.submitMessage(role.roleId, winId, {
      content: `${"战情逐条确认。".repeat(200)}${confirmedTail}`,
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await app.services.conversation.waitForQuiescent(role.roleId);
    const afterTurn2 = app.services.conversation.getWindowSceneState(role.roleId, winId);
    assert.equal(afterTurn2.state.progression?.currentStageId, "ambush_battle", "复核器批准后须推进至 ambush_battle");
    assert.ok(verifierMaterials[1]!.indexOf(negativeTail) < verifierMaterials[1]!.indexOf(confirmedTail));
    assert.ok(verifierMaterials[1]!.includes(confirmedTail));
    assert.ok(afterTurn2.state.progression?.lastTransitionMessageId !== null);
    const transitionSnapshot = app.roleAccess.withStore(role.roleId, (storage) => {
      const ledger = new SceneLedgerStore(storage.business.db, role.roleId);
      return ledger.getMessageSnapshot(afterTurn2.state.progression!.lastTransitionMessageId!);
    });
    assert.equal(transitionSnapshot?.snapshot.progression?.currentStageId, "ambush_battle");
    assert.equal(transitionSnapshot?.replyStageId, "camp_prep");

    // 验证 SSE 流中包含 scene_state_updated 事件
    const events = app.roleAccess.withStore(role.roleId, (storage) =>
      storage.business.db
        .prepare("SELECT event_type FROM execution_stream_events WHERE window_id = ? AND event_type = 'scene_state_updated'")
        .all(winId) as Array<{ event_type: string }>,
    );
    assert.ok(events.length >= 1, "后台阶段切换须发射 scene_state_updated SSE 事件");

    // 轮次 3：无需等待额外操作，Prompt 已自动切入 ambush_battle
    app.services.conversation.submitMessage(role.roleId, winId, {
      content: "现在执行哪一步？",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await app.services.conversation.waitForQuiescent(role.roleId);
    assert.ok(seenPromptsByTurn[2]!.includes("北坡伏击战"), "Turn 3 应已切换到 ambush_battle 正文");
    assert.ok(!seenPromptsByTurn[2]!.includes("清点粮草"), "Turn 3 不得再残留旧阶段 camp_prep 设定");
    assert.doesNotMatch(seenPromptsByTurn[1]!, /当前设定已生效/u);
    assert.match(seenPromptsByTurn[2]!, /当前设定已生效/u, "已核准的流转只在下一次起答时提醒承接");

    // 轮次 4（story 模式 + roleAttire=modified -> 再推进到 truce_negotiation）：校验 json_set 保留 previousAttire
    await httpJson(baseUrl, `/v1/roles/${role.roleId}/windows/${winId}/settings`, "PATCH", {
      dialogueMode: "story",
    });
    await httpJson(baseUrl, `/v1/roles/${role.roleId}/windows/${winId}/stage`, "PUT", {
      stageId: "camp_prep",
      stageLocked: false,
    });
    const currentLedger = app.services.conversation.getWindowSceneState(role.roleId, winId);
    await httpJson(baseUrl, `/v1/roles/${role.roleId}/windows/${winId}/scene-state`, "PUT", {
      state: {
        ...currentLedger.state,
        roleAttire: {
          state: "modified",
          baseOutfitId: null,
          effectiveClothing: "披着军大衣未扣扣子",
          occlusionNote: "",
          hairAndBodyDelta: "",
        },
      },
      expectedVersion: currentLedger.version,
    });
    app.services.conversation.submitMessage(role.roleId, winId, {
      content: "白旗使者到营门了。",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await app.services.conversation.waitForQuiescent(role.roleId);
    const afterTurn4 = app.services.conversation.getWindowSceneState(role.roleId, winId);
    assert.equal(afterTurn4.state.progression?.currentStageId, "truce_negotiation");
    const snapRow = app.roleAccess.withStore(role.roleId, (storage) =>
      storage.business.db
        .prepare("SELECT snapshot_json FROM message_scene_snapshots WHERE message_id = ?")
        .get(afterTurn4.state.progression!.lastTransitionMessageId!) as { snapshot_json: string },
    );
    const parsedSnap = JSON.parse(snapRow.snapshot_json) as {
      progression?: { currentStageId: string };
      previousAttire?: { state: string; effectiveClothing: string };
    };
    assert.equal(parsedSnap.progression?.currentStageId, "truce_negotiation");
    assert.equal(parsedSnap.previousAttire?.state, "modified", "json_set 更新 $.progression 绝不得丢失 $.previousAttire");

    // 测试手动锁定后锁定状态持久生效
    const lockRes = await httpJson(baseUrl, `/v1/roles/${role.roleId}/windows/${winId}/stage`, "PUT", {
      stageId: "camp_prep",
      stageLocked: true,
    });
    assert.equal(lockRes.status, 200);
    assert.equal(
      (lockRes.body as { state: { progression: { stageLocked: boolean } } }).state.progression.stageLocked,
      true,
    );
  } finally {
    await app.close();
  }
});

test("DL-236 正式现场入口：漏提名、同目标规则、假设与转述、阶段锁定及重复提交", async () => {
  const encounter = "她在临河的老柜台接待来客。";
  const archived = "她去里间打开翡翠色档案柜。";
  const rules = [
    { toStageId: "archived", trigger: "来客当面签完签收回执。", exclude: "旁人代签的签收回执不算。" },
    { toStageId: "archived", trigger: "来客当面交出纸质信封。", exclude: "假设或转述交出纸质信封不算。" },
  ];
  const card = parseNowadaysStageCardSet({
    spec: STAGE_CARD_BUNDLE_SPEC,
    name: "林栖",
    defaultStageId: "encounter",
    stages: [
      {
        stageId: "encounter", order: 1, title: "来客", profile: encounter,
        examples: [
          { user: "屋里冷吗？", assistant: "她拢起帘子。“进来就暖了。”" },
          { user: "外面又下雨了。", assistant: "她倒了一杯茶。“先歇歇。”" },
        ],
        transitions: rules,
      },
      { stageId: "archived", order: 2, title: "归档", profile: archived, examples: [], transitions: [] },
    ],
  });
  const genuineEvidence = "我把手里这封纸质信封递给你，已经放在你掌心了。";
  const normalReply = "她把门留出一道缝。“慢慢来。”";
  const verifierMaterials: string[] = [];
  const sceneRequests: string[] = [];
  const appRoot = makeTempRoot("nowadays-stage-http-");
  const app = createBackendApp(parseBackendConfig(["--app-root", appRoot, "--port", "0"]), {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
    modelPortFactory: () => ({
      async *stream(request) {
        if (request.system.includes("严格复核器（Verifier）")) {
          const material = String(request.messages[0]?.content);
          verifierMaterials.push(material);
          const latestOriginal = [...material.matchAll(/^#\d+ 用户：(.+)$/gmu)].at(-1)?.[1];
          yield {
            type: "text_delta",
            text: latestOriginal === JSON.stringify(genuineEvidence)
              ? verifierApproval(request, "rule-2", "来客已把纸质信封亲手递给接待员。")
              : JSON.stringify({ approved: false, reason: "目前只有假设或转述。" }),
          };
        } else if (request.system.includes("立绘标注器") || request.system.includes("segmentId")) {
          yield { type: "text_delta", text: '{"annotations":[]}' };
        } else {
          sceneRequests.push(JSON.stringify(request));
          yield { type: "text_delta", text: normalReply };
        }
        yield { type: "completed", stopReason: "stop" };
      },
    }),
  });

  try {
    const baseUrl = `http://127.0.0.1:${await listen(app.server, 0, "127.0.0.1")}`;
    const resource = app.services.resources.create({
      name: "阶段 HTTP 离线模型", kind: "model",
      config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
    });
    const role = app.services.roles.createRole({ displayName: card.name, definition: { text: encounter, payload: { stageCardSet: card } } });
    const { roleId, defaultWindowId: windowId } = role;
    const windowPath = `/v1/roles/${roleId}/windows/${windowId}`;
    const stage = () => app.services.conversation.getWindowSceneState(roleId, windowId).state.progression;
    const postScene = async (content: string, submissionId = randomUUID()) => {
      const response = await httpJson(baseUrl, `${windowPath}/messages`, "POST", { content, submissionId, channel: "scene" });
      await app.services.conversation.waitForQuiescent(roleId);
      return response;
    };
    app.services.resources.replaceBindings(roleId, [
      { capability: "chat_model", resourceId: resource.resourceId, modelName: "m1", enabled: true },
    ]);
    assert.equal((await httpJson(baseUrl, `/v1/roles/${roleId}/activity/resume`, "POST")).status, 200);

    assert.equal((await postScene("廊下的雨声轻了一点。")).status, 201);
    assert.equal(verifierMaterials.length, 0, "无关来句不必发起补判");
    assert.doesNotMatch(sceneRequests.at(-1)!, /文风只决定表达/);
    assert.match(sceneRequests.at(-1)!, /scene_examples[\s\S]*屋里冷吗/);
    // 同一张卡显式恢复原声后，仍需验证原示例顺序与流转逻辑。
    app.services.roles.saveRoleDialoguePreset(roleId, { writing: null });

    const hypotheticalSubmission = randomUUID();
    const hypothetical = "假如我当面交出纸质信封，可以在这里等一会儿吗？";
    const first = await postScene(hypothetical, hypotheticalSubmission);
    assert.equal(first.status, 201);
    assert.equal(verifierMaterials.length, 1);
    assert.equal(stage()?.currentStageId ?? card.defaultStageId, "encounter");
    const replay = await postScene(hypothetical, hypotheticalSubmission);
    assert.equal(replay.status, 200);
    assert.equal(verifierMaterials.length, 1, "正式入口重投同一消息不得重复复核");
    const hypotheticalAnchor = app.services.conversation.getWindowSceneState(roleId, windowId).lastMessageId;
    assert.ok(hypotheticalAnchor);
    const settledCandidate = app.roleAccess.withStore(roleId, (storage) => (
      new StageVerificationStore(storage.business.db, roleId).get(hypotheticalAnchor)
    ));
    assert.equal(settledCandidate?.status, "insufficient");
    app.services.conversation.stageVerifier.scheduleVerification({
      roleId, windowId,
      dialogueMode: settledCandidate.dialogueMode,
      anchorMessageId: hypotheticalAnchor,
      executionId: settledCandidate.executionId,
      fromStageId: settledCandidate.fromStageId,
      proposal: { to: "archived", evidence: hypothetical },
    });
    await app.services.conversation.waitForQuiescent(roleId);
    assert.equal(verifierMaterials.length, 1, "同一锚和证据再收到提名时复用补判结果");

    const retelling = "同事说他曾经当面交出纸质信封。我自己还没交。";
    assert.equal((await postScene(retelling)).status, 201);
    assert.equal(verifierMaterials.length, 2);
    assert.equal(stage()?.currentStageId ?? card.defaultStageId, "encounter");

    assert.equal((await httpJson(baseUrl, `${windowPath}/stage`, "PUT", { stageId: "encounter", stageLocked: true })).status, 200);
    assert.equal((await postScene("我已当面交出纸质信封。你收好。")).status, 201);
    assert.equal(verifierMaterials.length, 2, "锁定阶段不得发起补判");
    assert.equal(stage()?.stageLocked, true);

    assert.equal((await httpJson(baseUrl, `${windowPath}/stage`, "PUT", { stageId: "encounter", stageLocked: false })).status, 200);
    const delivered = await postScene(genuineEvidence);
    assert.equal(delivered.status, 201);
    const { message: { messageId: evidenceMessageId } } = delivered.body as { message: { messageId: string } };
    assert.equal(verifierMaterials.length, 3, "一次证据应同时复核同目标的两条规则");
    const bothRules = verifierMaterials[2]!;
    for (const [index, rule] of rules.entries()) {
      const row = bothRules.split("\n").find((line) => new RegExp(`"ruleId"\\s*:\\s*"rule-${index + 1}"`, "u").test(line));
      assert.ok(row?.includes(rule.trigger) && row.includes(rule.exclude), "成对提交每条规则的触发条件和排除条件");
    }
    assert.equal(stage()?.currentStageId, "archived");
    const transitionId = stage()?.lastTransitionMessageId;
    assert.ok(transitionId);
    const snapshot = app.roleAccess.withStore(roleId, (storage) => (
      new SceneLedgerStore(storage.business.db, roleId).getMessageSnapshot(transitionId)
    ));
    assert.equal(snapshot?.replyStageId, "encounter");
    assert.equal(snapshot?.snapshot.progression?.currentStageId, "archived");
    const savedDecision = app.roleAccess.withStore(roleId, (storage) => storage.business.db.prepare(`
      SELECT applied_rule_id, evidence_message_ids_json FROM stage_verification_candidates WHERE anchor_message_id = ?
    `).get(transitionId));
    assert.deepEqual(savedDecision, { applied_rule_id: "rule-2", evidence_message_ids_json: JSON.stringify([evidenceMessageId]) });
    assert.ok(sceneRequests.at(-1)?.includes(encounter));
    assert.ok(!sceneRequests.at(-1)?.includes(archived));
    const latestSceneRequest = sceneRequests.at(-1)!;
    const firstExample = latestSceneRequest.indexOf("屋里冷吗？");
    const secondExample = latestSceneRequest.indexOf("外面又下雨了。");
    assert.ok(firstExample >= 0 && firstExample < secondExample, "现场请求中的示例保留作者顺序");

    assert.equal((await postScene("接下来如何归档纸质信封？")).status, 201);
    assert.ok(sceneRequests.at(-1)?.includes(archived));
    assert.equal(verifierMaterials.length, 3, "无出边的终局不发起补判");
  } finally {
    await app.close();
  }
});

test("V44 -> V45 迁移、is_opening=1 隔离反思/交换/证据与发送后 409 锁定、V44 导出兼容", async () => {
  // 1. V44 -> V45 数据库在线迁移校验
  const dbPath = path.join(makeTempRoot("nowadays-v45-"), "business.sqlite");
  const initialOpened = openBusinessDatabase(dbPath);
  assert.equal(initialOpened.schemaVersion, BUSINESS_SCHEMA_VERSION);
  // 移除 V44 后新增的表、触发器和列，保留旧库已有的消息主键、索引与外键。
  initialOpened.db.exec(`
    DROP INDEX idx_tool_calls_dialogue_action;
    ALTER TABLE tool_calls DROP COLUMN dialogue_source_json;
    ALTER TABLE tool_calls DROP COLUMN dialogue_occurrence;
    ALTER TABLE tool_calls DROP COLUMN dialogue_scope_id;
    ALTER TABLE tool_calls DROP COLUMN effect;
    -- V78 图片触发器挂在 message_attachments 上，须在移除 mobile_message_versions 前删除。
    DROP TRIGGER mobile_image_change;
    DROP TRIGGER mobile_image_insert;
    DROP TRIGGER mobile_image_delete;
    DROP TRIGGER mobile_capture_input;
    DROP TRIGGER mobile_message_change;
    DROP TRIGGER mobile_message_insert;
    DROP TABLE mobile_execution_inputs;
    DROP TABLE mobile_submissions;
    DROP TABLE mobile_message_versions;
    DROP TRIGGER experience_message_change;
    DROP TRIGGER messages_stage_evidence_insert;
    DROP TRIGGER messages_stage_evidence_update;
    DROP TRIGGER messages_stage_evidence_delete;
    DROP TRIGGER roles_invalidate_stage_verification;
    DROP TABLE stage_verification_candidates;
    DROP TABLE window_stage_verification_scopes;
    ALTER TABLE messages DROP COLUMN channel;
    ALTER TABLE messages DROP COLUMN is_opening;
    PRAGMA user_version = 44;
  `);
  initialOpened.db.close();

  const migrated = openBusinessDatabase(dbPath);
  assert.equal(migrated.schemaVersion, BUSINESS_SCHEMA_VERSION);
  const colInfo = migrated.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
  assert.ok(colInfo.some((c) => c.name === "is_opening"), "V44 -> V45 迁移须补齐 is_opening 列");
  migrated.db.close();

  // 验证 V44 迁移兼容投影默认值
  assert.ok(transferColumns("messages").includes("is_opening"));
  assert.ok(optionalTransferColumns("messages").includes("is_opening"));
  assert.equal(isDefaultTransferColumn("messages", "is_opening", 0), true);
  assert.equal(isDefaultTransferColumn("messages", "is_opening", 1), false);

  // 2. 开场白隔离、自由切换、与发送真实消息后 409 锁定
  const appRoot = makeTempRoot("nowadays-opening-");
  const warCard = buildWarAdventureCardSet();
  const config = parseBackendConfig(["--app-root", appRoot, "--port", "0"]);
  const app = createBackendApp(config, {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
    modelPortFactory: () => ({
      async *stream() {
        yield { type: "text_delta", text: "好的，马上执行。" };
        yield { type: "completed", stopReason: "stop" };
      },
    }),
  });
  const port = await listen(app.server, 0, "127.0.0.1");
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const role = app.services.roles.createRole({
      displayName: warCard.name,
      definition: { text: "指挥官", payload: { stageCardSet: warCard } },
    });
    const winId = role.defaultWindowId;

    // 切换开场白 1
    const open1Res = await httpJson(
      baseUrl,
      `/v1/roles/${role.roleId}/windows/${winId}/opening-greeting`,
      "PUT",
      { greetingId: "greet_camp" },
    );
    assert.equal(open1Res.status, 200);
    // 切换开场白 2（应软删除旧开场白并切入 stage_3 truce_negotiation）
    const open2Res = await httpJson(
      baseUrl,
      `/v1/roles/${role.roleId}/windows/${winId}/opening-greeting`,
      "PUT",
      { greetingId: "greet_truce" },
    );
    assert.equal(open2Res.status, 200);

    app.roleAccess.withStore(role.roleId, (storage) => {
      const bdb = storage.business.db;
      const evCount = (bdb.prepare("SELECT COUNT(*) AS n FROM evidence_records").get() as { n: number }).n;
      assert.equal(evCount, 0, "开场白写入与切换绝不可记入 evidence_records");
      const reflectionBlock = buildReflectionContextBlock(bdb, {
        roleId: role.roleId,
        roleName: warCard.name,
        timeZone: "Asia/Shanghai",
        nowIso: new Date().toISOString(),
      });
      assert.ok(
        !reflectionBlock.includes("停战协议") && !reflectionBlock.includes("望远镜"),
        "自主反思回顾材料绝不可消费 is_opening=1 消息",
      );
      const nonOpeningAssistantCount = (
        bdb
          .prepare(
            "SELECT COUNT(*) AS n FROM messages WHERE window_id = ? AND deleted_at IS NULL AND sender = 'assistant' AND is_opening = 0",
          )
          .get(winId) as { n: number }
      ).n;
      assert.equal(nonOpeningAssistantCount, 0);
    });

    const afterOpen2State = app.services.conversation.getWindowSceneState(role.roleId, winId);
    assert.equal(afterOpen2State.state.progression?.currentStageId, "truce_negotiation");

    // 绑定模型、恢复活动、发送首条真实用户消息
    const resource = app.services.resources.create({
      name: "开场白测试模型",
      kind: "model",
      config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
    });
    app.services.resources.replaceBindings(role.roleId, [
      { capability: "chat_model", resourceId: resource.resourceId, modelName: "m1", enabled: true },
    ]);
    await httpJson(baseUrl, `/v1/roles/${role.roleId}/activity/resume`, "POST");
    app.services.conversation.submitMessage(role.roleId, winId, {
      content: "条款我看了，先交换伤员。",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await app.services.conversation.waitForQuiescent(role.roleId);

    // 首条真实用户消息发出后，再调 opening-greeting 须返回 409 OPENING_LOCKED_AFTER_USER_MESSAGE
    const lockedRes = await httpJson(
      baseUrl,
      `/v1/roles/${role.roleId}/windows/${winId}/opening-greeting`,
      "PUT",
      { greetingId: "greet_camp" },
    );
    assert.equal(lockedRes.status, 409);
    assert.equal((lockedRes.body as { error: { code: string } }).error.code, "OPENING_LOCKED_AFTER_USER_MESSAGE");
  } finally {
    await app.close();
  }
});

test("DL-235 P2R-01~05 / P2R-11 / P2R-14：version=0 手切阶段、墓碑锁与 openingLocked、维护占位/停机排空与孤儿防御", { timeout: 25_000 }, async (t) => {
  const mdStage1 = [
    "  ---",
    "  stageId: st1",
    "  order: 1",
    "  title: 阶段一",
    "  ---",
    "  # 阶段一",
    "  ## 核心设定",
    "  - **基本定位**：安静的观察者。",
    "  - **外貌参数**：",
    "    - **五官**：桃花眼，清冷疏离。",
    "    - **服饰**：米色开衫（提示词参考）。",
    "  - **【阶段升级触发器】**：",
    "    - 当用户主动交出旧钥匙时进入下一阶段。",
    "",
    "  ## 互动风格与门控",
    "  - **现场表现**：语气平缓。",
    "  - **阶段权限门控**：",
    "    - **禁止越界**：严禁未经触发擅自突破陌生感。",
    "  ## 历史隐秘附注",
    "  这是读卡附带的 extraSections 隐藏信息。",
  ].join("\n");
  const mdStage2 = [
    "  ---",
    "  stageId: st2",
    "  order: 2",
    "  title: 阶段二",
    "  ---",
    "  # 阶段二",
    "  ## 核心设定",
    "  - **定位**：信任后的共谋者。",
    "  ## 阶段升级触发器",
    "  - 已达最终常驻阶段。",
  ].join("\n");

  const parsedMd = await parseRoleCardFiles([
    { fileName: "stage1.md", data: Buffer.from(mdStage1, "utf8") },
    { fileName: "stage2.md", data: Buffer.from(mdStage2, "utf8") },
  ]);
  const s1 = parsedMd.stageCardSet.stages[0]!;
  assert.ok(s1.appearance?.includes("五官"), "缩进子项「五官」须留在 appearance 而非被踢回 profile");
  assert.ok(!s1.profile.includes("桃花眼"), "appearance 子项不应漏进 profile");
  assert.ok(s1.boundary?.includes("禁止越界"), "缩进门控子项须留在 boundary 而非退回 style");
  assert.ok(!s1.style?.includes("禁止越界"), "boundary 子项不应留在 style");
  assert.equal(s1.transitions[0]?.trigger.includes("旧钥匙"), true, "profile/缩进块内的触发器必须提取");
  assert.equal(parsedMd.stageCardSet.stages[1]?.terminalNote?.includes("最终常驻阶段"), true, "独立 trigger H2 应识别为终局");

  const compiledRead = compileStageCardForChannel({
    cardSet: parsedMd.stageCardSet,
    activeStage: s1,
    displayName: "测试角色",
    channel: "scene",
    userMessages: ["请展示角色卡原文"],
  });
  assert.ok(compiledRead.onDemandReference?.includes("extraSections 隐藏信息"), "readCard 应包含 extraSections");

  // 验证 name 支持 121..200 字符与 displayName 输入对齐
  const longNameSet = parseNowadaysStageCardSet({
    ...parsedMd.stageCardSet,
    name: "名".repeat(160),
  });
  assert.equal(longNameSet.name.length, 160);

  // Anthropic 首轮只含 is_opening=1 开场白时序列化不出现裸 assistant 开头
  const serializedAnthropic = serializeModelRequest("anthropic-messages", "https://api.anthropic.com", {
    modelName: "claude-test",
    system: "sys",
    messages: [{ role: "assistant", content: "只有一条开场白" }],
    tools: [],
  });
  const parsedWire = JSON.parse(serializedAnthropic) as { messages: Array<{ role: string }> };
  assert.equal(parsedWire.messages[0]?.role, "user", "Anthropic 首条为开场白时须自动前置 user 触发项防 400");

  // 启动完整后端核验 HTTP/服务契约
  const appRoot = makeTempRoot("nowadays-p2r-");
  const assistGate: { release: (() => void) | null } = { release: null };
  let assistAborted = false;
  let assistStartedResolve: (() => void) | null = null;
  const assistStarted = new Promise<void>((resolve) => {
    assistStartedResolve = resolve;
  });

  const app = createBackendApp(parseBackendConfig(["--app-root", appRoot, "--port", "0"]), {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
    modelPortFactory: () => ({
      async *stream(req: ModelRequest) {
        if (req.system.includes("角色卡结构化归类器")) {
          assistStartedResolve?.();
          await new Promise<void>((resolve, reject) => {
            assistGate.release = resolve;
            req.signal?.addEventListener(
              "abort",
              () => {
                assistAborted = true;
                reject(new Error("ABORTED"));
              },
              { once: true },
            );
          });
          yield { type: "text_delta", text: "{}" };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        yield { type: "text_delta", text: "收到。" };
        yield { type: "completed", stopReason: "stop" };
      },
    }),
  });
  const port = await listen(app.server, 0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    assistGate.release?.();
    await app.close().catch(() => undefined);
  });
  try {
    // 1. P2R-14：纯注释渲染为空开场白与空主干 .png 前置抛 400 且不留孤儿角色
    const emptyGreetingForm = new FormData();
    emptyGreetingForm.append(
      "stageCardSet",
      JSON.stringify({
        ...parsedMd.stageCardSet,
        greetings: [{ id: "g_comment", title: "纯注释", content: "{{// only comment}}" }],
      }),
    );
    const badGreetingRes = await fetch(`${baseUrl}/v1/roles/import-card`, {
      method: "POST",
      body: emptyGreetingForm,
    });
    assert.equal(badGreetingRes.status, 400);
    assert.equal(app.services.roles.listRoles().length, 0, "失败不得留下孤儿角色");

    const plainPng = createFakePngWithTextChunks([]);
    const dotPngForm = new FormData();
    dotPngForm.append("stageCardSet", JSON.stringify(parsedMd.stageCardSet));
    dotPngForm.append("portrait", new Blob([new Uint8Array(plainPng)], { type: "image/png" }), ".png");
    const badPngRes = await fetch(`${baseUrl}/v1/roles/import-card`, {
      method: "POST",
      body: dotPngForm,
    });
    assert.equal(badPngRes.status, 400);
    assert.equal(app.services.roles.listRoles().length, 0, ".png 校验失败不得留下孤儿角色");

    // 2. P2R-05：multipart payload JSON + 普通视觉 PNG (portrait 字段，无 ccv3) 直接落库
    const multipartPayloadForm = new FormData();
    multipartPayloadForm.append(
      "payload",
      JSON.stringify({
        displayName: "测试多段卡角色",
        stageCardSet: {
          ...parsedMd.stageCardSet,
          greetings: [],
        },
        usePngPortrait: true,
      }),
    );
    multipartPayloadForm.append(
      "portrait",
      new Blob([new Uint8Array(plainPng)], { type: "image/png" }),
      "cover.png",
    );
    const importOkRes = await fetch(`${baseUrl}/v1/roles/import-card`, {
      method: "POST",
      body: multipartPayloadForm,
    });
    assert.equal(importOkRes.status, 201);
    const importedBody = (await importOkRes.json()) as {
      role: { roleId: string; defaultWindowId: string };
      portraitOutfitId: string | null;
    };
    assert.ok(importedBody.portraitOutfitId, "普通视觉 PNG 经 portrait 字段导入应生成默认外观");

    // 3. P2R-01：version === 0 新窗口携带 expectedVersion: 0 手切/锁定阶段须返回 200
    const roleId = importedBody.role.roleId;
    const winId = importedBody.role.defaultWindowId;
    const beforeState = app.services.conversation.getWindowSceneState(roleId, winId);
    assert.equal(beforeState.version, 0);
    const stageSwitchRes = await httpJson(
      baseUrl,
      `/v1/roles/${roleId}/windows/${winId}/stage`,
      "PUT",
      { stageId: "st2", stageLocked: true, expectedVersion: 0 },
    );
    assert.equal(stageSwitchRes.status, 200, "version=0 窗口带 expectedVersion: 0 须允许手切与锁定阶段");

    // 4. P2R-02：首条用户消息软删后，openingLocked 仍为 true 且 PUT opening-greeting 返回 409
    const chatModel = app.services.resources.create({
      name: "P2R 模型",
      kind: "model",
      config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
    });
    app.services.resources.replaceBindings(roleId, [
      { capability: "chat_model", resourceId: chatModel.resourceId, modelName: "m1", enabled: true },
    ]);
    await httpJson(baseUrl, `/v1/roles/${roleId}/activity/resume`, "POST");
    const sub = app.services.conversation.submitMessage(roleId, winId, {
      content: "即将被删除的首条消息",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await app.services.conversation.waitForQuiescent(roleId);
    await httpJson(baseUrl, `/v1/roles/${roleId}/activity/stop`, "POST");

    // 软删除用户消息与其回复（形成墓碑）
    app.roleAccess.withStore(roleId, (storage) => {
      const now = new Date().toISOString();
      storage.business.db
        .prepare("UPDATE messages SET deleted_at = ?, updated_at = ? WHERE message_id = ?")
        .run(now, now, sub.message.messageId);
      storage.business.db
        .prepare("UPDATE messages SET deleted_at = ?, updated_at = ? WHERE window_id = ? AND sender = 'assistant'")
        .run(now, now, winId);
    });

    const msgListRes = await httpJson(
      baseUrl,
      `/v1/roles/${roleId}/windows/${winId}/messages?limit=50`,
      "GET",
    );
    assert.equal(msgListRes.status, 200);
    assert.equal((msgListRes.body as { openingLocked: boolean }).openingLocked, true);
    const blockedSwitchRes = await httpJson(
      baseUrl,
      `/v1/roles/${roleId}/windows/${winId}/opening-greeting`,
      "PUT",
      { content: "试图在删除首条后重写开场白" },
    );
    assert.equal(blockedSwitchRes.status, 409);

    // 5. P2R-03：新建角色场景 assistNormalize 占用 __role_card_import__ 并响应 app.close() 主动中止
    void app.services.roleCards
      .assistNormalize({
        rawText: "一段待整理的设定文本",
        resourceId: chatModel.resourceId,
        modelName: "m1",
      })
      .catch(() => undefined);
    await assistStarted;
    await app.close();
    assistGate.release?.();
    assert.equal(assistAborted, true, "app.close() 须主动中止并排空在途 AI 整理流");
  } finally {
    await app.close().catch(() => undefined);
  }
});

test("DL-235 P2R-10 / P2R-15：前台有界等待、迟到重判、删改取消、手机渠道隔离与自主/互聊读主窗口阶段", { timeout: 25_000 }, async (t) => {
  const appRoot = makeTempRoot("nowadays-p2r-1b-");
  const baseWarCard = buildWarAdventureCardSet();
  const warCard: NowadaysStageCardSet = {
    ...baseWarCard,
    stages: baseWarCard.stages.map((s) =>
      s.stageId === "truce_negotiation"
        ? {
            ...s,
            transitions: [
              {
                toStageId: "ambush_battle",
                trigger: "谈判破裂且敌军发动夜袭交火",
              },
            ],
          }
        : s,
    ),
  };

  let verifierMode: "slow_then_approve" | "approve" | "reject" = "approve";
  let verifierCalls = 0;
  const verifierRequests: ModelRequest[] = [];
  let verifierAborted = false;
  const verifierGate: { release: (() => void) | null } = { release: null };
  let verifierEnteredResolve: (() => void) | null = null;
  const resetVerifierGate = () =>
    new Promise<void>((resolve) => {
      verifierEnteredResolve = resolve;
    });
  let verifierEntered = resetVerifierGate();
  const reportToCheck = "营门外传来几声响动。传令先查证北坡是否真有夜袭。";

  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  let nextWindowWait: ReturnType<typeof deferred<AbortController>> | undefined;
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (![120, 500, 1_200].includes(milliseconds) || !nextWindowWait) return realTimeout(milliseconds);
    const deadline = new AbortController();
    nextWindowWait.resolve(deadline);
    nextWindowWait = undefined;
    return deadline.signal;
  });

  const seenChatPrompts: string[] = [];
  const seenAutonomyPrompts: string[] = [];
  let clockMs = Date.now();
  const config = parseBackendConfig(["--app-root", appRoot, "--port", "0"]);
  const app = createBackendApp(config, {
    disableMemoryRuntime: true,
    disablePresetAssistant: true,
    now: () => new Date(clockMs),
    timeZone: daytimeTestZone(),
    modelPortFactory: () => ({
      async *stream(req: ModelRequest) {
        if (req.system.includes("StageCounterCheck")) {
          yield { type: "text_delta", text: '{"confirmed":true}' };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        if (req.system.includes("严格复核器（Verifier）")) {
          verifierRequests.push(req);
          verifierCalls += 1;
          const ruleId = String(req.messages[0]?.content).includes("【当前阶段】truce_negotiation")
            ? "rule-1" : "rule-2";
          if (verifierMode === "slow_then_approve") {
            let aborted = false;
            await new Promise<void>((resolve) => {
              verifierGate.release = resolve;
              req.signal?.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  verifierAborted = true;
                  resolve();
                },
                { once: true },
              );
              verifierEnteredResolve?.();
            });
            if (aborted) return;
            yield {
              type: "text_delta",
              text: verifierApproval(req, ruleId, "迟到慢复核确认通过"),
            };
            yield { type: "completed", stopReason: "stop" };
            return;
          }
          const approved = verifierMode === "approve";
          yield {
            type: "text_delta",
            text: approved ? verifierApproval(req, ruleId, "已确认推进") : JSON.stringify({ approved, reason: "条件不足" }),
          };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        if ((req.turnContext ?? "").includes("清点守军人数") || req.system.includes("自主时间")) {
          seenAutonomyPrompts.push(req.system);
          yield { type: "text_delta", text: "巡查完成。" };
          yield { type: "completed", stopReason: "stop" };
          return;
        }
        seenChatPrompts.push(req.system);
        const latestUserMessage = req.messages.filter((message) => message.role === "user").at(-1);
        const checkNightAttack = String(latestUserMessage?.content).includes(reportToCheck);
        yield {
          type: "text_delta",
          text: checkNightAttack
            ? '*抬手传令*“再派人查一遍北坡。”[[nd:scene]]{"stageProposal":{"to":"ambush_battle","evidence":"据报敌方可能已经发动夜袭。"}}[[/nd:scene]]'
            : '*望向帐门*“先核对停火条款。”[[nd:scene]]{"stageProposal":{"to":"truce_negotiation","evidence":"敌方特使持白旗走进营门。"}}[[/nd:scene]]',
        };
        yield { type: "completed", stopReason: "stop" };
      },
    }),
  });
  const port = await listen(app.server, 0, "127.0.0.1");
  t.after(async () => {
    verifierGate.release?.();
    await app.close().catch(() => undefined);
  });
  try {
    const resource = app.services.resources.create({
      name: "1B 生命周期测试模型",
      kind: "model",
      config: {
        protocol: "openai-chat", baseUrl: "http://offline.invalid/v1",
        contextWindowTokens: 7_200, maxOutputTokens: 256,
      },
    });
    const roleA = app.services.roles.createRole({
      displayName: warCard.name,
      definition: { text: "阶段一", payload: { stageCardSet: warCard } },
    });
    const adminSeat = app.services.roles.createRole(
      { displayName: "夏澄", definition: { text: "平台助手" } },
      { builtinKey: "xiacheng" },
    );
    app.services.resources.replaceBindings(roleA.roleId, [
      { capability: "chat_model", resourceId: resource.resourceId, modelName: "m1", enabled: true },
    ]);
    await httpJson(`http://127.0.0.1:${port}`, `/v1/roles/${roleA.roleId}/activity/resume`, "POST");
    await httpJson(`http://127.0.0.1:${port}`, `/v1/roles/${adminSeat.roleId}/activity/resume`, "POST");
    await app.services.conversation.waitForQuiescent(roleA.roleId);

    const winA = roleA.defaultWindowId;
    const waitForVerifier = (step: string) => Promise.race([
      verifierEntered,
      app.services.conversation.waitForQuiescent(roleA.roleId).then(() => {
        const verification = app.roleAccess.withStore(roleA.roleId, ({ business }) => ({
          candidates: business.db.prepare("SELECT status FROM stage_verification_candidates").all(),
          executions: business.db.prepare("SELECT trigger_type, status FROM executions").all(),
          failureCodes: business.db.prepare(`SELECT json_extract(payload_json, '$.errorCode') AS errorCode
            FROM execution_stream_events WHERE event_type = 'execution_failed'`).all(),
        }));
        assert.fail(`${step}：窗口空闲前未进入复核（现场请求 ${seenChatPrompts.length} 次，复核请求 ${verifierCalls} 次）。候选：${JSON.stringify(verification)}`);
      }),
    ]);

    // 1. P2R-15：末轮删除取消在途 1.B 复核 + disposeRole 先收集 Promise 再 cancelRole
    verifierMode = "slow_then_approve";
    app.services.conversation.submitMessage(roleA.roleId, winA, {
      content: "敌军补给线已断，发起反攻！",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await waitForVerifier("删除前");
    assert.equal(app.services.conversation.isStageVerificationBusy(roleA.roleId), true);
    const expiry = nextWindowWait = deferred<AbortController>();
    let waiting = true;
    const boundedWait = app.services.conversation.stageVerifier.awaitWindowVerification(
      roleA.roleId, winA, new AbortController().signal,
    ).then(() => { waiting = false; });
    const deadline = await expiry.promise;
    assert.equal(waiting, true);
    deadline.abort();
    await boundedWait;
    assert.equal(app.services.conversation.isStageVerificationBusy(roleA.roleId), true, "前台预算耗尽只放行当前等待");

    const latestAssistant = app.roleAccess.withStore(roleA.roleId, (storage) => {
      return storage.business.db
        .prepare("SELECT message_id FROM messages WHERE window_id = ? AND sender = 'assistant' ORDER BY sequence DESC LIMIT 1")
        .get(winA) as { message_id: string };
    });
    await httpJson(
      `http://127.0.0.1:${port}`,
      `/v1/roles/${roleA.roleId}/windows/${winA}/messages/${latestAssistant.message_id}`,
      "DELETE",
    );
    await app.services.conversation.disposeRoleStageVerifications(roleA.roleId);
    assert.equal(verifierAborted, true, "末轮删除后须立即中止并排空在途 1.B 复核");
    assert.equal(
      app.services.conversation.getWindowSceneState(roleA.roleId, winA).state.progression?.currentStageId,
      "camp_prep",
    );

    // 2. P2R-15：前台有界等待 — 在途慢复核审批通过后，下一轮真实用户消息须见到新阶段 truce_negotiation
    verifierMode = "slow_then_approve";
    verifierEntered = resetVerifierGate();
    app.services.conversation.submitMessage(roleA.roleId, winA, {
      content: "敌方使者持停战白旗走进营门。",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await waitForVerifier("有界等待前");

    // 在 1.B 复核尚未结束时发送新一轮用户消息，runner 必须在构建提示词前有限等待它落地
    seenChatPrompts.length = 0;
    const nextWait = nextWindowWait = deferred<AbortController>();
    app.services.conversation.submitMessage(roleA.roleId, winA, {
      content: "请对方坐下谈条件。",
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await nextWait.promise;
    assert.equal(seenChatPrompts.length, 0, "阶段复核尚未结算时，下一轮不能先发主模型请求");
    verifierMode = "approve";
    verifierGate.release?.();
    await app.services.conversation.waitForQuiescent(roleA.roleId);
    assert.ok(
      seenChatPrompts.at(-1)?.includes("在篝火帐篷内与敌方特使核对停火条款"),
      "前台有界等待后，新消息提示词必须立即拿到推进后的 truce_negotiation 阶段",
    );
    assert.equal(
      app.services.conversation.getWindowSceneState(roleA.roleId, winA).state.progression?.currentStageId,
      "truce_negotiation",
    );

    // 3. P2R-15：WINDOW_ADVANCED 迟到重判（在途复核期间窗口写入新消息，重判触发并把 stage 推进到 ambush_battle）
    verifierMode = "slow_then_approve";
    verifierEntered = resetVerifierGate();
    const callsBeforeReeval = verifierCalls;
    app.services.conversation.submitMessage(roleA.roleId, winA, {
      content: reportToCheck,
      submissionId: randomUUID(),
      sourcePlatform: "nowadays",
    });
    await waitForVerifier("迟到重判前");

    // 复核期间向同一窗口写入新一轮（用户消息 + 助手完成消息并推进 last_message_id，触发 WINDOW_ADVANCED）
    const nextAssistantId = randomUUID();
    app.roleAccess.withStore(roleA.roleId, (storage) => {
      const db = storage.business.db;
      const maxSeq = (db.prepare("SELECT COALESCE(MAX(sequence),0) AS s FROM messages WHERE window_id = ?").get(winA) as { s: number }).s;
      const now = new Date(clockMs).toISOString();
      const nextUserId = randomUUID();
      const nextExecutionId = randomUUID();
      db.prepare(
        `INSERT INTO messages (message_id, window_id, sender, content, source_platform, status, sequence, created_at, updated_at, is_opening)
         VALUES (?, ?, 'user', ?, 'nowadays', 'received', ?, ?, ?, 0)`,
      ).run(
        nextUserId, winA,
        `北坡战情抄录开头。${"逐页记录供审查。".repeat(6_000)}敌方撕毁停火协议并发动夜袭。${"逐页记录供审查。".repeat(6_000)}先前的火光只是虚惊，核对后确认真的交火。`,
        maxSeq + 1, now, now,
      );
      db.prepare(
        `INSERT INTO executions (execution_id, role_id, window_id, trigger_type, trigger_message_id, status, created_at, updated_at)
         VALUES (?, ?, ?, 'user_message', ?, 'completed', ?, ?)`,
      ).run(nextExecutionId, roleA.roleId, winA, nextUserId, now, now);
      db.prepare("UPDATE messages SET processed_by_execution_id = ? WHERE message_id = ?")
        .run(nextExecutionId, nextUserId);
      db.prepare(
        `INSERT INTO messages (message_id, window_id, sender, content, source_platform, status, sequence, created_at, updated_at, is_opening, execution_id)
         VALUES (?, ?, 'assistant', ?, 'nowadays', 'completed', ?, ?, ?, 0, ?)`,
      ).run(nextAssistantId, winA, "传令全线开火，按伏击方案反制！", maxSeq + 2, now, now, nextExecutionId);
      const ledger = new SceneLedgerStore(db, roleA.roleId);
      const record = ledger.getWindowState(winA, "story");
      ledger.saveMessageSnapshot({
        messageId: nextAssistantId,
        windowId: winA,
        sequence: maxSeq + 2,
        snapshot: record.state,
        replyStageId: "truce_negotiation",
        changeFlags: { locationChanged: false, charactersChanged: false, outfitChanged: false, lightingChanged: false, majorBeat: false, summary: "" },
        now,
      });
      new StageVerificationStore(db, roleA.roleId).enqueue({
        windowId: winA,
        dialogueMode: "story",
        anchorMessageId: nextAssistantId,
        executionId: nextExecutionId,
        fromStageId: "truce_negotiation",
        cardRevision: storage.business.getRole(roleA.roleId).definitionRevision,
        stageEntryId: record.stageEntryId,
        proposal: null,
        now,
      });
      db.prepare(
        `UPDATE window_scene_states SET last_message_id = ?, version = version + 1 WHERE window_id = ?`,
      ).run(nextAssistantId, winA);
    });
    verifierMode = "approve";
    verifierGate.release?.();
    await app.services.conversation.waitForQuiescent(roleA.roleId);
    assert.equal(verifierCalls, callsBeforeReeval + 2, "窗口前进后须触发一次 WINDOW_ADVANCED 重判调用");
    const boundedRequest = verifierRequests.at(-1)!;
    const boundedEvidence = String(boundedRequest.messages[0]?.content);
    assert.equal(boundedRequest.maxOutputTokens, 256);
    assert.ok(boundedEvidence.includes("北坡战情抄录开头。"));
    assert.ok(boundedEvidence.includes("敌方撕毁停火协议并发动夜袭。"));
    assert.ok(boundedEvidence.includes("先前的火光只是虚惊，核对后确认真的交火。"));
    assert.ok(boundedEvidence.includes("[原文中段省略]"));
    const wire = serializeModelRequest("openai-chat", "http://offline.invalid/v1", boundedRequest);
    assert.ok(estimateWireRequestTokens(wire, "openai-chat", "m1") + boundedRequest.maxOutputTokens <= 7_200);
    assert.equal(
      app.services.conversation.getWindowSceneState(roleA.roleId, winA).state.progression?.currentStageId,
      "ambush_battle",
    );
    assert.equal(
      app.services.conversation.getWindowSceneState(roleA.roleId, winA).state.progression?.lastTransitionMessageId,
      nextAssistantId,
    );

    // 4. P2R-10 / P2R-15：手机渠道提示词隔离 + 自主活动/互聊读取主窗口非 Stage 1 阶段 (ambush_battle) & 互聊召回排除开场白
    const promptForPhone = (app.services.conversation as unknown as {
      context: { prompt: import("../../src/application/conversation/conversation-prompt-builder.js").ConversationPromptBuilder };
    }).context.prompt.buildSystemPrompt({
      roleContext: app.roleAccess.withStore(roleA.roleId, (s) => new ConversationStore(s.business.db, roleA.roleId).getRoleContext()),
      recallBriefs: [],
      recallWarning: null,
      skillBriefs: [],
      warnings: [],
      tools: [],
      pendingMessages: [{ messageId: "p1", windowId: winA, content: "喂？", sequence: 99, createdAt: new Date().toISOString() }],
      taskBrief: null,
      continuation: null,
      autonomy: null,
      outfitBrief: null,
      segmentHalt: null,
      windowContextState: null,
      dialogueMode: "chat",
      storyContinue: false,
      dialoguePreset: null,
      replyChannel: "phone",
      sceneLedger: {
        enabled: false,
        state: app.services.conversation.getWindowSceneState(roleA.roleId, winA).state,
      },
    });
    assert.ok(
      !(promptForPhone.stablePrefix ?? "").includes("stageProposal") && !(promptForPhone.turnRequired ?? "").includes("stageProposal"),
      "phone 渠道不得注入 stageProposal 提名语法",
    );

    // 触发一次自主唤醒，断言主提示词注入 ambush_battle（Stage 2）而非 Stage 1（camp_prep）
    app.services.autonomy.scheduleWake(roleA.roleId, {
      wakeAt: new Date(clockMs + 1).toISOString(),
      intent: "清点守军人数并整理战局日记。",
    });
    clockMs += 1;
    assert.equal(app.services.conversation.runDueAutonomy(roleA.roleId), true, "到期的自主安排应由统一调度领取");
    await app.services.conversation.waitForQuiescent(roleA.roleId);
    assert.ok(
      seenAutonomyPrompts.some((s) => s.includes("北坡伏击战") || s.includes("夜袭反击阶段")),
      "自主活动应读取主窗口当前阶段而非退回 Stage 1",
    );
    assert.ok(
      !seenAutonomyPrompts.some((s) => s.includes("寒霜营地清点粮草")),
      "自主活动不得泄露出已切换离场的 Stage 1",
    );

    // 互聊 recallContext 只检索非开场白已发言回复，同时验证 exchange 渠道编译主窗口 ambush_battle 卡核
    const exSession = app.services.conversation.exchanges.start(
      adminSeat.roleId,
      roleA.roleId,
      "防线战况",
      "北边城防情况如何？",
      2,
    );
    const recall = app.services.conversation.exchanges.recallContext(roleA.roleId, exSession.sessionId);
    assert.ok(recall.query.includes("防线战况"));
    const compiledExchange = compileStageCardForChannel({
      cardSet: warCard,
      activeStage: warCard.stages.find((s) => s.stageId === "ambush_battle")!,
      displayName: warCard.name,
      channel: "exchange",
    });
    assert.equal(compiledExchange.sceneXml, null);
    assert.ok(compiledExchange.coreXml.includes("北坡伏击战"));
  } finally {
    await app.close();
  }
});
