import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { tsImport } from "tsx/esm/api";

const root = fileURLToPath(new URL("../", import.meta.url));
const { originalDigest, originalPath } = await tsImport("../src/skills/authoring.ts", import.meta.url);
const source = path.join(root, "assets/skills/nowadays");
const target = path.join(root, "dist/skills/nowadays");
const digest = data => createHash("sha256").update(data).digest("hex");
if (digest(fs.readFileSync(path.join(source, originalPath))) !== originalDigest) throw Error("MATERIAL_ORIGINAL_CHANGED");
const files = {};
for (const relative of fs.readdirSync(source, { recursive: true })) {
  const file = path.join(source, relative);
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) continue;
  if (!stat.isFile()) throw Error("SKILL_INVALID_FILE " + relative);
  const data = fs.readFileSync(file);
  const text = data.toString("utf8");
  if (relative.endsWith(".md")) {
    if (text.length > 8000) throw Error("SKILL_PAGE_TOO_LONG " + relative);
    for (const [,link] of text.matchAll(/\]\(([^)]+)\)/g)) {
      const resolved = path.resolve(path.dirname(file), link);
      if (path.relative(source, resolved).startsWith("..") || !fs.statSync(resolved).isFile()) throw Error("SKILL_LINK_INVALID " + relative);
    }
  }
  files[relative.split(path.sep).join("/")] = data;
}
const result = await build({
  entryPoints: [path.join(root, "src/skills/materials-cli.ts")], bundle: true, format: "esm",
  target: "node24", platform: "node", write: false, minify: true, external: ["sharp"],
  banner: { js: 'import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);' },
});
files["scripts/materials.mjs"] = result.outputFiles[0].contents;
for (const pkg of ["yaml", "zod"]) {
  const license = fs.readFileSync(path.join(root, "node_modules", pkg, "LICENSE"));
  files["scripts/" + pkg + "-LICENSE"] = license;
}
const hashes = {};
for (const [name, data] of Object.entries(files)) {
  const file = path.join(target, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  hashes[name] = digest(data);
}
fs.writeFileSync(path.join(root, "dist/skills/nowadays.json"), JSON.stringify({ version: 1, hashes }, null, 2));
console.log("Nowadays Skill " + Object.keys(hashes).length + " files");
