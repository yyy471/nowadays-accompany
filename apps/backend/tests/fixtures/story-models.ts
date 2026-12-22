import { createFixture as base, createFixtureWithModel as withModel, type Fixture } from "./conversation-fixture.js";
export { deferred, ScriptedChatModel, updateResourceConfigDirect } from "./conversation-fixture.js";

/** 与真实桌面一样，先在全局登记可选型号及授权，再从故事侧使用。 */
function prepared(fixture: Fixture) {
  const catalog = fixture.app.services.modelDirectory;
  const { resourceId, endpoint } = catalog.list().services[0]!;
  for (const modelName of ["offline-chat", "offline", "offline-director", "test", "test-writer", "搭档", "执笔"]) {
    catalog.update({ action: "save", kind: "text", model: { resourceId, endpoint, modelName }, referenceLimit: 0 });
  }
  for (const modelName of ["gpt-image-2.6-sunburst", "gpt-image-different"]) {
    catalog.update({ action: "save", kind: "image", model: { resourceId, endpoint, modelName }, referenceLimit: 2 });
  }
  return fixture;
}
export const createFixture = (...args: Parameters<typeof base>) => prepared(base(...args));
export const createFixtureWithModel = (...args: Parameters<typeof withModel>) => prepared(withModel(...args));
