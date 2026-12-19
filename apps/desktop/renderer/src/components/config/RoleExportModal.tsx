import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../../api';
import { errorText } from '../../lib/error-text';
import { Button, Modal } from '../../ui';
import { exportDirectoryTree, type ExportDirectory, type ExportModule, type ModuleExportPreview } from './role-module-export';
import { useWrite } from './write-runner';
import '../../styles/role-transfer-workspace.css';

function DirectoryEntries({ entries, emptyModules }: { entries: ExportDirectory; emptyModules?: ReactNode }) {
  return <>{Array.from(entries, ([name, children]) => <li key={name}>
    {name}{children && <>/<ul><DirectoryEntries entries={children}/>{emptyModules}</ul></>}
  </li>)}</>;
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
      if (!signal.aborted) setError('预览已更新，请核对目录后重新确认。');
      return;
    }
    if (!signal.aborted) {
      write.reportResult('已导出角色包');
      onClose();
    }
  }

  return <Modal open title="导出角色包" description={role.displayName || role.roleId}
    className="role-transfer-modal role-module-export" closeDisabled={busy} onClose={onClose}>
    <div className="role-transfer-body">
      {preview ? <section className="role-transfer-section">
        <h3 ref={previewHeading} tabIndex={-1}>目录预览</h3>
        {preview.notices?.map((message, index) => <p key={index} className="role-transfer-notice">{message}</p>)}
        <ul className="role-export-tree" aria-label="预计写出的目录">
          <DirectoryEntries entries={exportDirectoryTree(preview.paths)} emptyModules={preview.emptyModules.map(key =>
            <li className="role-export-empty" key={key}>{modules?.find(module => module.key === key)?.label ?? key}（空）</li>
          )}/>
        </ul>
      </section> : modules ? <fieldset ref={selection} className="role-transfer-section role-export-modules" aria-label="导出模块" disabled={busy}>
        {modules.map(module => <label key={module.key}>
          <input type="checkbox" checked={selected.has(module.key)} onChange={event => {
            const checked = event.target.checked;
            setSelected(previous => {
              const next = new Set(previous);
              if (checked) next.add(module.key);
              else next.delete(module.key);
              return next;
            });
            setError('');
          }}/>
          {module.label}
        </label>)}
      </fieldset> : !error && <p role="status">正在读取导出模块…</p>}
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
      </> : modules ? <Button variant="primary" busy={busy} disabled={!selected.size} onClick={() => void run(loadPreview)}>预览导出内容</Button>
        : error && <Button variant="primary" onClick={() => setReload(attempt => attempt + 1)}>重试</Button>}
    </footer>
  </Modal>;
}
