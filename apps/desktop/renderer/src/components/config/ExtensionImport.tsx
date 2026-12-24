import { pickImportPath } from './import-source';
import { errorText } from '../../lib/error-text';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { Button, Checkbox, Disclosure, fileDropProps, Field, IconButton, Input, Select, Textarea } from '../../ui';
import { ProbeFeedback } from './ProbeFeedback';
import { MediaGroup } from './MediaSheet';
import { useSheet } from './sheet/sheet-context';
import { ServiceSheet, ServiceSheetActions } from './ServiceParts';
import { useWrite } from './write-runner';
import {
  mcpSummary,
  remoteMcpSummary,
  skillIssue,
  parseMcpImport,
  personalArgument,
  isCommandMcp,
  COMMAND_MCP_RISK,
  parseExtensionEnv,
  parseExtensionHeaders,
  createExtensionPair,
  pairsFromJson,
  pairsToRecord,
  validateExtensionPairs,
  extensionIssues,
  extensionFieldError,
  type ExtensionPair,
  type McpDraft,
  type McpTransport,
} from './extension-import';

export { parseExtensionEnv, parseExtensionHeaders };

const SENSITIVE_FIELD = /key|secret|token|pass|credential|auth|bearer|cookie/i;

export function ExtensionPairEditor({
  label,
  kind,
  pairs,
  onPairsChange,
  keyPlaceholder,
  valuePlaceholder,
  hint,
  url,
  savedUrl,
  disabled,
  showErrors = false,
  rawJson,
  onRawJsonChange,
}: {
  label: string;
  kind: 'env' | 'headers';
  pairs: ExtensionPair[];
  onPairsChange: (next: ExtensionPair[]) => void;
  keyPlaceholder: string;
  valuePlaceholder: string;
  hint?: string;
  url?: string;
  savedUrl?: string;
  disabled: boolean;
  showErrors?: boolean;
  rawJson?: string;
  onRawJsonChange?: (next: string) => void;
}) {
  const validation = validateExtensionPairs(pairs, kind, { url, savedUrl });
  const visibleError = showErrors ? validation.error : undefined;
  const fallbackInvalid = rawJson !== undefined && pairsFromJson(rawJson).invalidJson;

  if (fallbackInvalid && onRawJsonChange) {
    return <div className="config-kv-editor">
      <Field label={label} error={showErrors ? '当前 JSON 无法解析为键值对象，请修正后切换为表格编辑。' : undefined} hint={hint}>
        <Textarea className="config-service-code" rows={4} value={rawJson} disabled={disabled} spellCheck={false}
          onChange={event => {
            const nextRaw = event.target.value;
            onRawJsonChange(nextRaw);
            const parsed = pairsFromJson(nextRaw);
            if (!parsed.invalidJson) onPairsChange(parsed.pairs);
          }}/>
      </Field>
    </div>;
  }

  return <div className="config-kv-editor" role="group" aria-label={label}>
    {hint && <p className="config-service-hint">{hint}</p>}
    {pairs.length > 0 && <div className="config-kv-list">
      {pairs.map((pair, index) => {
        const rowError = showErrors ? validation.rowErrors[pair.id] : undefined;
        return <div key={pair.id} className="config-kv-item">
          <div className="config-kv-row">
            <Input aria-label={`${label}键名 ${index + 1}`} aria-invalid={rowError ? true : undefined}
              placeholder={keyPlaceholder} value={pair.key} maxLength={200} disabled={disabled} spellCheck={false}
              onChange={event => onPairsChange(pairs.map(item => item.id === pair.id ? { ...item, key: event.target.value } : item))}/>
            <Input aria-label={`${label}值 ${index + 1}`} aria-invalid={rowError && !pair.key.trim() ? undefined : (rowError && /密钥|占位符|换行|4000/.test(rowError) ? true : undefined)}
              placeholder={valuePlaceholder} value={pair.value} maxLength={4000} disabled={disabled} spellCheck={false}
              onChange={event => onPairsChange(pairs.map(item => item.id === pair.id ? { ...item, value: event.target.value } : item))}/>
            <IconButton icon="trash" size={15} variant="ghost" label={`删除${label}第 ${index + 1} 项`} disabled={disabled}
              className="config-kv-remove"
              onClick={() => onPairsChange(pairs.filter(item => item.id !== pair.id))}/>
          </div>
          {rowError && <p className="config-kv-error" role="alert">{rowError}</p>}
        </div>;
      })}
    </div>}
    {visibleError && !Object.keys(validation.rowErrors).length && <p className="config-kv-error" role="alert">{visibleError}</p>}
    <div className="config-kv-actions">
      <Button size="sm" variant="ghost" icon="plus" disabled={disabled}
        onClick={() => onPairsChange([...pairs, createExtensionPair()])}>添加一项</Button>
    </div>
  </div>;
}

