import { createContext, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../../api';
import { errorText } from '../../lib/error-text';
import { ImportFeedback, RoleSourceButton, useRolePicker, type RoleSource } from './RoleImportSource';
import { Button, ControlButton, fileDropProps, Modal, Select, StatusDot, useConfirm } from '../../ui';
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

export type TransferCatalogs = {
  resources: Array<{ resourceId: string; kind: string; name: string }>;
  voiceServices: Array<{ serviceId: string; name: string }>;
  imageServices: Array<{ serviceId: string; name: string }>;
};

const OUTCOME_LABELS: Record<TransferApplyResult['outcome'], string> = {
  published: '已导入迁移包',
  'kept-local': '已保留本机对话进度',
  unchanged: '本机已是最新，无需变更'
};

const CHOICE_OPTIONS: Array<{ value: TransferChoice; title: string; detail: string }> = [
  {
    value: 'local',
    title: '保留本机对话进度',
    detail: '保留本机现有对话与记忆，不写入本次迁移包内容。',
  },
  {
    value: 'package',
    title: '采用迁移包对话进度',
    detail: '以迁移包中的进度为准，本机这段不同的进度会被替换。',
  },
];

/** 资源缺少可读名称时给出友好占位，避免下拉与服务对应行出现空白。 */
function resourceLabel(name: string | null | undefined, fallbackId: string): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed;
  const id = fallbackId.trim();
  return id ? `未命名资源（${id}）` : '未命名资源';
}

type RoleTransferOptions = {
  active: boolean;
  file: string;
  onImported?: () => void | Promise<void>;
  onActivityChanged?: () => void;
};

type RoleTransferModalProps = TransferCatalogs & {
  open: boolean;
  initialFile: string;
  onPick: (source: RoleSource) => void;
  onClose: () => void;
  onImported?: () => void | Promise<void>;
  onActivityChanged?: () => void;
};

/** 各材料入口复用同一迁移检查和授权，不离开当前弹窗或草稿。 */
export const TransferContext = createContext<TransferCatalogs & Pick<RoleTransferModalProps, 'onImported' | 'onActivityChanged'> | null>(null);

