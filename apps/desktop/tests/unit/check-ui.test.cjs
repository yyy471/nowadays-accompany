const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const checker = import('../../scripts/check-ui.mjs');
const page = 'pages/Fixture.tsx';

test('UI 检查区分业务普通表单、特殊输入和共享控件实现', async () => {
  const { scanSource } = await checker;
  const source = `function Example() {
    return <><select /><textarea /><input type={'checkbox'} /><input type="checkbox" role="switch" />
      <input type="search" /><input /><input type={dynamicType} />
      <input type="file" /><input type="range" /><input type="color" />
      <input type="radio" /><input type="hidden" />
      <Select /><Textarea /><Checkbox /><Input />
      {/* <input type="text" /> */}
      <button /><div role="listbox" /><div role={'combobox'} /><ul role="menu" />
      <div role="menuitem" /><div role={computedRole} /><DropdownMenu /><EditableCombobox />
    </>;
  }`;
  const findings = scanSource(page, source);
  assert.deepEqual(findings.filter(item => item.severity === 'error').map(item => item.message.match(/里的 (\w+)/)?.[1]),
    ['Select', 'Textarea', 'Checkbox', 'Switch', 'SearchInput', 'Input', 'Input']);
  assert.deepEqual(findings.filter(item => item.severity === 'warning').map(item => item.rule),
    ['ui/native-button', 'ui/custom-listbox', 'ui/custom-combobox', 'ui/custom-menu']);
  assert.match(findings.find(item => item.rule === 'ui/custom-combobox').message, /EditableCombobox/);
  assert.match(findings.find(item => item.rule === 'ui/custom-menu').message, /DropdownMenu/);
  assert.deepEqual(scanSource('ui/Fixture.tsx', source), []);
});

test('历史控件对换行、属性排序和文案稳定，禁止复制、改名和跨文件借用', async () => {
  const { scanSource, makeBaseline, compareBaseline } = await checker;
  const original = 'function Example() { return <div><select className="legacy" aria-label="原文" /></div>; }';
  const baseline = makeBaseline(scanSource(page, original));
  const compare = (source, file = page) => compareBaseline(scanSource(file, source), baseline);
  const reformatted = `function Example() {
    return <div><select
      aria-label="新文案" className={'legacy'} /></div>;
  }`;
  assert.equal(compare(reformatted).findings.length, 0);
  assert.equal(compare(original.replace('</div>', '<select className="legacy" aria-label="新文案" /></div>')).findings.length, 1);
  assert.equal(compare(original.replace('legacy', 'renamed')).findings.length, 1);
  assert.equal(compare(original, 'pages/Other.tsx').findings.length, 1);
  assert.equal(compare(original.replace('Example', 'Copy')).findings.length, 1);
  const removed = compare(original.replace('<select className="legacy" aria-label="原文" />', '<Select />'));
  assert.equal(removed.retired, 1);
  assert.deepEqual(removed.retained, []);

  const roleSwitch = 'function Settings() { return <select className="config-role-switch" />; }';
  const settingsFile = 'pages/Settings.tsx';
  const roleFindings = scanSource(settingsFile, roleSwitch);
  assert.match(roleFindings[0].message, /DL-228/);
  const roleBaseline = makeBaseline(roleFindings);
  assert.equal(compareBaseline(roleFindings, roleBaseline).findings.length, 0);
  assert.equal(compareBaseline(scanSource(page, roleSwitch), roleBaseline).findings.length, 1);
});

test('TSX 区分视觉字面量、语义令牌和运行时数据', async () => {
  const { scanSource } = await checker;
  const findings = scanSource(page, `const view = <div style={{
    color: invalid ? '#fff' : 'var(--nd-semantic-color-text)',
    background: 'teal', fontSize: 15, borderRadius: 8, boxShadow: 'none',
    boxShadow: '0 1px 4px #aaa', transitionDuration: '120ms',
    transform: translate, width: position.width, opacity: status.opacity,
    backgroundImage: 'url("a.svg#fff")', outlineColor: roleAccent
  }} />;`);
  const errors = findings.filter(item => item.severity === 'error');
  assert.deepEqual(errors.map(item => item.message.split(' ')[0]), ['color', 'background', 'fontSize', 'borderRadius', 'boxShadow', 'transitionDuration']);
  assert.deepEqual(findings.filter(item => item.severity === 'warning').map(item => item.rule), ['ui/dynamic-style']);
});

test('CSS 只检查直接命中基础控件的换肤声明', async () => {
  const { scanSource } = await checker;
  const file = 'styles/fixture.css';
  const findings = scanSource(file, `
    .page .ui-select:hover { color: var(--nd-semantic-color-text); width: 9rem; }
    .page :is(.ui-input, .ui-textarea):focus-visible { box-shadow: none; }
    .page .ui-input .counter, .page button:not(.ui-button), .wrap:has(.ui-select) { color: red; }
    [data-example=".ui-input"] { background: red; }
    .page .ui-button-label { color: red; }
    .page .ui-input:disabled { min-width: 100px; flex: none; }
    .page .btn-primary { color: red; }
    .page .btn-ghost { color: red; }
    .page .btn-danger { color: red; }
    .page .btn-default { color: red; }
    .page .btn-entry { color: red; }
    .page .btn-sm { color: red; }
    .page .btn-md { color: red; }
    .page .ui-combobox-options { border-color: red; }
    .page .ui-menu-panel { background: red; }
    .page .ui-menu-item:hover { opacity: .9; }
    .page .ui-menu-panel { max-height: 11rem; }
    .page .ui-menu-panel .local-heading, .page .btn-primary-notice, .page .ui-combobox-options-label { color: red; }
    @keyframes paper { to { opacity: 0; } }
  `);
  assert.deepEqual(findings.map(item => item.rule), [
    ...Array(12).fill('ui/control-reskin'), 'ui/page-keyframes',
  ]);
  assert.deepEqual(scanSource('ui/fixture.css', '.ui-input { color:red; }'), []);
});

test('实际桌面渲染器的检查基线未扩张且没有失效记录', async () => {
  const { scanTree, compareBaseline } = await checker;
  const baseline = require('../../scripts/check-ui-baseline.json');
  const root = path.join(__dirname, '../../renderer/src');
  const result = compareBaseline(scanTree(root), baseline);
  assert.deepEqual(result.findings.filter(item => item.severity === 'error'), []);
  assert.equal(result.retired, 0);
});