export function ExtensionFields({
  kind,
  transport = 'stdio',
  officialSkill,
  group,
  name,
  onName,
  command,
  onCommand,
  args,
  managed,
  env,
  onEnv,
  envPairs,
  onEnvPairs,
  url = '',
  savedUrl,
  onUrl,
  headers = '{}',
  onHeaders,
  headerPairs,
  onHeaderPairs,
  source,
  onSource,
  busy,
  creating,
  showErrors = false,
}: {
  kind: 'mcp' | 'skill';
  transport?: McpTransport;
  officialSkill?: boolean;
  group?: string;
  name: string;
  onName: (value: string) => void;
  command: string;
  onCommand?: (value: string) => void;
  args?: string[];
  managed?: boolean;
  env: string;
  onEnv: (value: string) => void;
  envPairs?: ExtensionPair[];
  onEnvPairs?: (next: ExtensionPair[]) => void;
  url?: string;
  savedUrl?: string;
  onUrl?: (value: string) => void;
  headers?: string;
  onHeaders?: (value: string) => void;
  headerPairs?: ExtensionPair[];
  onHeaderPairs?: (next: ExtensionPair[]) => void;
  source: string;
  onSource: (value: string) => void;
  busy: boolean;
  creating?: boolean;
  showErrors?: boolean;
}) {
  const [choosing, setChoosing] = useState(false);
  const [chooseError, setChooseError] = useState('');
  const [internalEnvPairs, setInternalEnvPairs] = useState<ExtensionPair[]>(() => pairsFromJson(env).pairs);
  const [internalHeaderPairs, setInternalHeaderPairs] = useState<ExtensionPair[]>(() => pairsFromJson(headers).pairs);
  useEffect(() => {
    if (onEnvPairs) return;
    const parsed = pairsFromJson(env);
    if (!parsed.invalidJson && JSON.stringify(parsed.pairs.map(({ key, value }) => [key, value])) !== JSON.stringify(Object.entries(pairsToRecord(internalEnvPairs)))) {
      setInternalEnvPairs(parsed.pairs);
    }
  }, [env, onEnvPairs]);
  useEffect(() => {
    if (onHeaderPairs) return;
    const parsed = pairsFromJson(headers);
    if (!parsed.invalidJson && JSON.stringify(parsed.pairs.map(({ key, value }) => [key, value])) !== JSON.stringify(Object.entries(pairsToRecord(internalHeaderPairs)))) {
      setInternalHeaderPairs(parsed.pairs);
    }
  }, [headers, onHeaderPairs]);
  const choose = async (files?: File[]) => {
    if (busy || choosing) return;
    setChoosing(true);
    setChooseError('');
    try { const picked = await pickImportPath('skill', files); if (picked) onSource(picked); }
    catch (reason) { setChooseError(errorText(reason)); }
    finally { setChoosing(false); }
  };
  const issues = extensionIssues({ kind, transport, name, command, env, url, savedUrl, headers, source });
  const errorOf = (field: 'name' | 'command' | 'env' | 'url' | 'headers' | 'source') => showErrors ? extensionFieldError(issues, field) : undefined;
  const activeEnvPairs = envPairs ?? internalEnvPairs;
  const updateEnvPairs = (next: ExtensionPair[]) => {
    if (onEnvPairs) onEnvPairs(next);
    else {
      setInternalEnvPairs(next);
      onEnv(JSON.stringify(pairsToRecord(next), null, 2));
    }
  };
  const activeHeaderPairs = headerPairs ?? internalHeaderPairs;
  const updateHeaderPairs = (next: ExtensionPair[]) => {
    if (onHeaderPairs) onHeaderPairs(next);
    else {
      setInternalHeaderPairs(next);
      onHeaders?.(JSON.stringify(pairsToRecord(next), null, 2));
    }
  };
  return <>
    <MediaGroup title="名称" group={group}><div className="config-service-field-one"><Field label="名称" error={errorOf('name')}><Input value={name} maxLength={200} disabled={busy} placeholder={creating ? '起一个好认的名字' : undefined} onChange={event => onName(event.target.value)}/></Field></div></MediaGroup>
    {kind === 'mcp' ? <>
      {!managed && transport === 'streamable-http' ? <>
        <MediaGroup title="服务地址" group={group}><div className="config-service-field-one"><Field label="服务地址" error={errorOf('url')} hint="支持 Streamable HTTP（http:// 或 https://）。"><Input value={url} maxLength={2000} disabled={busy} placeholder="https://example.com/mcp" spellCheck={false} onChange={event => onUrl?.(event.target.value)}/></Field></div></MediaGroup>
        <MediaGroup title="请求头" group={group}><ExtensionPairEditor label="请求头" kind="headers" pairs={activeHeaderPairs} onPairsChange={updateHeaderPairs}
          keyPlaceholder="Authorization" valuePlaceholder="Bearer ..." hint="已保存的敏感值显示为 ***，保留不变即可。"
          url={url} savedUrl={savedUrl} disabled={busy} showErrors={showErrors}
          rawJson={onHeaderPairs ? undefined : headers} onRawJsonChange={onHeaderPairs ? undefined : onHeaders}/></MediaGroup>
      </> : !managed && <>
        <MediaGroup title="启动命令" group={group}><div className="config-service-field-one"><Field label="启动命令" error={errorOf('command')} hint={args?.length ? `启动参数：${args.join(' ')}` : '例如 npx、uvx、node'}><Input value={command} maxLength={1000} disabled={busy} readOnly={!onCommand} placeholder="例如 npx、uvx、node" spellCheck={false} onChange={event => onCommand?.(event.target.value)}/></Field></div></MediaGroup>
        <MediaGroup title="环境变量" group={group}><ExtensionPairEditor label="环境变量" kind="env" pairs={activeEnvPairs} onPairsChange={updateEnvPairs}
          keyPlaceholder="KEY" valuePlaceholder="值" hint="已保存的敏感值显示为 ***，保留不变即可。"
          disabled={busy} showErrors={showErrors}
          rawJson={onEnvPairs ? undefined : env} onRawJsonChange={onEnvPairs ? undefined : onEnv}/></MediaGroup>
      </>}
    </> : officialSkill ? <p className="config-muted">官方内容随应用更新。</p> : <MediaGroup title="来源目录" group={group}><div className="config-service-folder config-service-unlabelled">
      <span className="config-skill-source" title={source}>{source || '尚未选择目录'}</span>
      <Button size="sm" disabled={busy || choosing} {...fileDropProps(choose, busy || choosing)}
        onClick={() => void choose()}>更换来源</Button></div>
      <div className="config-field-feedback">{(chooseError || errorOf('source')) && <p className="config-sheet-error" role="alert">{chooseError || errorOf('source')}</p>}</div>
    </MediaGroup>}
  </>;
}

