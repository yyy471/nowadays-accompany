import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { FixedSceneImagePlanner } from "../../src/scene/fixed-planner.js";
import { createFixtureWithModel, ScriptedChatModel } from "../fixtures/conversation-fixture.js";
import { configFetch } from "../fixtures/config-write.js";
import { api, start } from "../fixtures/fixture-http.js";

// 读图使用角色的对话模型，无需启动 ComfyUI 工作流。
test("角色从立绘或上传图片提取外貌、服装与画风，可重试且不自动改写配置", async () => {
  const pngA = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 80, b: 80 } },
  })
    .png()
    .toBuffer();
  const pngB = await sharp({
    create: { width: 24, height: 24, channels: 3, background: { r: 60, g: 120, b: 220 } },
  })
    .png()
    .toBuffer();
  const pngUpload = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 40, g: 180, b: 90 } },
  })
    .png()
    .toBuffer();

  const chatModel = new ScriptedChatModel([
    [
      { type: "text_delta", text: "基础锚点提示词：银灰长发，琥珀色眼瞳，二次元厚涂" },
      { type: "completed", stopReason: "stop" },
    ],
    [
      { type: "text_delta", text: "```text\n银灰高马尾长发，温暖琥珀瞳色，细腻二次元厚涂\n```" },
      { type: "completed", stopReason: "stop" },
    ],
    [
      { type: "text_delta", text: "米色长款风衣，深色直筒长裤，棕色短靴" },
      { type: "completed", stopReason: "stop" },
    ],
    [
      { type: "text_delta", text: "红色羊绒披肩，白色荷叶领衬衫，黑色百褶长裙" },
      { type: "completed", stopReason: "stop" },
    ],
    [{ type: "text_delta", text: "银灰短发，琥珀眼睛\n【画风】水彩纸纹，透明色层" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: "细线，平涂" }, { type: "completed", stopReason: "stop" }],
    [{ type: "text_delta", text: "没有按约定分开" }, { type: "completed", stopReason: "stop" }],
  ]);

  const fixture = createFixtureWithModel(chatModel, {
    sceneImagePlanner: new FixedSceneImagePlanner(),
  });
  try {
    const base = await start(fixture);
    const roleId = fixture.roleId;
    const endpoint = `/v1/roles/${roleId}/scene-image/anchor-prompts`;

    // 1. 尚无可用锚点图时明确返回 SCENE_IMAGE_ANCHOR_IMAGE_REQUIRED。
    const noImg = await api(base, "POST", endpoint, { target: "base" });
    assert.equal(noImg.status, 400);
    assert.equal(
      (noImg.body.error as { code: string }).code,
      "SCENE_IMAGE_ANCHOR_IMAGE_REQUIRED",
    );

    // 2. 导入两套服饰，并把第二套设为当前穿搭，验证基础锚点优先使用当前服饰立绘。
    const outfitDaily = await fixture.app.services.appearance.importOutfit(roleId, {
      name: "日常",
      home: { fileName: "daily.png", data: pngA },
    });
    const outfitCoat = await fixture.app.services.appearance.importOutfit(roleId, {
      name: "秋日风衣",
      description: "外出用长风衣",
      sprites: [{ fileName: "coat-sprite.png", data: pngB }],
    });
    fixture.app.services.roles.setState(roleId, {
      state: { outfitId: outfitCoat.outfitId },
    });
    // outfitDaily 有 home 而 outfitCoat 只有 sprite，因此基础锚点优先取有 home 立绘的服饰。
    // 再给当前服饰补一张 home 立绘后应切到当前服饰。
    await fixture.app.services.appearance.replaceHome(roleId, outfitCoat.outfitId, {
      fileName: "coat-home.png",
      data: pngB,
    });

    const firstBase = await api(base, "POST", endpoint, { target: "base" });
    assert.equal(firstBase.status, 200);
    assert.equal(firstBase.body.target, "base");
    assert.equal(firstBase.body.prompt, "银灰长发，琥珀色眼瞳，二次元厚涂");
    assert.deepEqual(firstBase.body.source, {
      kind: "outfit_asset",
      fileName: "coat-home.png",
      outfitId: outfitCoat.outfitId,
      outfitName: "秋日风衣",
    });
    assert.equal(
      chatModel.requests[0]?.messages[0]?.role === "user"
        ? chatModel.requests[0].messages[0].images?.[0]?.dataBase64
        : undefined,
      pngB.toString("base64"),
    );

    // 3. 再次调用传入 previousPrompt 触发重新生成，不写入持久配置。
    const regenBase = await api(base, "POST", endpoint, {
      target: "base",
      previousPrompt: String(firstBase.body.prompt),
    });
    assert.equal(regenBase.status, 200);
    assert.equal(
      regenBase.body.prompt,
      "银灰高马尾长发，温暖琥珀瞳色，细腻二次元厚涂",
    );
    assert.ok(
      chatModel.requests[1]?.messages[0]?.role === "user" &&
        chatModel.requests[1].messages[0].content.includes("银灰长发，琥珀色眼瞳"),
    );

    // 4. 指定服饰生成服饰锚点提示词，支持仅包含立绘（回退 sprite）的服饰；不存在服饰返回 404。
    const missingOutfit = await api(base, "POST", endpoint, {
      target: "outfit",
      outfitId: "nonexistent-outfit-id",
    });
    assert.equal(missingOutfit.status, 404);
    assert.equal(
      (missingOutfit.body.error as { code: string }).code,
      "OUTFIT_NOT_FOUND",
    );

    const outfitOnlySprite = await fixture.app.services.appearance.importOutfit(
      roleId,
      {
        name: "备用立绘",
        sprites: [{ fileName: "alt.png", data: pngA }],
      },
    );
    const outfitPrompt = await api(base, "POST", endpoint, {
      target: "outfit",
      outfitId: outfitOnlySprite.outfitId,
    });
    assert.equal(outfitPrompt.status, 200);
    assert.equal(outfitPrompt.body.outfitId, outfitOnlySprite.outfitId);
    assert.equal(outfitPrompt.body.prompt, "米色长款风衣，深色直筒长裤，棕色短靴");
    assert.equal(
      (outfitPrompt.body.source as { fileName: string }).fileName,
      "alt.png",
    );

    // 5. 手动上传一张临时参考图生成，不改衣柜内容也不改已保存的生图配置。
    const form = new FormData();
    form.append(
      "payload",
      JSON.stringify({ target: "outfit", outfitId: outfitDaily.outfitId }),
    );
    form.append(
      "image",
      new Blob([new Uint8Array(pngUpload)], { type: "image/png" }),
      "manual-ref.png",
    );
    const uploadRes = await fetch(`${base}${endpoint}`, {
      method: "POST",
      body: form,
    });
    assert.equal(uploadRes.status, 200);
    const uploadBody = (await uploadRes.json()) as {
      prompt: string;
      source: { kind: string; fileName: string; outfitId: string | null };
    };
    assert.equal(uploadBody.prompt, "红色羊绒披肩，白色荷叶领衬衫，黑色百褶长裙");
    assert.equal(uploadBody.source.kind, "uploaded");
    assert.equal(uploadBody.source.fileName, "manual-ref.png");
    assert.equal(
      chatModel.requests[3]?.messages[0]?.role === "user"
        ? chatModel.requests[3].messages[0].images?.[0]?.dataBase64
        : undefined,
      pngUpload.toString("base64"),
    );

    const pair = await api(base, "POST", endpoint, { target: "base-style" });
    assert.equal(pair.status, 200);
    assert.equal(pair.body.prompt, "银灰短发，琥珀眼睛");
    assert.equal(pair.body.style, "水彩纸纹，透明色层");
    assert.equal(chatModel.requests.length, 5, "两项共用一次看图");
    const art = await api(base, "POST", endpoint, { target: "style" });
    assert.equal(art.body.prompt, "细线，平涂");
    assert.match(chatModel.requests.at(-1)!.system!, /排除具体身份/);
    assert.notEqual((await api(base, "POST", endpoint, { target: "base-style" })).status, 200);

    // 6. 校验未配置对话模型时明确提示 SCENE_IMAGE_CHAT_MODEL_REQUIRED。
    const cleared = await configFetch(`${base}/v1/roles/${roleId}/bindings`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ bindings: [] }),
    });
    assert.ok(cleared.ok);
    const missingChat = await api(base, "POST", endpoint, { target: "base" });
    assert.equal(missingChat.status, 409);
    assert.equal(
      (missingChat.body.error as { code: string }).code,
      "SCENE_IMAGE_CHAT_MODEL_REQUIRED",
    );

    // 7. 读取角色生图配置仍为空：生成锚点提示词仅更新前端草稿，不直接落库。
    const savedAfter = await api(base, "GET", `/v1/roles/${roleId}/scene-image`);
    assert.equal(savedAfter.status, 200);
    assert.equal(savedAfter.body.configured, false);
    assert.equal(savedAfter.body.settings, null);
  } finally {
    await fixture.close();
  }
});
