import { createContext, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { ImportFeedback, RoleSourceButton, useRolePicker, type RoleSource } from './RoleImportSource';
import { Button, Field, fileDropProps, Modal, Select, StatusDot } from '../../ui';
import {
  canApplyTransfer,
  candidatesForBinding,
  transferCapabilityLabel,
  transferRelationMeta,
  type TransferApplyResult,
  type TransferChoice,
  type TransferPreview
} from './role-transfer';
import { useWrite } from './write-runner';
import '../../styles/role-transfer-workspace.css';

type TransferCatalogs = {
  resources: Array<{ resourceId: string; kind: string; name: string }>;
  voiceServices: Array<{ serviceId: string; name: string }>;
  imageServices: Array<{ serviceId: string; name: string }>;
};

const OUTCOME_LABELS: Record<TransferApplyResult['outcome'], string> = {
  published: '已导入角色包',
  'kept-local': '已保留本机时间线',
  unchanged: '本机已是最新无需变更'
};

/** 资源缺少可读名称时给出友好占位，避免下拉与绑定行出现空白。 */
function resourceLabel(name: string | null | undefined, fallbackId: string): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed;
  const id = fallbackId.trim();
  return id ? `未命名资源（${id}）` : '未命名资源';
}

type RoleTransferModalProps = TransferCatalogs & {
  open: boolean;
  initialFile: string;
  onPick: (source: RoleSource) => void;
  onClose: () => void;
  onImported?: () => void | Promise<void>;
  onActivityChanged?: () => void;
};

/** 各材料入口复用同一迁移预检和授权，不离开原草稿。 */
export const TransferContext = createContext<TransferCatalogs & Pick<RoleTransferModalProps, 'onImported' | 'onActivityChanged'> | null>(null);

