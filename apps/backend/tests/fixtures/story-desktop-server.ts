import { randomUUID } from "node:crypto";
import path from "node:path";
import { StoryStore } from "../../src/storage/story/story-store.js";
import { FakeSceneImageGenerator } from "../../src/scene/fake-generator.js";
import { listen } from "../../src/bootstrap/app.js";
import { createFixtureWithModel, updateResourceConfigDirect } from "./story-models.js";
import { projectAnswer } from "./story-fixture.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";

// 桌面端验收只使用内存中的固定返回，绝不读取本机服务凭据。
const generator = new FakeSceneImageGenerator({ background: { width: 640, height: 360 } });
const app = createFixtureWithModel({
  async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
    const system = req.system ?? "";
    const answer = system.includes("你是画面导演")
      ? '{"shots":[{"kind":"moment","line":1,"through":1,"composition":"车票被风吹落"}]}' : projectAnswer(req);
    const parts = answer
      ? [answer]
      : system.includes("卷末编年史编辑")
        ? [JSON.stringify({ title: "港湾", chronicle: "秦青与阿黎在站台相遇。", outline: "向海边出发。" })]
        : system.includes("互动小说读者") ? [JSON.stringify({ ideas: ["去找站长。", "翻开时刻表。", "买一张车票。"] })]
          : ["【旁白】风把我的车票吹进了轨道。\n", "【秦青】“还有一班车。”\n",
            '@@\n{"beat":"丢票。","keyframe":1,"summary":"两人错过了车。","backstage":"尚未揭晓的来信","place":"候车室","present":["秦青"]}'];
    for (const text of parts) {
      req.signal?.throwIfAborted();
      yield { type: "text_delta", text };
    }
    yield { type: "completed", stopReason: "stop" };
  },
}, {
  storySources: {
    catalog: () => [], search: async () => [],
    document: async (url, work) => ({ id: randomUUID(), url, work, title: "沿海站志", content: "普通车票两元，沿线有效。候车室的长椅上留有一块铭牌。",
      images: [{ url: "https://station.invalid/photo", label: "候车室" }], retrieved: new Date().toISOString() }),
    picture: async () => {
      const image = await generator.generate({ roleId: "offline", prompt: "候车室", signal: new AbortController().signal,
        layerMode: "background", outfit: { outfitId: null, name: null, description: null } });
      return { bytes: image.data, mime: image.mediaType };
    },
  },
  storyImageGenerator: async ({ prompt, signal }) => {
    const image = await generator.generate({ roleId: "offline", prompt, signal, layerMode: "background",
      outfit: { outfitId: null, name: null, description: null } });
    return { data: image.data, media: image.mediaType };
  },
});
try {
  const id = app.app.services.stories.list().models[0]!.resourceId;
  updateResourceConfigDirect(app, id, { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1", modelName: "offline" });
  const catalog = app.app.services.modelDirectory;
  const { resourceId, endpoint } = catalog.list().services[0]!;
  for (const modelName of ["gpt-5.4", "gpt-5"]) {
    catalog.update({ action: "save", kind: "text", model: { resourceId, endpoint, modelName }, referenceLimit: 0 });
  }
  const port = await listen(app.app.server, 0, "127.0.0.1");
  process.send?.({ base: "http://127.0.0.1:" + port });
  await new Promise<void>(resolve => {
    process.on("message", value => {
      if (value === "close") resolve();
      if (value !== "long-volume") return;
      // 在临时故事的新卷中追加两整页和一轮，避免窗口测试为造数据反复续写。
      const book = app.app.services.stories.list().books[0]!;
      const store = new StoryStore(path.join(app.root, "data", "stories", book.id), false);
      try {
        const { progress, manuscript: { head } } = store.read();
        const opening = store.latest();
        for (let i = 1; i <= 25; i++) {
          const text = "车站纪事第" + i + "轮。";
          store.addTurn({ ...opening, id: randomUUID(), sequence: opening.sequence + i,
            volume: head.volumes.length, frames: [{ speaker: "", text }], summary: text }, null);
        }
        store.saveProgress({ ...progress, novel: true, turnId: store.latest().id, frame: 0, offset: 0 }, head.revision);
        process.send?.("volume-ready");
      } finally { store.close(); }
    });
    process.once("disconnect", () => resolve());
  });
} finally {
  await app.close();
  if (process.connected) process.disconnect();
}
