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
let direction = "{}";
const f=createRoomFixture({async *stream(req){
  if (req.system.includes("你是群聊导演")) yield { type: "text_delta", text: direction };
  else if (req.system.includes("严格复核器")) {
    const main = req.system.includes("独立复核群聊证据");
    const sequence = main ? JSON.parse(String(req.messages[0]!.content)).evidence[0].sequence : 0;
    yield { type: "text_delta", text: JSON.stringify(main ? scriptedProof(req.messages[0]!.content, [sequence]) : { approved: false }) };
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
const wave = Buffer.alloc(44 + 16000 * 2 * 3);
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
  for (const [i, id] of people.entries()) {
    const pose=["speaking","listen","wave","thinking"][i];
    const art=new URL("../../assets/presets/xiacheng/outfits/default/sprites/"+pose+".png",import.meta.url);
    const png=await sharp(fileURLToPath(art)).resize({height:640}).png().toBuffer();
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
  process.send?.({ base: "http://127.0.0.1:" + port, roleId: f.roleId, secondId: f.secondId, delayedSprite,coatHome });
  await new Promise<void>(resolve => {
    process.on("message", message => {
      if (message === "finish-actor") actorTail.resolve();
      if (message === "finish-image") imageReturn.resolve();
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