/** 「导入角色包」向导：选择文件 → 预检 → 停止角色 / 绑定映射 / 时间线选择 → 应用。 */
export function RoleTransferModal({ open, initialFile, onPick, onClose, onImported, onActivityChanged, resources, voiceServices, imageServices }: RoleTransferModalProps) {
  const file = initialFile;
  const [preview, setPreview] = useState<TransferPreview | null>(null);
  const [choice, setChoice] = useState<TransferChoice | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [phase, setPhase] = useState<'idle' | 'preflight' | 'apply' | 'stop'>('idle');
  const [error, setError] = useState('');
  const drop = useRolePicker(onPick, setError);
  const [result, setResult] = useState<TransferApplyResult | null>(null);
  const sequence = useRef(0);
  const busy = phase !== 'idle';

  useEffect(() => {
    if (!open) return;
    sequence.current += 1;
    setPreview(null);
    setChoice(null);
    setMapping({});
    setPhase('idle');
    setError('');
    setResult(null);
    if (initialFile) void runPreflight({}, initialFile);
  }, [open, initialFile]);

  const runPreflight = async (nextMapping: Record<string, string> = mapping, targetFile: string = file) => {
    const target = targetFile.trim();
    if (!target) {
      setError('请重新选择角色包文件。');
      return;
    }
    const current = ++sequence.current;
    setPhase('preflight');
    setError('');
    try {
      const body: { file: string; mapping?: Record<string, string> } = { file: target };
      if (Object.keys(nextMapping).length > 0) body.mapping = nextMapping;
      const response = await api<{ preview: TransferPreview }>('/v1/role-transfers/preflight', { method: 'POST', body });
      if (current !== sequence.current) return;
      setPreview(response.preview);
      if (!response.preview.requiresChoice) setChoice(null);
    } catch (reason) {
      if (current !== sequence.current) return;
      setPreview(null);
      setError(errorText(reason));
    } finally {
      if (current === sequence.current) setPhase('idle');
    }
  };

  const changeMapping = (key: string, value: string) => {
    const next = { ...mapping };
    if (value) next[key] = value;
    else delete next[key];
    setMapping(next);
    void runPreflight(next);
  };

  const stopRole = async () => {
    if (!preview) return;
    setPhase('stop');
    setError('');
    try {
      await api(`/v1/roles/${encodeURIComponent(preview.roleId)}/activity/stop`, { method: 'POST' });
      onActivityChanged?.();
      await runPreflight();
    } catch (reason) {
      setError(errorText(reason));
      setPhase('idle');
    }
  };

  const apply = async () => {
    const gate = canApplyTransfer(preview, choice);
    if (!preview || !gate.allowed) {
      setError(gate.reason);
      return;
    }
    setPhase('apply');
    setError('');
    try {
      const body: { file: string; token: string; mapping?: Record<string, string>; choice?: TransferChoice } = {
        file: file.trim(),
        token: preview.token
      };
      if (Object.keys(mapping).length > 0) body.mapping = mapping;
      if (choice) body.choice = choice;
      const response = await api<{ result: TransferApplyResult }>('/v1/role-transfers/apply', { method: 'POST', body });
      setResult(response.result);
      void onImported?.();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setPhase('idle');
    }
  };

  const gate = canApplyTransfer(preview, choice);
  const relation = preview ? transferRelationMeta(preview.relation) : null;
  const running = Boolean(preview?.localActivityState && preview.localActivityState !== 'stopped');

  return <Modal open={open} title="导入角色包" description="先预检，再确认时间线与资源映射。" className="role-transfer-modal role-transfer-import"
    closeDisabled={busy} onClose={onClose}>
    {result ? <div className="role-transfer-receipt" role="status">
      <strong>{OUTCOME_LABELS[result.outcome]}</strong>
      <p>{result.outcome === 'unchanged' ? '本机已经是角色包中的最新进度。' : '角色列表与活动状态已经刷新，可以继续在角色配置中检查。'}</p>
    </div> : <div className="role-transfer-body" data-autofocus tabIndex={-1} {...fileDropProps(files => void drop(files), busy)}>
      <section className="role-import-origin">
        <div className="role-transfer-file-actions">
          <strong className="role-import-source" title={file}>{file.split(/[\\/]/).at(-1)}</strong>
          <RoleSourceButton label="更换来源" disabled={busy} onPick={onPick} onError={setError}/>
          <Button size="sm" busy={phase === 'preflight'} disabled={busy} onClick={() => void runPreflight()}>重新预检</Button>
        </div>
      </section>

      {preview && relation && <>
        <section className="role-transfer-section">
          <h3>预检结果</h3>
          <strong>{preview.displayName || preview.roleId}</strong>
          <div className="role-transfer-relation">
            <StatusDot status={relation.tone} label={relation.label} />
            <p>{relation.detail}</p>
          </div>
          <p className="role-transfer-notice">{preview.registered ? '本机已登记该角色。' : '本机尚未登记该角色，导入后会新建。'}</p>
        </section>

        {running && <section className="role-transfer-section" aria-live="polite">
          <h3>目标角色正在运行</h3>
          <p className="role-transfer-notice">导入会改写角色数据，请先停止该角色的活动；停止不会丢失已保存的对话与记忆。</p>
          <div className="role-transfer-file-actions">
            <Button size="sm" variant="danger" busy={phase === 'stop'} disabled={busy && phase !== 'stop'} onClick={() => void stopRole()}>停止该角色</Button>
          </div>
        </section>}

        {preview.bindings.length > 0 && <section className="role-transfer-section">
          <h3>绑定映射</h3>
          {preview.unresolved.length > 0 && <p className="role-transfer-notice">仍有 {preview.unresolved.length} 项未映射。选择本机资源后会自动重新预检；也可以先不映射，导入后在角色配置中手动补上。</p>}
          <div className="role-transfer-bindings">
            {preview.bindings.map(binding => {
              const candidates = candidatesForBinding(binding, { resources, voiceServices, imageServices });
              return <div className="role-transfer-binding" key={binding.key}>
                <div>
                  <strong>{transferCapabilityLabel(binding.capability)}</strong>
                  <small title={binding.sourceResourceId}>{resourceLabel(binding.modelName, binding.sourceResourceId)}</small>
                </div>
                <Select aria-label={`${transferCapabilityLabel(binding.capability)}的映射`} value={mapping[binding.key] ?? ''}
                  disabled={busy} onChange={event => changeMapping(binding.key, event.target.value)}>
                  <option value="">暂不映射（导入后手配）</option>
                  {candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{resourceLabel(candidate.name, candidate.id)}</option>)}
                </Select>
              </div>;
            })}
          </div>
        </section>}

        {preview.requiresChoice && <section className="role-transfer-section">
          <h3>时间线选择</h3>
          <div className="role-transfer-choice" role="radiogroup" aria-label="选择要保留的时间线">
            <button type="button" role="radio" aria-checked={choice === 'local'} disabled={busy} onClick={() => setChoice('local')}>
              <strong>保留本机时间线</strong>
              <small>保留本机现有对话与记忆，不写入本次角色包内容。</small>
            </button>
            <button type="button" role="radio" aria-checked={choice === 'package'} disabled={busy} onClick={() => setChoice('package')}>
              <strong>采用角色包时间线</strong>
              <small>以角色包中的进度为准，本机这段分化进度会被替换。</small>
            </button>
          </div>
        </section>}
      </>}
    </div>}
    {!result && <ImportFeedback error={error} hint={phase === 'preflight' ? '正在预检角色包…' : !gate.allowed && preview ? gate.reason : undefined}/>}
    <footer className="ui-dialog-actions">
      {result ? <Button variant="primary" onClick={onClose}>完成</Button> : <>
        <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button variant="primary" busy={phase === 'apply'} disabled={busy || !gate.allowed} onClick={() => void apply()}>确认导入</Button>
      </>}
    </footer>
  </Modal>;
}
