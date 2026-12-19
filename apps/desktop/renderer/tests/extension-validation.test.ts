// MCP / Skill 新建与编辑的就地字段校验（DL-205）。运行：在 apps/desktop/renderer 下执行 `npm test`。
import test from 'node:test';
import assert from 'node:assert/strict';
import { extensionFieldError, extensionIssues, parseExtensionEnv, parseExtensionHeaders } from '../src/components/config/extension-import';

test('MCP 缺失名称、启动命令与环境变量时按顺序就地报错', () => {
  const issues = extensionIssues({ kind: 'mcp', name: '  ', command: '', env: '不是 JSON', source: '' });
  assert.deepEqual(issues.map(issue => [issue.field, issue.group]), [
    ['name', '名称'],
    ['command', '配置来源'],
    ['env', '环境变量'],
  ]);
  assert.deepEqual(issues.map(issue => issue.message), [
    '请填写名称。',
    '请粘贴含 command 的 MCP 配置。',
    '需要 JSON 对象，值须为字符串',
  ]);
});

test('MCP 完整且环境变量为字符串键值时没有错误', () => {
  assert.deepEqual(extensionIssues({ kind: 'mcp', name: '搜索工具', command: 'npx', env: '{"TOKEN":"abc"}', source: '' }), []);
  assert.equal(extensionFieldError([], 'name'), undefined);
});

test('MCP 环境变量只接受键值均为字符串的对象', () => {
  assert.deepEqual(extensionIssues({ kind: 'mcp', name: '工具', command: 'node', env: '{"TOKEN":1}', source: '' }).map(issue => issue.field), ['env']);
  assert.deepEqual(extensionIssues({ kind: 'mcp', name: '工具', command: 'node', env: '[]', source: '' }).map(issue => issue.field), ['env']);
  assert.deepEqual(extensionIssues({ kind: 'mcp', name: '工具', command: 'node', env: 'null', source: '' }).map(issue => issue.field), ['env']);
});

test('Skill 只校验名称与来源目录，不要求启动命令或环境变量', () => {
  const issues = extensionIssues({ kind: 'skill', name: '', command: '', env: '无关', source: ' ' });
  assert.deepEqual(issues.map(issue => [issue.field, issue.group]), [
    ['name', '名称'],
    ['source', '来源目录'],
  ]);
  assert.equal(extensionFieldError(issues, 'source'), '请填写来源目录。');
  assert.deepEqual(extensionIssues({ kind: 'skill', name: '技能', command: '', env: '无关', source: 'C:/skills/demo' }), []);
});

test('扫描导入的 Skill 名称取自所选目录，不要求手填名称但仍校验来源目录', () => {
  // 导入入口没有名称输入，名称由所选技能的 SKILL.md 提供，因此空 name 不应阻塞提交。
  assert.deepEqual(extensionIssues({ kind: 'skill', name: '', command: '', env: '', source: 'C:/skills/demo', nameRequired: false }), []);
  // 空白来源仍要报错，避免未识别目录就提交。
  assert.deepEqual(
    extensionIssues({ kind: 'skill', name: '', command: '', env: '', source: ' ', nameRequired: false }).map(issue => issue.field),
    ['source'],
  );
  // 已保存 Skill 的编辑入口仍有可编辑名称，清空后继续报名称错误。
  assert.deepEqual(
    extensionIssues({ kind: 'skill', name: '  ', command: '', env: '', source: 'C:/skills/demo' }).map(issue => issue.field),
    ['name'],
  );
});


test('parseExtensionEnv 区分字符串键值对象与无效 JSON', () => {
  assert.deepEqual(parseExtensionEnv('{"KEY":"value"}'), { KEY: 'value' });
  assert.equal(parseExtensionEnv('[]'), null);
  assert.equal(parseExtensionEnv('{"KEY": 1}'), null);
  assert.equal(parseExtensionEnv('not json'), null);
});

test('远程 Streamable HTTP MCP 校验地址、保留头与换站凭据重填', () => {
  const issues = extensionIssues({ kind: 'mcp', transport: 'streamable-http', name: '', url: 'ftp://example.com', headers: '{"Authorization":"a","authorization":"b"}', source: '' });
  assert.deepEqual(issues.map(issue => [issue.field, issue.group]), [
    ['name', '名称'],
    ['url', '服务地址'],
    ['headers', '请求头'],
  ]);
  assert.deepEqual(extensionIssues({ kind: 'mcp', transport: 'streamable-http', name: '云端工具', url: 'https://mcp.example.com/mcp', headers: '{"Authorization":"Bearer ***"}', source: '' }), []);
  assert.deepEqual(parseExtensionHeaders('{"X-API-Key":"abc"}'), { 'X-API-Key': 'abc' });
  assert.equal(parseExtensionHeaders('{"Bad Header":"abc"}'), null);
  assert.equal(parseExtensionHeaders('{"mcp-session-id":"abc"}'), null);
  assert.equal(parseExtensionHeaders('{"Host":"evil.example"}'), null);

  // 更换不同站点但请求头仍为脱敏占位符 *** 时，归属到请求头分组报错以便自动展开纸笺。
  const stale = extensionIssues({
    kind: 'mcp',
    transport: 'streamable-http',
    name: '云端工具',
    savedUrl: 'https://a.example.com/mcp',
    url: 'https://b.example.net/mcp',
    headers: '{"Authorization":"***"}',
    source: '',
  });
  assert.deepEqual(stale.map(issue => [issue.field, issue.group]), [['headers', '请求头']]);
  assert.match(stale[0]!.message, /服务地址已更换/);

  // 同一站点改路径保留 *** 放行。
  assert.deepEqual(extensionIssues({
    kind: 'mcp',
    transport: 'streamable-http',
    name: '云端工具',
    savedUrl: 'https://a.example.com/v1/mcp',
    url: 'https://a.example.com/v2/mcp',
    headers: '{"Authorization":"***"}',
    source: '',
  }), []);
});
