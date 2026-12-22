import { listen } from "../../src/bootstrap/app.js";
import { createFixtureWithModel, updateResourceConfigDirect } from "./conversation-fixture.js";
import { demoProject } from "./story-fixture.js";
import type { ModelEvent, ModelRequest } from "../../src/domain/model.js";

// 桌面端验收只使用内存中的固定返回，绝不读取本机服务凭据。
const app = createFixtureWithModel({
  async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
    const system = req.system ?? "";
    const parts = system.includes("企划") && system.includes("开篇时")
      ? [JSON.stringify(demoProject().plan)]
      : system.includes("卷末编年史编辑")
        ? [JSON.stringify({ title: "港湾", chronicle: "秦青与阿黎在站台相遇。", outline: "向海边出发。" })]
        : system.includes("互动小说读者") ? [JSON.stringify({ ideas: ["去找站长。", "翻开时刻表。", "买一张车票。"] })]
          : ["【旁白】风把我的车票吹进了轨道。\n", "【秦青】“还有一班车。”\n",
            '@@\n{"beat":"丢票。","summary":"两人错过了车。","backstage":"尚未揭晓的来信","place":"候车室","present":["秦青"]}'];
    for (const text of parts) {
      req.signal?.throwIfAborted();
      yield { type: "text_delta", text };
    }
    yield { type: "completed", stopReason: "stop" };
  },
});
try {
  const id = app.app.services.stories.list().models[0]!.resourceId;
  updateResourceConfigDirect(app, id, { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1", modelName: "offline" });
  const port = await listen(app.app.server, 0, "127.0.0.1");
  process.send?.({ base: "http://127.0.0.1:" + port });
  await new Promise<void>(resolve => {
    process.on("message", value => { if (value === "close") resolve(); });
    process.once("disconnect", () => resolve());
  });
} finally {
  await app.close();
  if (process.connected) process.disconnect();
}
