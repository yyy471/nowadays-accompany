import { useEffect, useRef, useState } from 'react';
import { Button, fileDropProps } from '../../ui';
import { errorText } from '../../lib/error-text';
import { pickImport } from './import-source';
import { useWrite } from './write-runner';

export type RoleSource = { kind: 'path'; path: string } | { kind: 'files'; files: File[]; path?: string };

export function useRolePicker(onPick: (source: RoleSource) => void, onError?: (message: string) => void) {
  const request = useRef<AbortController | null>(null);
  const write = useWrite();
  useEffect(() => () => request.current?.abort(), []);
  return async (dropped?: File[], report = onError) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    try {
      const result = await pickImport('role', dropped);
      if (!result || controller.signal.aborted) return;
      if (result.files?.length) {
        const files = result.files.map(file => new File([file.data], file.name));
        onPick({ kind: 'files', files, path: result.path });
      } else {
        const path = result.directory ?? result.path;
        if (path) onPick({ kind: 'path', path });
      }
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (report) report(errorText(reason));
      else write.reportResult(errorText(reason), 'warning');
    } finally {
      request.current = null;
    }
  };
}

export function RoleSourceButton({ label, disabled, onPick, onError }: {
  label: string;
  disabled: boolean;
  onPick: (source: RoleSource) => void;
  onError?: (message: string) => void;
}) {
  const choose = useRolePicker(onPick, onError);
  return <Button size="sm" icon="folder" disabled={disabled} title="选择或拖入文件、文件夹，可多选阶段文档"
    {...fileDropProps(files => void choose(files), disabled)} onClick={() => void choose()}>{label}</Button>;
}

type ImportState =
  | { kind: 'card'; source: RoleSource }
  | { kind: 'materials'; path: string; cardFile?: File }
  | { kind: 'transfer'; path: string };

/** 无论入口是角色管理还是新建角色，单卡（含无路径的拖入文件）都走同一角色卡导入体验；单文件 JSON 交给材料识别器分流。 */
export function useRoleImport(entry: 'status' | 'create') {
  const [current, setCurrent] = useState<ImportState | null>(null);
  const [version, setVersion] = useState(0);
  void entry;
  function showMaterials(path: string, cardFile?: File) {
    setVersion(previous => previous + 1);
    setCurrent({ kind: 'materials', path, cardFile });
  }
  function pick(source: RoleSource) {
    if (source.kind === 'path') {
      showMaterials(source.path);
      return;
    }
    if (!source.files.length) return;
    const file = source.files[0]!;
    if (source.files.length > 1 || !/\.json$/i.test(file.name)) {
      setCurrent({ kind: 'card', source });
      return;
    }
    if (source.path) {
      showMaterials(source.path, file);
      return;
    }
    setCurrent({ kind: 'card', source });
  }
  const chooseSource = useRolePicker(pick);
  const card = current?.kind === 'materials' ? current.cardFile : undefined;
  return {
    current, pick, chooseSource, version,
    openCard: card ? () => setCurrent({ kind: 'card', source: { kind: 'files', files: [card], path: current?.kind === 'materials' ? current.path : undefined } }) : undefined,
    openTransfer: (path: string) => setCurrent({ kind: 'transfer', path }),
    useMaterials: (path: string) => showMaterials(path),
    close: () => setCurrent(null),
  };
}

export function ImportFeedback({ error, hint, warnings = [] }: {
  error: string;
  hint?: string;
  warnings?: string[];
}) {
  return <div className="role-import-feedback" key={error || hint} tabIndex={error ? 0 : undefined}>
    {error ? <p className="role-transfer-error" role="alert">{error}</p>
      : hint && <p className="role-transfer-notice" role="status">{hint}</p>}
    {error && warnings.length > 0 && <details>
      <summary>查看导入处理明细（{warnings.length} 项）</summary>
      <ul>{warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
    </details>}
  </div>;
}
