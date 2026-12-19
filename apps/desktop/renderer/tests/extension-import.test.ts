import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/api';
import { isCommandMcp, mcpSummary, remoteMcpSummary, skillIssue, parseMcpImport, personalArgument } from '../src/components/config/extension-import';

test('识别本地命令模式及 npm 脚本，工作空间模式不触发', () => {
  assert.equal(isCommandMcp({ command: 'node', args: ['--import', 'tsx', 'src/mcp/local-server.ts', '--mode', 'command'] }), true);
  assert.equal(isCommandMcp({ command: 'C:\\node\\npm.cmd', args: ['run', 'mcp:local:command'] }), true);
  assert.equal(isCommandMcp({ command: 'npm', args: ['--prefix', 'apps/backend', 'run', 'mcp:local', '--', '--mode', 'command'] }), true);
  assert.equal(isCommandMcp({ command: 'node', args: ['./local-server.js', '--mode', 'command'] }), true);
  for (const script of ['dist/mcp/local-server.js', 'C:\\app\\dist\\mcp\\local-server.js']) {
    assert.equal(isCommandMcp({ command: 'node', args: [script, '--mode', 'command'] }), true);
    assert.equal(isCommandMcp({ command: 'node', args: [script, '--mode', 'workspace'] }), false);
    assert.equal(isCommandMcp({ command: 'node', args: [script] }), false);
  }
  assert.equal(isCommandMcp({ command: 'node', args: ['dist/mcp/local-server.ts', '--mode', 'command'] }), false);
  assert.equal(isCommandMcp({ command: 'node', args: ['src/mcp/local-server.ts', '--mode', 'workspace'] }), false);
  assert.equal(isCommandMcp({ command: 'npm', args: ['run', 'mcp:local', '--', '--mode', 'workspace'] }), false);
  assert.equal(isCommandMcp({ command: 'node', args: ['third-party/local-server.js', '--mode', 'command'] }), false);
  assert.equal(isCommandMcp({ command: 'node', args: ['other-server.ts', '--mode', 'command'] }), false);
});

test('原样保留 MCP 参数中的空格、空串和次序，同时支持解析本地与远程 Streamable HTTP 服务', () => {
  const servers = parseMcpImport(JSON.stringify({ mcpServers: {
    search: { command: 'node', args: ['C:\\my tools\\search.js', '', '--limit=4'], env: { KEY: 'example' } },
    wiki: { type: 'stdio', command: 'npx' },
    remote: { type: 'streamable-http', url: 'https://mcp.example.com/v1/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
  } }));
  assert.deepEqual(servers.map(item => [item.name, item.transport]), [
    ['search', 'stdio'],
    ['wiki', 'stdio'],
    ['remote', 'streamable-http'],
  ]);
  assert.equal(servers[0]!.transport, 'stdio');
  assert.deepEqual(servers[0]!.args, ['C:\\my tools\\search.js', '', '--limit=4']);
  assert.equal(servers[1]!.transport, 'stdio');
  assert.deepEqual(servers[1]!.env, {});
  assert.equal(servers[2]!.transport, 'streamable-http');
  assert.equal(servers[2]!.url, 'https://mcp.example.com/v1/mcp');
  assert.deepEqual(servers[2]!.headers, { Authorization: 'Bearer ${TOKEN}' });
  assert.ok(personalArgument(servers[0]!.args[0]!));
  assert.equal(personalArgument('@example/search'), false);
  const singleRemote = parseMcpImport('{"url":"http://127.0.0.1:8080/mcp"}');
  assert.equal(singleRemote[0]?.transport, 'streamable-http');
  assert.equal(singleRemote[0]?.name, '远程工具');
  assert.throws(() => parseMcpImport('{"type":"sse","url":"https://example.com/sse"}'), /SSE/);
  assert.throws(() => parseMcpImport('{"url":"https://user:pass@example.com/mcp"}'), /远程地址/);
  assert.throws(() => parseMcpImport('{"command":"node","url":"https://example.com/mcp"}'), /不能同时包含/);
  assert.throws(() => parseMcpImport('{"command":"node","cwd":"tmp"}'), /cwd/);
});

test('远程 MCP 安全摘要只展示主机名、请求头数和待补键，不暴露请求头明文', () => {
  assert.equal(
    remoteMcpSummary('云端搜索', 'https://mcp.example.com:8443/v1/mcp', { Authorization: 'Bearer ${API_KEY}', 'X-Org': 'team-a' }),
    '云端搜索 · 远程 MCP · mcp.example.com:8443 · 2 个请求头 · 待补 Authorization',
  );
});

test('安全摘要仅列命令末级、参数数和待补键，不回显个人目录、参数或环境值', () => {
  for (const command of ['"C:\\Users\\owner\\my tools\\node.exe"', '/Users/owner/bin/node.exe', '\\\\share\\private\\node.exe']) {
    assert.equal(mcpSummary('摘录', command, ['--secret=private'], { TOKEN:'private', KEY:'', PATH_KEY:'${VALUE}' }),
      '摘录 · node.exe · 1 个参数 · 待补 KEY、PATH_KEY');
  }
});

test('扫描状态区分空目录、不可读取与导入时目录变更', () => {
  assert.equal(skillIssue(undefined), undefined);
  for (const [status, code, role] of [[400,'EMPTY','status'], [400,'UNREADABLE','alert'], [409,'CHANGED','alert']] as const) {
    assert.equal(skillIssue(new ApiError('', status, 'SKILL_DIRECTORY_' + code))?.role, role);
  }
  assert.equal(skillIssue(new ApiError('', 500, 'SKILL_DIRECTORY_EMPTY')), undefined);
});

test('内置浏览器只能在专属详情配置，普通命令的参数由 JSON 原样保留', () => {
  assert.throws(() => parseMcpImport('{"command":"nowadays-browser"}'), /应用管理/);
  assert.deepEqual(parseMcpImport('{"command":"node","args":["a b","","c"]}')[0]?.args, ['a b', '', 'c']);
});
