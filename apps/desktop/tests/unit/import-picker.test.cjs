"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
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

test("外观和角色入口只传目录或清单路径，大型图库不跨 IPC 复制原图", async t => {
  const { root, write } = fixture(t);
  write("standees/日常/home.webp");
  write("expressions/日常/微笑.png");
  write("outfits/日常/prompt.txt");
  write("standees/日常/其它.txt");
  write("无关/目录/误选.png");
  const large = write("expressions/日常/大图.png");
  fs.truncateSync(large, 33 * 1024 * 1024);
  assert.match((await resolveSelection("role", [large])).error, /大图\.png.*单文件 32 MiB/);
  for (const dir of [root, path.join(root, "standees"), path.join(root, "outfits")]) {
    assert.deepEqual(await resolveSelection("outfits", [dir]), { directory: dir });
    assert.deepEqual(await resolveSelection("role", [dir]), { directory: dir });
  }
  const one = write("单独/outfit.json");
  assert.deepEqual(await resolveSelection("outfits", [one]), { directory: path.dirname(one) });
  assert.deepEqual(await resolveSelection("role", [one]), { path: one });
  const voice = write("reference.wav");
  assert.deepEqual(await resolveSelection("role", [voice]), { path: voice });
  write("manifest.json");
  assert.deepEqual(await resolveSelection("outfits", [root]), { directory: root });
});

test("Windows 系统文件窗口支持附加文件夹按钮和回调注册", { skip: process.platform !== "win32" }, async t => {
  const { root } = fixture(t);
  const picker = await buildPicker(root);
  assert.ok(fs.existsSync(picker));
  assert.match(fs.readFileSync(picker).toString("utf8"), /PerMonitorV2/, "原生窗口必须嵌入高 DPI 清单");
});

test("Windows 导入窗口按屏幕工作区与 DPI 居中，支持负坐标副屏和小屏", { skip: process.platform !== "win32" }, async t => {
  const { root } = fixture(t);
  const picker = await buildPicker(root);
  const cases = [
    [0, 0, 1280, 680, 96], [-1920, 40, 1920, 1040, 120], [0, 0, 2560, 1368, 144],
    [2560, -800, 3840, 2080, 192], [0, 0, 1024, 560, 144], [0, 0, 1280, 680, 192],
  ];
  // 直接执行编译产物内的布局方法，避免测试重写一套尺寸算法。
  const actual = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    [void][Reflection.Assembly]::LoadFile($env:NOWADAYS_TEST_PICKER)
    ${cases.map(row => `[PickerLayout]::Bounds(${row.join(",")}) -join ','`).join("\n")}
  `], { windowsHide: true, encoding: "utf8", env: { ...process.env, NOWADAYS_TEST_PICKER: picker } });
  const bounds = actual.trim().split(/\r?\n/).map(line => line.split(",").map(Number));
  assert.equal(bounds.length, cases.length);
  cases.forEach(([x, y, width, height, dpi], i) => {
    const [left, top, w, h] = bounds[i];
    assert.ok(left > x && top > y && left + w < x + width && top + h < y + height);
    assert.ok(Math.abs(2 * (left - x) + w - width) <= 1 && Math.abs(2 * (top - y) + h - height) <= 1);
    assert.ok(w >= width * .5 && h >= height * .5 && w <= 1000 * dpi / 96 && h <= 740 * dpi / 96);
  });
  assert.deepEqual(bounds[2], [530, 137, 1500, 1094]);
  assert.ok(bounds[5][2] > bounds[0][2], "同一工作区放大显示时保留操作空间");
});
