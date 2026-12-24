import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Checkbox, Disclosure, Modal } from '../../ui';
import { exportDirectoryTree, type ExportDirectory, type ExportModule, type ModuleExportPreview } from './role-module-export';
import { useWrite } from './write-runner';
import '../../styles/role-transfer-workspace.css';

const MODULE_DESCRIPTIONS: Record<string, string> = {
  card: '角色设定、阶段结构、开场白与示范对白',
  worldbooks: '角色关联的世界书与条目',
  presets: '对话预设与提示模板',
  outfits: '服装配置与立绘资源',
  voice: '语音参考音频',
  memory: '角色已保存的长期记忆',
  conversations: '历史对话记录',
  diaries: '角色日记与随记',
};

function DirectoryEntries({ entries, emptyModules }: { entries: ExportDirectory; emptyModules?: ReactNode }) {
  return <>{Array.from(entries, ([name, children]) => <li key={name}>
    {name}{children && <>/<ul><DirectoryEntries entries={children}/>{emptyModules}</ul></>}
  </li>)}</>;
}

/** 按目录顶层汇总各模块文件数，便于预览阶段快速核对。 */
function summarizeExportModules(preview: ModuleExportPreview, modules: ExportModule[] | null) {
  const counts = new Map<string, number>();
  for (const rawPath of preview.paths) {
    const parts = rawPath.split('/').filter(Boolean);
    const key = parts[0] === 'nowadays-files' ? (parts[1] ?? 'manifest.json') : (parts[0] ?? rawPath);
    if (key === 'manifest.json') continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const emptySet = new Set(preview.emptyModules);
  const labelFor = (key: string) => modules?.find(module => module.key === key)?.label ?? key;
  const rows: Array<{ key: string; label: string; summary: string; empty: boolean }> = [];
  const seen = new Set<string>();
  for (const [key, count] of counts) {
    seen.add(key);
    rows.push({ key, label: labelFor(key), summary: `${count} 个文件`, empty: false });
  }
  for (const key of emptySet) {
    if (seen.has(key)) continue;
    rows.push({ key, label: labelFor(key), summary: '暂无内容，导出时留空', empty: true });
  }
  return rows;
}

export function RoleExportModal({ role, onClose }: { role: { roleId: string; displayName: string }; onClose: () => void }) {
  const write = useWrite();
  const [modules, setModules] = useState<ExportModule[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<ModuleExportPreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const operation = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const selection = useRef<HTMLFieldSetElement>(null);
  const focusSelection = useRef(false);
  const endpoint = `/v1/roles/${encodeURIComponent(role.roleId)}/transfer/export`;

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api<{ modules: ExportModule[] }>(endpoint, { signal: controller.signal }).then(response => {
      if (controller.signal.aborted) return;
      setModules(response.modules);
      setSelected(new Set(response.modules.filter(module => module.defaultSelected).map(module => module.key)));
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errorText(reason));
    });
    return () => {
      controller.abort();
      operation.current?.abort();
    };
  }, [endpoint, reload]);

  useEffect(() => {
    if (preview) previewHeading.current?.focus();
    else if (focusSelection.current) {
      focusSelection.current = false;
      selection.current?.querySelector('input')?.focus();
    }
  }, [preview]);

  const summaryRows = useMemo(
    () => preview ? summarizeExportModules(preview, modules) : [],
    [preview, modules],
  );

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    try {
      await action(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorText(reason));
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function loadPreview(signal: AbortSignal) {
    const response = await api<{ preview: ModuleExportPreview }>(endpoint, {
      method: 'POST', signal,
      body: { action: 'preview', modules: (modules ?? []).filter(module => selected.has(module.key)).map(module => module.key) }
    });
    if (!signal.aborted) setPreview(response.preview);
  }

  async function confirm(signal: AbortSignal) {
    if (!preview) return;
    const picker = window.nowadaysDesk?.chooseRoleExportDirectory;
    if (!picker) throw new Error('当前环境无法打开目录选择窗口。');
    const destination = await picker();
    if (!destination || signal.aborted) return;
    try {
      await api(endpoint, { method: 'POST', signal, body: { action: 'confirm', previewId: preview.previewId, destination } });
    } catch (reason) {
      if (!(reason instanceof ApiError) || reason.code !== 'ROLE_MODULE_EXPORT_PREVIEW_EXPIRED') throw reason;
      setPreview(null);
      await loadPreview(signal);
      if (!signal.aborted) setError('预览已更新，请核对内容后重新确认。');
      return;
    }
    if (!signal.aborted) {
      write.reportResult('已导出角色资料');
      onClose();
    }
  }

  const allSelected = Boolean(modules?.length && selected.size === modules.length);
  const noneSelected = selected.size === 0;

  return <Modal open title="导出角色" description={role.displayName || role.roleId}
    className="role-transfer-modal role-module-export" closeDisabled={busy} onClose={onClose}>
    <div className="role-transfer-body">
      {preview ? <section className="role-transfer-section">
        <h3 ref={previewHeading} tabIndex={-1}>导出内容摘要</h3>
        {preview.notices?.map((message, index) => <p key={index} className="role-transfer-notice">{message}</p>)}
        {summaryRows.length > 0 && <ul className="role-export-summary" aria-label="本次导出的模块摘要">
          {summaryRows.map(row => <li key={row.key} className="role-export-summary-row">
            <strong>{row.label}</strong>
            <span className={row.empty ? 'role-export-empty' : undefined}>{row.summary}</span>
          </li>)}
        </ul>}
        <p className="role-transfer-notice">共 {preview.paths.length} 个文件，确认后将写出到所选目录下的 nowadays-files 文件夹。</p>
        <Disclosure title="查看导出文件明细" headingLevel={4}>
          <ul className="role-export-tree" aria-label="预计写出的目录">
            <DirectoryEntries entries={exportDirectoryTree(preview.paths)} emptyModules={preview.emptyModules.map(key =>
              <li className="role-export-empty" key={key}>{modules?.find(module => module.key === key)?.label ?? key}（空）</li>
            )}/>
          </ul>
        </Disclosure>
      </section> : modules ? <fieldset ref={selection} className="role-transfer-section role-export-modules" aria-label="导出内容" disabled={busy}>
        <div className="role-export-toolbar">
          <span className="role-transfer-notice">已选 {selected.size} / {modules.length} 项</span>
          <div className="role-export-quick-actions">
            <Button size="sm" variant="ghost" disabled={busy || allSelected} onClick={() => {
              setSelected(new Set(modules.map(module => module.key)));
              setError('');
            }}>全选</Button>
            <Button size="sm" variant="ghost" disabled={busy || noneSelected} onClick={() => {
              setSelected(new Set());
              setError('');
            }}>清空</Button>
          </div>
        </div>
        {modules.map(module => {
          const description = MODULE_DESCRIPTIONS[module.key];
          return <label key={module.key} className="role-export-module-row">
            <Checkbox checked={selected.has(module.key)} onChange={event => {
              const checked = event.target.checked;
              setSelected(previous => {
                const next = new Set(previous);
                if (checked) next.add(module.key);
                else next.delete(module.key);
                return next;
              });
              setError('');
            }}/>
            <span className="role-export-module-text">
              <strong>{module.label}</strong>
              {description && <small>{description}</small>}
            </span>
          </label>;
        })}
      </fieldset> : !error && <p role="status">正在读取导出内容…</p>}
      {error && <p className="role-transfer-error" role="alert">{error}</p>}
    </div>
    <footer className="ui-dialog-actions">
      {preview ? <>
        <Button variant="ghost" disabled={busy} onClick={() => {
          focusSelection.current = true;
          setError('');
          setPreview(null);
        }}>返回</Button>
        <Button variant="primary" busy={busy} onClick={() => void run(confirm)}>选择位置并导出</Button>
      </> : modules ? <>
        <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button variant="primary" busy={busy} disabled={!selected.size} onClick={() => void run(loadPreview)}>预览导出内容</Button>
      </> : error && <>
        <Button variant="ghost" onClick={onClose}>取消</Button>
        <Button variant="primary" onClick={() => setReload(attempt => attempt + 1)}>重试</Button>
      </>}
    </footer>
  </Modal>;
}