type DiscoveredSkill = { name: string; description: string; directory: string };
type ToolInfo = { name: string; description: string };

function useToolProbe() {
  const [busy, setBusy] = useState(false);
  const [tools, setTools] = useState<ToolInfo[] | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  function clear() { generation.current++; setBusy(false); setError(''); setTools(null); }
  async function run(body: object) {
    const attempt = ++generation.current;
    setBusy(true); setError(''); setTools(null);
    try {
      const response = await api<{ tools: ToolInfo[] }>('/v1/resources/mcp/probe', { method: 'POST', body });
      if (attempt === generation.current) setTools(response.tools);
    } catch (reason) { if (attempt === generation.current) setError(errorText(reason)); }
    finally { if (attempt === generation.current) setBusy(false); }
  }
  useEffect(() => () => { generation.current++; }, []);
  return { busy, tools, error, clear, run, attempt: generation.current };
}

function ToolProbe({ probe, disabled, onTest, managed }: { managed?: boolean; probe: ReturnType<typeof useToolProbe>; disabled: boolean; onTest: () => void }) {
  const { tools, busy, error, attempt } = probe;
  return <div>
    <div className="config-actions">
      <Button size="sm" busy={busy} disabled={disabled} onClick={onTest}>{managed ? '查看工具' : '测试连接'}</Button>
    </div>
    <ProbeFeedback busy={busy} notice={error ? { role: 'alert', text: error } : tools
      ? { role: 'status', text: managed ? `内置 ${tools.length} 个工具` : `连接成功，发现 ${tools.length} 个工具`, attempt } : null}/>
    {!!tools?.length && <ul className="config-mcp-tool-list">{tools.map(tool => <li key={tool.name}><strong>{tool.name}</strong> {tool.description}</li>)}</ul>}
  </div>;
}

