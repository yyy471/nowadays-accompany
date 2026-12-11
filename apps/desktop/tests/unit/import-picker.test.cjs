"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildPicker, resolveSelection, supports } = require("../../electron/import-picker.cjs");

function fixture(t) {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "nowadays-picker-"));
  t.after(() => root.remove());
  const write = (relative, content = "测试") => {
    const file = path.join(root.path, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  return { root: root.path, write };
}

test("导入入口只处理受支持的业务用途、格式与用户实际选中的文件", async t => {
  const { root, write } = fixture(t);
  assert.equal(supports("other"), false);
  assert.equal(await resolveSelection("role", []), null);
  const md = write("阶段.md");
  const txt = write("第二阶段.TXT");
  const json = write("新书.json");
  const png = write("卡.png");
  assert.deepEqual(await resolveSelection("role", [root]), { directory: root });
  const files = (await resolveSelection("role", [md, txt])).files;
  assert.deepEqual(files.map(item => item.name), ["阶段.md", "第二阶段.TXT"]);
  assert.equal(files[0].data.toString(), "测试");
  assert.ok((await resolveSelection("role", [json, png])).error);
  assert.ok((await resolveSelection("role", [write("不支持.exe")])).error);
  assert.ok((await resolveSelection("role", Array(21).fill(md))).error);
  assert.ok((await resolveSelection("presets", [png])).error);
  assert.deepEqual(await resolveSelection("worldbooks", [png]), { path: png });
  assert.deepEqual(await resolveSelection("presets", [json]), { path: json });
  assert.deepEqual(await resolveSelection("skill", [write("SKILL.md")]), { directory: root });
  assert.ok((await resolveSelection("skill", [md])).error);
  const manifest = write("manifest.json");
  for (const kind of ["role", "outfits", "presets", "worldbooks"]) {
    assert.deepEqual(await resolveSelection(kind, [manifest]), { directory: root });
  }
});

test("外观选清单、标准包或素材根目录时，只读取对应素材", async t => {
  const { root, write } = fixture(t);
  write("standees/日常/home.webp");
  write("expressions/日常/微笑.png");
  write("outfits/日常/prompt.txt");
  write("standees/日常/其它.txt");
  write("无关/目录/误选.png");
  const read = await resolveSelection("outfits", [root]);
  assert.deepEqual(read.files.map(f => f.name).sort(), ["home.webp", "prompt.txt", "微笑.png"]);
  assert.ok(read.files.every(f => f.relative.startsWith(path.basename(root) + "/")));
  const standees = await resolveSelection("outfits", [path.join(root, "standees")]);
  assert.equal(standees.files[0].relative, "standees/日常/home.webp");
  const one = write("单独/outfit.json");
  assert.deepEqual(await resolveSelection("outfits", [one]), { directory: path.dirname(one) });
  write("manifest.json");
  assert.deepEqual(await resolveSelection("outfits", [root]), { directory: root });
});

test("Windows 系统文件窗口支持附加文件夹按钮和回调注册", { skip: process.platform !== "win32" }, async t => {
  const { root } = fixture(t);
  assert.ok(fs.existsSync(await buildPicker(root)));
});
