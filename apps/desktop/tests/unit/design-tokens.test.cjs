const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');

const scripts = path.resolve(__dirname, '../../scripts');
const rendererDir = path.resolve(__dirname, '../../renderer');
// 检查脚本依赖 renderer 的 devDependency postcss；未安装依赖时跳过（与 CI 的 npm ci 流程一致）。
const hasPostcss = fs.existsSync(path.join(rendererDir, 'node_modules/postcss'));
const load = () => import(pathToFileURL(path.join(scripts, 'check-design-tokens.mjs')).href);
const rulesOf = result => result.errors.map(item => item.rule).sort();

test('令牌产物与 tokens.json 同步', () => {
  execFileSync(process.execPath, [path.join(scripts, 'generate-character-theme.mjs'), '--check'], { stdio: 'pipe' });
});

test('renderer 样式不绕过令牌（含文件级豁免上限）', { skip: !hasPostcss && '未安装 renderer 依赖' }, async () => {
  const { run } = await load();
  const result = run();
  assert.deepEqual(result.errors, [], result.errors.map(item => `${item.file}:${item.line} ${item.rule} ${item.message}`).join('\n'));
  assert.ok(result.files > 10);
});

test('七类原始值各自被拦截', { skip: !hasPostcss && '未安装 renderer 依赖' }, async () => {
  const { checkFile } = await load();
  const run = css => rulesOf(checkFile('x.css', css));
  assert.deepEqual(run('a{font-family:"Segoe UI",sans-serif}'), ['ds/font-family']);
  assert.deepEqual(run('a{font:12px/20px "WJ Hand",serif}'), ['ds/font-family']);
  assert.deepEqual(run('a{--sans:"Segoe UI",sans-serif}'), ['ds/font-family']);
  assert.deepEqual(run('a{transition:opacity .2s cubic-bezier(.2,.8,.2,1)}'), ['ds/cubic-bezier', 'ds/duration']);
  assert.deepEqual(run('a{animation:x 300ms ease;animation-delay:90ms}'), ['ds/duration', 'ds/duration']);
  assert.deepEqual(run('a{color:#fff;background:rgba(0,0,0,.4);border-color:hsl(10 20% 30%)}'), ['ds/color', 'ds/color', 'ds/color']);
  assert.deepEqual(run('a{box-shadow:0 6px 18px rgba(0,0,0,.2)}'), ['ds/color', 'ds/shadow']);
  assert.deepEqual(run('a{border-radius:12px 12px 4px 0}'), ['ds/radius', 'ds/radius', 'ds/radius']);
  assert.deepEqual(run('a{font-size:11px}'), ['ds/font-size']);
  assert.deepEqual(run('a{font:600 10.5px/1 var(--nd-semantic-font-code)}'), ['ds/font-size']);
});

test('令牌写法与无害写法通过', { skip: !hasPostcss && '未安装 renderer 依赖' }, async () => {
  const { checkFile } = await load();
  const good = [
    'a{font-family:var(--nd-semantic-font-body);font:12px/20px var(--nd-semantic-font-hand)}',
    'a{font-family:inherit;transition:opacity var(--nd-semantic-motion-micro) var(--nd-semantic-motion-ease-out)}',
    'a{animation-duration:0.01ms!important;transition-duration:0s;animation-delay:calc(var(--i)*var(--nd-semantic-motion-stagger))}',
    'a{color:var(--nd-semantic-color-text);background:rgba(var(--paper-rgb),.65);box-shadow:var(--nd-semantic-shadow-rest)}',
    'a{box-shadow:0 0 0 2px var(--nd-semantic-color-focus);box-shadow:none;box-shadow:inset 0 0 0 1px var(--x)}',
    'a{border-radius:0;border-radius:50%;border-radius:var(--nd-semantic-radius-action);border-radius:calc(var(--r) - 2px)}',
    'a{font-size:12px;font-size:var(--nd-semantic-type-caption-size);font-size:.75rem;font:12px/18px var(--nd-semantic-font-code);font-size:0;font-size:0px}',
    'a{background:url("data:image/svg+xml;utf8,<svg fill=\'%23fff\'/>")}',
    '@font-face{font-family:"WJ Hand";src:url(x.woff2)}'
  ];
  for (const css of good) assert.deepEqual(checkFile('x.css', css).errors, [], css);
});

test('豁免：块级需要原因，文件级需要数量上限并只减不增', { skip: !hasPostcss && '未安装 renderer 依赖' }, async () => {
  const { checkFile } = await load();
  const block = 'a{/* ds-allow: ds/color — 品牌色与主题无关 */color:#fff;background:#000}';
  assert.deepEqual(rulesOf(checkFile('x.css', block)), ['ds/color']); // 只豁免紧随其后的一条声明
  assert.deepEqual(checkFile('x.css', 'a{/* ds-allow: ds/color — 品牌色与主题无关 */color:#fff}').errors, []);
  assert.deepEqual(rulesOf(checkFile('x.css', 'a{/* ds-allow: ds/color */color:#fff}')), ['ds/exempt']);
  assert.deepEqual(rulesOf(checkFile('x.css', 'a{/* ds-allow: ds/nope — 原因写在这里 */color:#fff}')), ['ds/color', 'ds/exempt']);
  const file = n => `/* ds-allow-file: ds/color=${n} — 旧调板整体迁移前保留 */\na{color:#fff}b{color:#000}`;
  assert.deepEqual(checkFile('x.css', file(2)).errors, []);
  assert.deepEqual(rulesOf(checkFile('x.css', file(1))), ['ds/exempt']);
  assert.deepEqual(rulesOf(checkFile('x.css', '/* ds-allow-file: ds/color — 缺少上限 */\na{color:#fff}')), ['ds/exempt']);
  assert.deepEqual(checkFile('x.css', 'a{/* ds-allow: ds/font-size — 装饰性票号刻度 */font-size:10px}').errors, []);
  const sizeFile = n => `/* ds-allow-file: ds/font-size=${n} — 旧小号辅助文字待收敛 */\na{font-size:11px}`;
  assert.deepEqual(checkFile('x.css', sizeFile(1)).errors, []);
  assert.deepEqual(rulesOf(checkFile('x.css', sizeFile(0))), ['ds/exempt']);
});

