// 角色模块目录的只读校验。格式与应用导入共用。
import path from "node:path";
import { z } from "zod";
import {
  roleModuleManifestSchema, roleModuleOutfitSchema,
} from "../../src/application/transfer/role-module-import-format.ts";
import { readRoleModuleDirectoryForValidation } from "../../src/application/transfer/role-module-import-source.ts";

try {
  const arg = process.argv[2];
  if (arg === "--schema") console.log(JSON.stringify(z.toJSONSchema(roleModuleManifestSchema), null, 2));
  else if (arg === "--outfit-schema") console.log(JSON.stringify(z.toJSONSchema(roleModuleOutfitSchema), null, 2));
  else if (arg) {
    const directory = path.resolve(arg);
    if (path.basename(directory) !== "nowadays-files") throw Error("EXPECTED_PACKAGE_DIRECTORY: nowadays-files");
    const source = await readRoleModuleDirectoryForValidation(directory);
    if (source.kind === "legacy-transfer") {
      const { readRoleTransferPackage } = await import("../../src/application/transfer/role-transfer-package.ts");
      const snapshot = readRoleTransferPackage(source.file);
      console.log(`transfer ${snapshot.roleId}: PASS`);
    } else {
      console.log(`${source.work.id} r${source.work.revision}: PASS`);
    }
  } else throw Error("Usage: check-role-materials.mjs <package-directory> | --schema");
} catch (error) {
  console.error(error.message, error.details ?? "");
  process.exitCode = 1;
}