/** 迁移检查与导入状态机，供独立弹窗和内嵌导入向导共用。 */
export function useRoleTransfer({ active, file, onImported, onActivityChanged }: RoleTransferOptions) {
  const write = useWrite();
  const confirm = useConfirm();
  const [preview, setPreview] = useState<TransferPreview | null>(null);
  const [choice, setChoice] = useState<TransferChoice | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [phase, setPhase] = useState<'idle' | 'preflight' | 'apply' | 'stop'>('idle');
  const [error, setError] = useState('');
  const [result, setResult] = useState<TransferApplyResult | null>(null);

  const mountedRef = useRef(true);
  const sequenceRef = useRef(0);
  const preflightAbortRef = useRef<AbortController | null>(null);
  const mutationAbortRef = useRef<AbortController | null>(null);
  const busy = phase !== 'idle';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sequenceRef.current += 1;
      preflightAbortRef.current?.abort();
      mutationAbortRef.current?.abort();
    };
  }, []);

  const runPreflight = useCallback(async (nextMapping: Record<string, string> = mapping, targetFile: string = file) => {
    const target = targetFile.trim();
    if (!target) {
      setError('请重新选择迁移包文件。');
      return;
    }
    preflightAbortRef.current?.abort();
    const controller = new AbortController();
    preflightAbortRef.current = controller;
    const current = ++sequenceRef.current;
    setPhase('preflight');
    setError('');
    try {
      const body: { file: string; mapping?: Record<string, string> } = { file: target };
      if (Object.keys(nextMapping).length > 0) body.mapping = nextMapping;
      const response = await api<{ preview: TransferPreview }>('/v1/role-transfers/preflight', {
        method: 'POST',
        signal: controller.signal,
        body,
      });
      if (!mountedRef.current || controller.signal.aborted || current !== sequenceRef.current) return;
      setPreview(response.preview);
      if (!response.preview.requiresChoice) setChoice(null);
    } catch (reason) {
      if (!mountedRef.current || controller.signal.aborted || current !== sequenceRef.current) return;
      setPreview(null);
      setError(errorText(reason));
    } finally {
      if (preflightAbortRef.current === controller) preflightAbortRef.current = null;
      if (mountedRef.current && current === sequenceRef.current) setPhase('idle');
    }
  }, [file, mapping]);

  useEffect(() => {
    if (!active) {
      sequenceRef.current += 1;
      preflightAbortRef.current?.abort();
      return;
    }
    sequenceRef.current += 1;
    setPreview(null);
    setChoice(null);
    setMapping({});
    setPhase('idle');
    setError('');
    setResult(null);
    if (file) void runPreflight({}, file);
  }, [active, file]);

  const changeMapping = (key: string, value: string) => {
    const next = { ...mapping };
    if (value) next[key] = value;
    else delete next[key];
    setMapping(next);
    void runPreflight(next, file);
  };

  const stopRole = async () => {
    if (!preview || busy) return;
    const label = preview.displayName || preview.roleId;
    const accepted = await confirm({
      title: '停止角色活动',
      description: `导入前需要停止「${label}」的活动。已保存的对话与记忆不会丢失。`,
      confirmLabel: '停止并继续检查',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!accepted || !mountedRef.current) return;
    const finish = write.beginWrite([preview.roleId], false);
    if (!finish) {
      setError('正在执行其他写入操作，请稍后再试。');
      return;
    }
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setPhase('stop');
    setError('');
    let stopped = false;
    try {
      await api(`/v1/roles/${encodeURIComponent(preview.roleId)}/activity/stop`, {
        method: 'POST',
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      stopped = true;
      onActivityChanged?.();
    } catch (reason) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setError(errorText(reason));
    } finally {
      if (mutationAbortRef.current === controller) mutationAbortRef.current = null;
      finish();
      if (mountedRef.current && !controller.signal.aborted && !stopped) setPhase('idle');
    }
    if (stopped && mountedRef.current && !controller.signal.aborted) {
      await runPreflight(mapping, file);
    }
  };

  const apply = async () => {
    const gate = canApplyTransfer(preview, choice);
    if (!preview || !gate.allowed || busy) {
      if (!gate.allowed) setError(gate.reason);
      return;
    }
    if (preview.requiresChoice && choice === 'package') {
      const label = preview.displayName || preview.roleId;
      const accepted = await confirm({
        title: '采用迁移包对话进度',
        description: `确认后，「${label}」在本机的不同对话进度将被迁移包内容替换，此操作无法撤销。`,
        confirmLabel: '确认替换并导入',
        cancelLabel: '返回',
        tone: 'danger',
      });
      if (!accepted || !mountedRef.current) return;
    }
    const finish = write.beginWrite([], false);
    if (!finish) {
      setError('正在执行其他写入操作，请稍后再试。');
      return;
    }
    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setPhase('apply');
    setError('');
    try {
      const body: { file: string; token: string; mapping?: Record<string, string>; choice?: TransferChoice } = {
        file: file.trim(),
        token: preview.token,
      };
      if (Object.keys(mapping).length > 0) body.mapping = mapping;
      if (choice) body.choice = choice;
      const response = await api<{ result: TransferApplyResult }>('/v1/role-transfers/apply', {
        method: 'POST',
        signal: controller.signal,
        body,
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      setResult(response.result);
      write.reportResult(OUTCOME_LABELS[response.result.outcome]);
      void onImported?.();
    } catch (reason) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setError(errorText(reason));
    } finally {
      if (mutationAbortRef.current === controller) mutationAbortRef.current = null;
      finish();
      if (mountedRef.current && !controller.signal.aborted) setPhase('idle');
    }
  };

  const gate = canApplyTransfer(preview, choice);
  return {
    preview,
    choice,
    setChoice,
    mapping,
    phase,
    busy,
    error,
    setError,
    result,
    gate,
    runPreflight,
    changeMapping,
    stopRole,
    apply,
  };
}

export type RoleTransferState = ReturnType<typeof useRoleTransfer>;

export function RoleTransferBody({ state, file, onPick, resources, voiceServices, imageServices }: TransferCatalogs & {
  state: RoleTransferState;
  file: string;
  onPick: (source: RoleSource) => void;
}) {
  const { preview, choice, setChoice, mapping, phase, busy, setError, result, runPreflight, changeMapping, stopRole } = state;
  const drop = useRolePicker(onPick, setError);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const relation = preview ? transferRelationMeta(preview.relation) : null;
  const running = Boolean(preview?.localActivityState && preview.localActivityState !== 'stopped');

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (busy) return;
    const currentIndex = Math.max(0, CHOICE_OPTIONS.findIndex(item => item.value === choice));
    let nextIndex = -1;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % CHOICE_OPTIONS.length;
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + CHOICE_OPTIONS.length) % CHOICE_OPTIONS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = CHOICE_OPTIONS.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const target = CHOICE_OPTIONS[nextIndex]!;
    setChoice(target.value);
    radioRefs.current[nextIndex]?.focus();
  };

  if (result) {
    return <div className="role-transfer-receipt" role="status">
      <strong>{OUTCOME_LABELS[result.outcome]}</strong>
      <p>{result.outcome === 'unchanged' ? '本机已经是迁移包中的最新进度。' : '角色列表与活动状态已经刷新，可以继续在角色配置中检查。'}</p>
    </div>;
  }

  return <div className="role-transfer-body" data-autofocus tabIndex={-1} {...fileDropProps(files => void drop(files), busy)}>
    <section className="role-import-origin">
      <div className="role-transfer-file-actions">
        <strong className="role-import-source" title={file}>{file.split(/[\\/]/).at(-1)}</strong>
        <RoleSourceButton label="更换来源" disabled={busy} onPick={onPick} onError={setError}/>
        <Button size="sm" busy={phase === 'preflight'} disabled={busy} onClick={() => void runPreflight()}>重新检查</Button>
      </div>
    </section>

    {preview && relation && <>
      <section className="role-transfer-section">
        <h3>检查结果</h3>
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
        <h3>服务对应关系</h3>
        {preview.unresolved.length > 0 && <p className="role-transfer-notice">仍有 {preview.unresolved.length} 项未对应。选择本机服务后会自动重新检查；也可以稍后在角色配置中手动补上。</p>}
        <div className="role-transfer-bindings">
          {preview.bindings.map(binding => {
            const candidates = candidatesForBinding(binding, { resources, voiceServices, imageServices });
            return <div className="role-transfer-binding" key={binding.key}>
              <div>
                <strong>{transferCapabilityLabel(binding.capability)}</strong>
                <small title={binding.sourceResourceId}>{resourceLabel(binding.modelName, binding.sourceResourceId)}</small>
              </div>
              <Select aria-label={`${transferCapabilityLabel(binding.capability)}的对应服务`} value={mapping[binding.key] ?? ''}
                disabled={busy} onChange={event => changeMapping(binding.key, event.target.value)}>
                <option value="">稍后手动配置</option>
                {candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{resourceLabel(candidate.name, candidate.id)}</option>)}
              </Select>
            </div>;
          })}
        </div>
      </section>}

      {preview.requiresChoice && <section className="role-transfer-section">
        <h3>对话进度选择</h3>
        <div className="role-transfer-choice" role="radiogroup" aria-label="选择要保留的对话进度" onKeyDown={handleRadioKeyDown}>
          {CHOICE_OPTIONS.map((option, index) => {
            const checked = choice === option.value;
            const tabIndex = choice ? (checked ? 0 : -1) : (index === 0 ? 0 : -1);
            return <ControlButton
              key={option.value}
              ref={node => { radioRefs.current[index] = node; }}
              role="radio"
              aria-checked={checked}
              tabIndex={tabIndex}
              disabled={busy}
              className="role-transfer-choice-option"
              onClick={() => setChoice(option.value)}
            >
              <strong>{option.title}</strong>
              <small>{option.detail}</small>
            </ControlButton>;
          })}
        </div>
      </section>}
    </>}
  </div>;
}