export function SavedMcpProbe({ resourceId, enabled, managed }: { resourceId: string; enabled: boolean; managed: boolean }) {
  const probe = useToolProbe();
  return <ToolProbe probe={probe} managed={managed} disabled={!enabled} onTest={() => void probe.run({ resourceId })}/>;
}

export function ExtensionCreate<R extends { resourceId: string; name: string }>({ kind, active, trigger, dropped, onCancel, onCreated }: {
  kind: 'mcp' | 'skill'; active: boolean; trigger: HTMLElement | null; dropped?: File[];
  onCancel: () => void; onCreated: (resources: R[]) => void;
}) {
  const sheet = useSheet();
  const write = useWrite();
  const id = 'new-extension:' + kind;
  const [headersOpen, setHeadersOpen] = useState(false);
  const [entryMode, setEntryMode] = useState<'json' | 'remote'>('json');
  const [json, setJson] = useState('');
  const [choices, setChoices] = useState<McpDraft[]>([]);
  const [choice, setChoice] = useState('');
  const [transport, setTransport] = useState<McpTransport>('stdio');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState<string[]>([]);
  const [env, setEnv] = useState('{}');
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState('{}');
  const [description, setDescription] = useState('');
  // DL-205：新建纸笺显式提交后才在字段内标错；修正后即时解除。
  const [showErrors, setShowErrors] = useState(false);
  const [source, setSource] = useState('');
  const [skills, setSkills] = useState<DiscoveredSkill[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const probe = useToolProbe();
  const [discovering, setDiscovering] = useState(false);
  const [saving, setSaving] = useState(false);
  const [issue, setIssue] = useState<ReturnType<typeof skillIssue>>();
  const busy = discovering || saving || probe.busy;
  const [error, setError] = useState('');
  const pending = useRef(0);

  useEffect(() => {
    setDiscovering(false); setSaving(false); setShowErrors(false); probe.clear();
    if (active && kind === 'skill') void chooseSkill(true, dropped);
    if (active && kind === 'mcp') sheet.open({ id, title: '添加 MCP', shape: 'full', focusReturn: trigger });
    return () => { pending.current++; };
  }, [active]);

  const effectiveTransport: McpTransport = entryMode === 'remote' ? 'streamable-http' : transport;
  const variables = parseExtensionEnv(env);
  const parsedHeaders = parseExtensionHeaders(headers);
  // 扫描导入的 Skill 名称来自所选技能的 SKILL.md，新建入口不要求手填名称。
  const issues = extensionIssues({
    kind,
    transport: effectiveTransport,
    name,
    command,
    env,
    url,
    headers,
    source,
    nameRequired: kind === 'mcp',
  });
  const fieldInvalid = issues.length > 0;
  const selectionMissing = kind === 'skill' && !fieldInvalid && selected.length === 0;
  const available = !fieldInvalid && (kind === 'mcp' || selected.length > 0);
  const count = kind === 'skill'
    ? selected.length
    : entryMode === 'remote'
      ? Number(Boolean(name.trim() || url.trim() || description.trim() || (headers.trim() && headers.trim() !== '{}')))
      : Number(Boolean(json || name || command || url || description.trim()));
  const config = effectiveTransport === 'streamable-http'
    ? { transport: 'streamable-http' as const, url: url.trim(), headers: parsedHeaders ?? {} }
    : { command: command.trim(), args, env: variables ?? {} };
  const canProbe = effectiveTransport === 'streamable-http'
    ? Boolean(!saving && url.trim() && parsedHeaders && !extensionFieldError(issues, 'url'))
    : Boolean(!saving && command.trim() && variables);
  // 修正后即时解除；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (!fieldInvalid && !selectionMissing) setShowErrors(false); }, [fieldInvalid, selectionMissing]);
  const focusFirstError = () => requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]')?.focus({ preventScroll: true });
  }));
  const expandAndFocus = () => {
    setShowErrors(true);
    if (entryMode === 'remote' && extensionFieldError(issues, 'headers')) setHeadersOpen(true);
    if (kind === 'skill' && !fieldInvalid) {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const target = document.querySelector<HTMLElement>('.config-sheet input[type="checkbox"]')
          ?? document.querySelector<HTMLElement>('.config-sheet [data-skill-picker]');
        target?.focus({ preventScroll: true });
      }));
      return;
    }
    focusFirstError();
  };

  function useServer(server?: McpDraft) {
    setChoice(server?.name ?? '');
    setName(server?.name ?? '');
    setDescription(server?.description ?? '');
    if (server?.transport === 'streamable-http') {
      setTransport('streamable-http');
      setUrl(server.url);
      setHeaders(JSON.stringify(server.headers, null, 2));
      setCommand('');
      setArgs([]);
      setEnv('{}');
    } else {
      setTransport('stdio');
      setCommand(server?.command ?? '');
      setArgs(server?.args ?? []);
      setEnv(JSON.stringify(server?.env ?? {}, null, 2));
      setUrl('');
      setHeaders('{}');
    }
    probe.clear();
    setError('');
  }
  function switchEntryMode(next: 'json' | 'remote') {
    if (next === entryMode) return;
    setEntryMode(next);
    setShowErrors(false);
    setError('');
    probe.clear();
    if (next === 'remote') {
      setJson('');
      setChoices([]);
      setChoice('');
      setName('');
      setDescription('');
      setTransport('streamable-http');
      setCommand('');
      setArgs([]);
      setEnv('{}');
      setUrl('');
      setHeaders('{}');
    } else {
      useServer();
    }
  }
  function reset() {
    setHeadersOpen(false); setEntryMode('json'); setJson(''); setChoices([]); useServer(); setSource(''); setSkills([]); setSelected([]);
    setShowErrors(false); setDiscovering(false); setSaving(false); setIssue(undefined); pending.current++;
  }
  function recognize(text: string) {
    setJson(text);
    try {
      const servers = text.trim() ? parseMcpImport(text) : [];
      setChoices(servers); useServer(servers[0]);
    } catch (reason) {
      setChoices([]); useServer(); setError(errorText(reason));
    }
  }
  async function chooseSkill(initial = false, files?: File[]) {
    const seq = ++pending.current;
    setDiscovering(true);
    try {
      const picked = await pickImportPath('skill', files);
      if (seq !== pending.current) return;
      if (!picked) {
        if (initial) onCancel();
        return;
      }
      if (initial) sheet.open({ id, title: '添加技能', shape: 'full', focusReturn: trigger });
      await discover(picked);
    } catch (reason) {
      if (seq !== pending.current) return;
      if (initial) { write.reportResult(errorText(reason), 'warning'); onCancel(); }
      else setError(errorText(reason));
    } finally { if (seq === pending.current) setDiscovering(false); }
  }
  async function discover(picked: string) {
    setShowErrors(false); setIssue(undefined); setSource(picked); setSkills([]); setSelected([]); setError('');
    if (!picked.trim()) return;
    const seq = ++pending.current;
    setDiscovering(true);
    try {
      const result = await api<{ items: DiscoveredSkill[] }>('/v1/resources/skills/discover', { method: 'POST', body: { sourcePath: picked.trim() } });
      if (seq !== pending.current) return;
      setSkills(result.items); setSelected(result.items.length === 1 ? [result.items[0]!.directory] : []);
    } catch (reason) {
      if (seq === pending.current) {
        const issue = skillIssue(reason);
        if (issue) setIssue(issue); else setError(errorText(reason));
      }
    } finally { if (seq === pending.current) setDiscovering(false); }
  }
  async function save() {
    if (busy) return;
    if (!available) { expandAndFocus(); return; }
    const finish = write.beginWrite();
    if (!finish) return;
    setSaving(true); setError('');
    try {
      const resources = kind === 'skill'
        ? (await api<{ items: R[] }>('/v1/resources/skills/import', { method: 'POST', body: { sourcePath: source.trim(), directories: selected } })).items
        : [await api<R>('/v1/resources', { method: 'POST', body: { kind, name: name.trim(), ...(isCommandMcp(config) ? { enabled: false } : {}), config: {
          ...config, description: (description.trim() || probe.tools?.map(tool => tool.description.split('\n')[0] || tool.name).join('；') || '').slice(0, 2000),
        } } })];
      sheet.closeNow(() => { reset(); onCreated(resources); }, resources.map(item => item.name).join('、') + ' 已添加');
    } catch (reason) {
      const issue = kind === 'skill' && skillIssue(reason);
      if (issue) { setIssue(issue); setSelected([]); setSkills([]); }
      else setError(errorText(reason));
    } finally { setSaving(false); finish(); }
  }
  const imported = choices.find(item => item.name === choice);
  return <ServiceSheet id={id} active={active} count={count} busy={busy} onDiscard={() => { reset(); onCancel(); }}
    footer={<ServiceSheetActions creating count={count} busy={saving} invalid={showErrors && (fieldInvalid || selectionMissing)} error={error}
      blockedReason={discovering ? '正在识别技能…' : probe.busy ? '正在探测工具…' : undefined}
      onInvalidSubmit={showErrors && count > 0 && (fieldInvalid || selectionMissing) ? expandAndFocus : undefined}
      onSubmit={() => void save()}/>}>
    {() => kind === 'mcp' ? <>
      <MediaGroup title="配置来源">
        <Field label="添加方式">
          <Select aria-label="添加方式" value={entryMode} disabled={busy} onChange={e => switchEntryMode(e.target.value as 'json' | 'remote')}>
            <option value="json">粘贴配置</option>
            <option value="remote">填写远程地址</option>
          </Select>
        </Field>
        {entryMode === 'json' ? <>
          <Field label="粘贴 MCP 配置" error={showErrors && !imported ? error || '请粘贴 MCP 配置。' : undefined} hint="复制工具作者提供的整段 JSON。"><Textarea aria-label="粘贴 MCP 配置" placeholder={'{"mcpServers": { … }}'} rows={4} value={json} disabled={busy} spellCheck={false} onChange={e => recognize(e.target.value)}/></Field>
          {choices.length > 1 && <Field label="本次添加的工具"><Select aria-label="本次添加的工具" value={choice} disabled={busy} onChange={e => useServer(choices.find(item => item.name === e.target.value))}>{choices.map(item => <option key={item.name}>{item.name}</option>)}</Select></Field>}
          {imported && <p className="config-sheet-note">{imported.transport === 'streamable-http' ? remoteMcpSummary(choice, url, parsedHeaders) : mcpSummary(choice, command, args, variables)}</p>}
        </> : <>
          <Field label="工具名称" error={showErrors ? extensionFieldError(issues, 'name') : undefined}><Input value={name} maxLength={200} disabled={busy} placeholder="起一个好认的名字" onChange={e => setName(e.target.value)}/></Field>
          <Field label="服务地址" error={showErrors ? extensionFieldError(issues, 'url') : undefined}><Input aria-label="服务地址" value={url} maxLength={2000} disabled={busy} placeholder="https://example.com/mcp" spellCheck={false} onChange={e => { probe.clear(); setUrl(e.target.value); }}/></Field>
          <Disclosure title="协议与请求头（选填）" open={headersOpen} onOpenChange={setHeadersOpen} description="使用 Streamable HTTP 和全局网络代理。">
            <Field label="请求头" error={showErrors ? extensionFieldError(issues, 'headers') : undefined} hint="按服务要求填写 JSON，无需鉴权时保留 {}。"><Textarea aria-label="请求头" className="config-service-code" rows={3} value={headers} disabled={busy} placeholder='{"Authorization": "Bearer ..."}' spellCheck={false} onChange={e => { probe.clear(); setHeaders(e.target.value); }}/></Field>
          </Disclosure>
        </>}
      </MediaGroup>
      {entryMode === 'json' && imported && <MediaGroup title="工具配置">
        <Field label="工具名称" error={showErrors ? extensionFieldError(issues, 'name') : undefined}><Input value={name} disabled={busy} onChange={e => setName(e.target.value)}/></Field>
        {imported.transport === 'streamable-http'
          ? Object.entries(imported.headers).filter(([key, initial]) => !initial || SENSITIVE_FIELD.test(key) || personalArgument(initial)).map(([key]) => {
              const currentHeaders = parseExtensionHeaders(headers) ?? imported.headers;
              return <Field key={key} label={key} hint="按远程服务说明填写。"><Input aria-label={key} type={SENSITIVE_FIELD.test(key) ? 'password' : 'text'} value={currentHeaders[key] ?? ''} disabled={busy} onChange={e => { probe.clear(); const cleaned = e.target.value.replace(/[\r\n\0]/g, ''); setHeaders(JSON.stringify({ ...currentHeaders, [key]: cleaned }, null, 2)); }}/></Field>;
            })
          : Object.entries(imported.env).filter(([key, initial]) => !initial || SENSITIVE_FIELD.test(key) || personalArgument(initial)).map(([key]) => {
              const currentEnv = parseExtensionEnv(env) ?? imported.env;
              return <Field key={key} label={key} hint="按工具作者的说明填写。"><Input aria-label={key} type={SENSITIVE_FIELD.test(key) ? 'password' : 'text'} value={currentEnv[key] ?? ''} disabled={busy} onChange={e => { probe.clear(); setEnv(JSON.stringify({ ...currentEnv, [key]: e.target.value }, null, 2)); }}/></Field>;
            })}
      </MediaGroup>}
      {(entryMode === 'remote' || imported) && <MediaGroup title="用途"><Field label="用途"><Input value={description} placeholder="例如：查找百科资料" disabled={busy} onChange={e => setDescription(e.target.value)}/></Field></MediaGroup>}
      {isCommandMcp(config) && <p className="config-sheet-note">{COMMAND_MCP_RISK}。添加后默认停用，需手动启用并绑定角色。</p>}
      <MediaGroup title="工具探测"><ToolProbe probe={probe} disabled={!canProbe}
        onTest={() => void probe.run(config)}/></MediaGroup>
    </> : <MediaGroup title="技能目录">
      <div className="config-service-folder">
        <span className="config-skill-source" title={source}>{source}</span>
        <Button size="sm" data-skill-picker disabled={busy} {...fileDropProps(files => void chooseSkill(false, files), busy)}
          onClick={() => void chooseSkill()}>更换来源</Button>
      </div>
      <div className="config-field-feedback">
        {issue ? <p className="config-sheet-note" role={issue.role}>{issue.text}</p> :
          showErrors && selectionMissing && !discovering ? <p className="config-sheet-error" role="alert">请至少选择一个技能。</p> :
          <p className="config-sheet-note" role="status">{discovering ? '正在识别技能…' : `识别到 ${skills.length} 个技能，已选 ${selected.length} 个。`}</p>}
      </div>
      {skills.map(skill => <label key={skill.directory} className="config-skill-check-row"><Checkbox checked={selected.includes(skill.directory)} disabled={busy}
        onChange={e => setSelected(e.target.checked ? [...selected, skill.directory] : selected.filter(item => item !== skill.directory))}/><span><strong>{skill.name}</strong><small>{skill.description}</small></span></label>)}
    </MediaGroup>}
  </ServiceSheet>;
}
