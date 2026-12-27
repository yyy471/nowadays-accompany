import { scriptedProof } from "./stage-proof.js";
import http from "node:http";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { createLegacyRole } from "./legacy-role-fixture.js";
import { listen } from "../../src/bootstrap/app.js";
import { createRoomFixture } from "./room-fixture.js";
import { deferred } from "./conversation-fixture.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
const actorTail = deferred<void>(), imageReturn = deferred<void>();
const images = new FakeSceneImageGenerator();
let drawings = 0;
let actors=0;
let phoneMessages = 0;
let direction = "{}";
const f=createRoomFixture({async *stream(req){
  if (req.system.includes("你是群聊导演")) yield { type: "text_delta", text: direction };
  else if (req.system.includes("私人记忆判断")) yield { type: "text_delta", text: '{"mode":"skip"}' };
  else if (!req.system.includes("【群聊现场】") && !req.system.includes("【手机群聊】") && !req.system.includes("严格复核器"))
    yield { type: "text_delta", text: "好，我记下了。" };
  else if (req.system.includes("严格复核器")) {
    const main = req.system.includes("独立复核群聊证据");
    const sequence = main ? JSON.parse(String(req.messages[0]!.content)).evidence[0].sequence : 0;
    yield { type: "text_delta", text: JSON.stringify(main ? scriptedProof(req.messages[0]!.content, [sequence]) : { approved: false }) };
  }
  else if (req.system.includes("【手机群聊】")) {
    const messages = ["我把站牌发群里了。\n在雨棚下等哦。", "还是以前等校车的地方？", "对，蓝色雨棚。连长椅都还在。", "看见你了！我在便利店门口。", "等我两分钟，给你们带杯热茶。"];
    yield { type: "text_delta", text: messages[phoneMessages++ % messages.length]! };
  }
  else if (actors++ === 0) {
    yield { type: "text_delta", text: '[[nd:sprite=微笑;voice=严肃]]“听见了。”[[nd:outfit=雨衣]][[nd:sprite=微笑]]“换好雨衣。' };
    await actorTail.promise;
    yield { type: "text_delta", text: "我们在这里等下一班车".repeat(12) + "”" };
  } else {
    yield { type: "text_delta", text: '[[nd:sprite=微笑;voice=严肃]]“听见了。”\n店员：「车到了。」\n她看着写着“打烊”的招牌。\n“我们在这里等下一班车。”\n“快到了。”' };
  }
  yield {type:"completed",stopReason:"stop"};
}},true, { async generate(input) {
  if (++drawings === 2) await imageReturn.promise;
  return images.generate(input);
} });
let delayedSprite="",coatHome="";
// 窗口测试会在两句之间操作多个弹窗。测试音轨须覆盖交互过程，才能验证新语音开始后旧语音才停。
const wave = Buffer.alloc(44 + 16000 * 2 * 15);
wave.write("RIFF");
wave.writeUInt32LE(wave.length - 8, 4);
wave.write("WAVEfmt ", 8);
wave.writeUInt32LE(16, 16);
wave.writeUInt16LE(1, 20);
wave.writeUInt16LE(1, 22);
wave.writeUInt32LE(16000, 24);
wave.writeUInt32LE(32000, 28);
wave.writeUInt16LE(2, 32);
wave.writeUInt16LE(16, 34);
wave.write("data", 36);
wave.writeUInt32LE(wave.length - 44, 40);
const speech = http.createServer(async (req, res) => {
  for await (const chunk of req) {
    void chunk;
  }
  const audio = Buffer.from(wave);
  audio[44] = req.url?.includes(f.secondId) ? 2 : 1;
  res.writeHead(200, { "content-type": "audio/wav" });
  res.end(audio);
});
try {
  const ttsPort = await listen(speech, 0, "127.0.0.1");
  const people = [f.roleId, f.secondId, ...["小雨", "远山"].map(displayName => {
      const role = createLegacyRole(f.app, { displayName, definition: { text: displayName } });
      f.app.services.activity.resume(role.roleId);
      return role.roleId;
    })];
  direction = JSON.stringify({nextSpeakerRoleId: f.roleId, addressedTo: [people[3]]});
  f.app.services.roles.updateDefinition(f.roleId, { definition: { text: "你是阿澄。", payload: { stageCardSet: {
    spec: "nowadays.stage-card-bundle/v1", name: "阿澄", defaultStageId: "wait",
    stages: [{ stageId: "wait", title: "候车", order: 1, profile: "在候车室等待。",
      transitions: [{ trigger: "玩家亲手交出蓝色凭证", toStageId: "travel" }] },
      { stageId: "travel", title: "同行", order: 2, profile: "结伴出发。" }],
  } } } });
  f.app.conversation.setWindowStage(f.roleId, f.windowId, { stageId: "wait" });
  f.app.conversation.submitMessage(f.roleId, f.windowId, {
    content: "我在雨天喜欢热茶。", channel: "phone", sourcePlatform: "nowadays", submissionId: "before-room",
  });
  await f.app.conversation.waitForIdle(f.roleId);
  f.app.services.roles.putWorldbooks(f.roleId, 0, [{ id: "rain", name: "雨城纪事", enabled: true, entries: [
    { id: "stop", enabled: true, visibility: "known", keywords: ["雨棚"], title: "候车亭", content: "站牌旁有一座蓝色雨棚。",
      place: { aliases: ["雨棚"] } },
    { id: "private", enabled: true, visibility: "author_only", keywords: ["雨棚"], title: "未公开", content: "仅作者可知的设定。" },
  ] }]);
  for (const [i, id] of people.entries()) {
    const pose=["speaking","listen","wave","thinking"][i];
    const art=new URL("../../assets/presets/xiacheng/outfits/default/sprites/"+pose+".png",import.meta.url);
    const portrait = i % 2 && process.argv[2] ? process.argv[2] : fileURLToPath(art);
    const png=await sharp(portrait).resize({height:640}).png().toBuffer();
    const day=await f.app.services.appearance.importOutfit(id, { name: "日常", home: { fileName: "主页.png", data: png }, sprites: [{ fileName: "平静.png", data: png }, { fileName: "微笑.png", data: png }] });
    await f.app.services.appearance.renameOutfit(id, day.outfitId, { spritePerformances: {
      [day.sprites[1]!.assetId]: i === 0 ? { voice: "带笑轻声", motion: "lean" } : { voice: "小声回应", motion: "back" },
    }});
    f.app.services.roles.setState(id,{state:{outfitId:day.outfitId}});
    if(i===0){
      const coat=await f.app.services.appearance.importOutfit(id,{name:"雨衣",home:{fileName:"雨衣.png",data:png},sprites:[{fileName:"微笑.png",data:png}]});
      delayedSprite=coat.sprites[0]!.assetId;coatHome=coat.home!.assetId;
      await f.app.services.appearance.renameOutfit(id, coat.outfitId, {
        spritePerformances: { [delayedSprite]: { voice: "欢快", motion: "hop" } },
      });
    }
    if (i < 2) {
      f.app.services.voice.saveVoice(id, { baseUrl: "http://127.0.0.1:" + ttsPort + "/" + id, referenceFile: { fileName: "声音.wav", data: wave }, language: "zh" });
      f.app.services.voice.setEnabled(id, true);
    }
  }
  const port = await listen(f.app.server, 0, "127.0.0.1");
  async function addUnillustratedRoom() {
    const { roleId } = createLegacyRole(f.app, { displayName: "迟来的成员", definition: { text: "迟来的成员" } });
    const room = f.app.services.rooms.create("很长的房间名称".repeat(12), [roleId, f.roleId]);
    const data = await sharp(process.argv[2]!).resize({ height: 640 }).png().toBuffer();
    const outfit = await f.app.services.appearance.importOutfit(roleId, {
      name: "日常", home: { fileName: "立绘.png", data }, sprites: [],
    });
    process.send?.({ name: room.name, roleId, asset: outfit.home!.assetId, original: room.seats[0]!.assetId });
  }
  process.send?.({ base: "http://127.0.0.1:" + port, roleId: f.roleId, secondId: f.secondId, delayedSprite,coatHome });
  await new Promise<void>(resolve => {
    process.on("message", message => {
      if (message === "finish-actor") actorTail.resolve();
      if (message === "finish-image") imageReturn.resolve();
      if (message === "old-room") void addUnillustratedRoom().catch(error => process.send?.({ error: String(error) }));
      if (message === "close") resolve();
    });
    process.once("disconnect", () => resolve());
  });
}
finally {
  actorTail.resolve();
  imageReturn.resolve();
  speech.close();
  await f.close();
  process.disconnect?.();
}
