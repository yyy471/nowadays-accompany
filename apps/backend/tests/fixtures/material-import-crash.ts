import fs from "node:fs";
import path from "node:path";
import { createBackendApp } from "../../src/bootstrap/app.js";
import { parseBackendConfig } from "../../src/bootstrap/config.js";

// 专用子进程在角色库提交前后直接退出，以便测试真实 WAL 恢复和启动补偿。
const [root, stop] = process.argv.slice(2);
if (!root || !["before", "after"].includes(stop ?? "")) throw new Error("INVALID_CRASH_TEST_ARGS");
const app = createBackendApp(parseBackendConfig(["--app-root", path.join(root, "install"), "--port", "0"]),
  { disableMemoryRuntime: true, disablePresetAssistant: true });
const { roleId } = app.services.roles.createRole({ displayName: "保留", definition: { text: "原设定" } });
const transfer = app.services.roleTransfer;
const source = path.resolve("examples/role-materials/nowadays-files");
const preview = await transfer.previewModuleImport({
  source, entry: "status", target: { kind: "existing", roleId },
  selection: [
    { module: "card", id: "card" }, { module: "worldbooks", id: "district" },
    { module: "presets", id: "quiet-scene" }, { module: "outfits", id: "everyday" },
  ],
  options: { presetBindId: "quiet-scene", outfitBindId: "everyday" },
});
if (!preview.previewId) throw new Error("MISSING_TEST_PREVIEW");
fs.writeFileSync(path.join(root, "preview.json"), JSON.stringify({ roleId, previewId: preview.previewId }));
if (stop === "before") {
  app.roleAccess.withStore(roleId, ({ business: { db } }) => {
    db.function("exit_before_commit", () => process.exit(73));
    db.exec("CREATE TEMP TRIGGER crash_before_commit BEFORE INSERT ON material_applications BEGIN SELECT exit_before_commit(); END");
  });
} else {
  app.services.feedEvents.subscribe(event => {
    if (event.roleId === roleId && event.topic === "role_state") process.exit(74);
  });
}
await transfer.confirmModuleImport(preview.previewId);
throw new Error("CRASH_POINT_NOT_REACHED");
