"use strict";

const path = require("node:path");

const helpersDir = __dirname;
const testsDir = path.resolve(helpersDir, "..");
const desktopDir = path.resolve(testsDir, "..");
const appsDir = path.resolve(desktopDir, "..");
const repoRoot = path.resolve(appsDir, "..");
const backendDir = path.join(appsDir, "backend");
const rendererDir = path.join(desktopDir, "renderer");
const electronDir = path.join(desktopDir, "electron");
const xiachengPortraitFixture = path.join(rendererDir, "src", "assets", "themes", "xiacheng", "character.png");
const resultsRoot = path.join(repoRoot, "test-results");
const backendTestResultsDir = path.join(resultsRoot, "backend-acceptance");
// 生成的截图与本次 gates.json 同目录归档，不覆盖旧专项引用的固定文件。
const runName = process.env.NOWADAYS_E2E_RUN;
const runPattern = /^e2e-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;
if (runName !== undefined && !runPattern.test(runName)) {
  throw Error("E2E_RUN_NAME_INVALID");
}
const testResultsDir = path.join(resultsRoot, "desktop-e2e", runName ?? "manual", "artifacts");

module.exports = {
  runPattern,
  repoRoot,
  appsDir,
  desktopDir,
  backendDir,
  rendererDir,
  electronDir,
  xiachengPortraitFixture,
  testResultsDir,
  backendTestResultsDir,
};