const tokenSourcePath = path.resolve(__dirname, '../../../../docs/design/character-studio/tokens.json');
const hexToRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const srgbToLinear = channel => {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = rgb => 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
const contrastRatio = (a, b) => {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};
const blendRgb = (fg, bg, alpha) => fg.map((v, i) => Math.round(v * alpha + bg[i] * (1 - alpha)));

function resolveToken(doc, key) {
  const parts = key.split('.');
  let node = doc;
  for (const part of parts) {
    assert.ok(node && typeof node === 'object' && Object.hasOwn(node, part), `缺少令牌 ${key}`);
    node = node[part];
  }
  if (typeof node === 'string' && node.startsWith('@')) return resolveToken(doc, node.slice(1));
  return node;
}

function mergePreset(base, patch) {
  const out = structuredClone(base);
  const walk = (target, src) => {
    for (const [key, value] of Object.entries(src)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) walk(target[key], value);
      else target[key] = value;
    }
  };
  walk(out, patch);
  return out;
}

test('昼夜 semantic.color.canvas 为不透明 6 位 HEX 且新色板满足 WCAG 2.2 对比度', () => {
  const raw = JSON.parse(fs.readFileSync(tokenSourcePath, 'utf8'));
  const modes = [
    ['daylight', raw],
    ['nightwave', mergePreset(raw, raw.presets.nightwave)],
  ];
  for (const [mode, doc] of modes) {
    const canvas = resolveToken(doc, 'semantic.color.canvas');
    assert.match(canvas, /^#[0-9a-fA-F]{6}$/, `${mode} semantic.color.canvas 必须是 6 位不透明 HEX`);

    const grainOpacity = Number(resolveToken(doc, 'semantic.texture.paperOpacity'));
    assert.ok(Number.isFinite(grainOpacity) && grainOpacity > 0 && grainOpacity <= 0.03, `${mode} paperOpacity 应在 (0, 0.03]`);
    const grainWorst = 0.03; // 按 3% 纸纹极值验算

    const surfaces = {
      desk: resolveToken(doc, 'semantic.color.canvas'),
      rail: resolveToken(doc, 'semantic.color.surfaceRail'),
      paper: resolveToken(doc, 'semantic.color.surface'),
      lifted: resolveToken(doc, 'semantic.color.surfaceRaised'),
    };
    const readableTokens = {
      ink: 'semantic.color.text',
      muted: 'semantic.color.textMuted',
      faint: 'semantic.color.textFaint',
      entry: 'semantic.color.entry',
      commit: 'semantic.color.commit',
      brass: 'semantic.color.accentBinding',
      green: 'semantic.color.success',
      disabledText: 'semantic.color.disabledText',
    };
    for (const [name, key] of Object.entries(readableTokens)) {
      const fg = hexToRgb(resolveToken(doc, key));
      for (const [surfaceName, surfaceHex] of Object.entries(surfaces)) {
        const bg = hexToRgb(surfaceHex);
        for (const [grainLabel, grainBg] of [
          ['plain', bg],
          ['black3%', blendRgb([0, 0, 0], bg, grainWorst)],
          ['white3%', blendRgb([255, 255, 255], bg, grainWorst)],
        ]) {
          const r = contrastRatio(fg, grainBg);
          assert.ok(r >= 4.5, `${mode} ${name} on ${surfaceName}(${grainLabel}) 对比度 ${r.toFixed(2)} < 4.5`);
        }
      }
    }

    const onSolid = hexToRgb(resolveToken(doc, 'semantic.color.onSolid'));
    for (const solidKey of ['semantic.color.commit', 'semantic.color.entry']) {
      const r = contrastRatio(onSolid, hexToRgb(resolveToken(doc, solidKey)));
      assert.ok(r >= 4.5, `${mode} onSolid on ${solidKey} 对比度 ${r.toFixed(2)} < 4.5`);
    }
    const disabledOnSurface = contrastRatio(
      hexToRgb(resolveToken(doc, 'semantic.color.disabledText')),
      hexToRgb(resolveToken(doc, 'semantic.color.disabledSurface')),
    );
    assert.ok(disabledOnSurface >= 4.5, `${mode} disabledText on disabledSurface 对比度 ${disabledOnSurface.toFixed(2)} < 4.5`);

    const lineControl = hexToRgb(resolveToken(doc, 'semantic.color.lineControl'));
    for (const surfaceName of ['paper', 'lifted']) {
      const bg = hexToRgb(surfaces[surfaceName]);
      for (const [grainLabel, grainBg] of [
        ['plain', bg],
        ['black3%', blendRgb([0, 0, 0], bg, grainWorst)],
        ['white3%', blendRgb([255, 255, 255], bg, grainWorst)],
      ]) {
        const r = contrastRatio(lineControl, grainBg);
        assert.ok(r >= 3.0, `${mode} lineControl on ${surfaceName}(${grainLabel}) 对比度 ${r.toFixed(2)} < 3.0`);
      }
    }
  }
});
