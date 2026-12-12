import assert from "node:assert/strict";
import test from "node:test";
import { collectModelText, withModelClaim } from "../../src/application/resources/auxiliary-model.js";
import { createFixture } from "../fixtures/conversation-fixture.js";

for (const mode of ["断流", "取消", "计量异常"] as const) {
  test("辅助调用收到正文后遇到" + mode + "不能交付结果且只释放一次", async () => {
    let releases = 0;
    const controller = new AbortController();
    const result = withModelClaim({ admitted: true, release: () => { releases++; } }, () => new Error("DENIED"),
      () => collectModelText({
        async *stream() {
          yield { type: "text_delta", text: "半份正文" };
          if (mode === "断流") return;
          if (mode === "取消") controller.abort();
          yield { type: "usage", inputTokens: 10 };
          yield { type: "completed", stopReason: "stop" };
        },
      }, { modelName: "test", system: "", messages: [], tools: [], signal: controller.signal }, {
        incomplete: () => new Error("INCOMPLETE"),
        cancelled: () => new Error("CANCELLED"),
        onUsage: () => { if (mode === "计量异常") throw new Error("METER_FAILED"); },
      }));
    await assert.rejects(result, mode === "断流" ? /INCOMPLETE/ : mode === "取消" ? /CANCELLED/ : /METER_FAILED/);
    assert.equal(releases, 1);
  });
}

test("AI 整理在模型工厂抛错时释放领取，资源不再被在途调用占用", async () => {
  const fixture = createFixture([], { modelPortFactory() { throw new Error("FACTORY_FAILED"); } });
  const { resources, roleCards } = fixture.app.services;
  try {
    const { resourceId } = resources.create({
      kind: "model", name: "整理", config: { protocol: "openai-chat", baseUrl: "http://offline.invalid/v1" },
    });
    await assert.rejects(roleCards.assistNormalize({ resourceId, modelName: "test", rawText: "短篇设定" }), /FACTORY_FAILED/);
    assert.deepEqual(resources.references(resourceId).references, []);
  } finally {
    await fixture.close();
  }
});