export function RoleTransferFooter({ state, onClose }: { state: RoleTransferState; onClose: () => void }) {
  const { preview, phase, busy, error, result, gate, apply } = state;
  return <>
    {!result && <ImportFeedback error={error} hint={phase === 'preflight' ? '正在检查迁移内容…' : !gate.allowed && preview ? gate.reason : undefined}/>}
    <footer className="ui-dialog-actions">
      {result ? <Button variant="primary" onClick={onClose}>完成</Button> : <>
        <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
        <Button variant="primary" busy={phase === 'apply'} disabled={busy || !gate.allowed} onClick={() => void apply()}>确认导入</Button>
      </>}
    </footer>
  </>;
}

/** 独立「导入角色」迁移弹窗：检查迁移内容 → 停止角色 / 服务对应关系 / 对话进度选择 → 导入。 */
export function RoleTransferModal({ open, initialFile, onPick, onClose, onImported, onActivityChanged, resources, voiceServices, imageServices }: RoleTransferModalProps) {
  const state = useRoleTransfer({ active: open, file: initialFile, onImported, onActivityChanged });
  return <Modal open={open} title="导入角色" description="先检查迁移内容，再确认对话进度与服务对应关系。"
    className="role-transfer-modal role-transfer-import" closeDisabled={state.phase === 'apply' || state.phase === 'stop'} onClose={onClose}>
    <RoleTransferBody state={state} file={initialFile} onPick={onPick}
      resources={resources} voiceServices={voiceServices} imageServices={imageServices}/>
    <RoleTransferFooter state={state} onClose={onClose}/>
  </Modal>;
}
