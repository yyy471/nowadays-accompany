import '../../styles/role-transfer-workspace.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, apiUpload } from '../../api';
import { errorText } from '../../lib/error-text';
import type {
  NowadaysStageCardSet,
  RoleCardCommitResult,
  RoleCardParsePreview,
} from '../../types';
import { Button, Checkbox, Field, Input, Modal, Select } from '../../ui';
import { savedModelNameOf, type Resource } from './settings-shared';
import { useWrite } from './write-runner';

export type RoleCardImportModalProps = {
  open: boolean;
  mode: 'create' | 'reimport';
  roleId?: string;
  expectedRevision?: number;
  defaultResourceId?: string;
  defaultModelName?: string;
  resources: Resource[];
  onClose: () => void;
  onSuccess: (result: RoleCardCommitResult) => void | Promise<void>;
};

const FORMAT_LABELS: Record<RoleCardParsePreview['detectedFormat'], string> = {
  nowadays_json: 'Nowadays 多阶段 JSON',
  structured_markdown: '结构化 Markdown 阶段卡',
  sillytavern_v2_v3: 'SillyTavern V2/V3 JSON',
  sillytavern_png: 'SillyTavern PNG 角色卡',
  plain_markdown: '自由文本无损导入',
};

export function RoleCardImportModal({
  open,
  mode,
  roleId,
  expectedRevision,
  defaultResourceId,
  defaultModelName,
  resources,
  onClose,
  onSuccess,
}: RoleCardImportModalProps) {
  const write = useWrite();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const parseSeqRef = useRef(0);
  const assistAbortRef = useRef<AbortController | null>(null);

  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [preview, setPreview] = useState<RoleCardParsePreview | null>(null);
  const [cardSet, setCardSet] = useState<NowadaysStageCardSet | null>(null);
  const [preAssistSet, setPreAssistSet] = useState<NowadaysStageCardSet | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [displayNameEdited, setDisplayNameEdited] = useState(false);
  const [importWorldbook, setImportWorldbook] = useState(true);
  const [usePngPortrait, setUsePngPortrait] = useState(true);
  const [parsing, setParsing] = useState(false);
  const [assisting, setAssisting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const modelResources = useMemo(
    () => resources.filter(item => item.kind === 'model' && item.enabled),
    [resources],
  );
  const [assistResourceId, setAssistResourceId] = useState('');
  const [assistModelName, setAssistModelName] = useState('');

  useEffect(() => {
    if (!open) {
      assistAbortRef.current?.abort();
      assistAbortRef.current = null;
      return;
    }
    parseSeqRef.current += 1;
    setSelectedFiles([]);
    setPreview(null);
    setCardSet(null);
    setPreAssistSet(null);
    setDisplayName('');
    setDisplayNameEdited(false);
    setImportWorldbook(true);
    setUsePngPortrait(true);
    setParsing(false);
    setAssisting(false);
    setSubmitting(false);
    setError('');
    const preferred =
      (defaultResourceId && modelResources.find(item => item.resourceId === defaultResourceId)) ||
      modelResources[0];
    if (preferred) {
      setAssistResourceId(preferred.resourceId);
      setAssistModelName(
        (preferred.resourceId === defaultResourceId && defaultModelName?.trim()) ||
          savedModelNameOf(preferred),
      );
    } else {
      setAssistResourceId('');
      setAssistModelName('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (assistResourceId && modelResources.some(item => item.resourceId === assistResourceId)) {
      return;
    }
    const preferred =
      (defaultResourceId && modelResources.find(item => item.resourceId === defaultResourceId)) ||
      modelResources[0];
    if (preferred) {
      setAssistResourceId(preferred.resourceId);
      setAssistModelName(
        (preferred.resourceId === defaultResourceId && defaultModelName?.trim()) ||
          savedModelNameOf(preferred),
      );
    } else {
      setAssistResourceId('');
      setAssistModelName('');
    }
  }, [open, modelResources, assistResourceId, defaultResourceId, defaultModelName]);

  const busy = parsing || assisting || submitting;

  const previewFiles = async (files: File[]) => {
    const seq = ++parseSeqRef.current;
    setSelectedFiles(files);
    setPreview(null);
    setCardSet(null);
    setPreAssistSet(null);
    setError('');
    if (!files.length) {
      setParsing(false);
      return;
    }
    setParsing(true);
    try {
      const form = new FormData();
      for (const file of files) {
        form.append('files', file, file.name);
      }
      const res = await apiUpload<RoleCardParsePreview>('/v1/role-cards/parse', form);
      if (parseSeqRef.current !== seq) return;
      setPreview(res);
      setCardSet(res.stageCardSet);
      setDisplayName(res.stageCardSet.name);
      setDisplayNameEdited(false);
      setImportWorldbook(res.worldbooks.length > 0);
      setUsePngPortrait(res.portrait !== null);
    } catch (reason) {
      if (parseSeqRef.current !== seq) return;
      setError(errorText(reason));
    } finally {
      if (parseSeqRef.current === seq) setParsing(false);
    }
  };

  const runAssistNormalize = async () => {
    if (!preview || !cardSet || busy) return;
    if (!assistResourceId || !assistModelName.trim()) {
      setError('请先选择已启用的模型服务与模型 ID。');
      return;
    }
    setError('');
    setAssisting(true);
    const controller = new AbortController();
    assistAbortRef.current = controller;
    try {
      const textParts: string[] = [];
      for (const file of selectedFiles) {
        if (!file.name.toLowerCase().endsWith('.png')) {
          textParts.push(await file.text());
        }
      }
      const rawText =
        textParts.join('\n\n---\n\n').trim() ||
        JSON.stringify(cardSet, null, 2);
      const result = await api<{ stageCardSet: NowadaysStageCardSet; summaryText: string }>(
        '/v1/role-cards/assist-normalize',
        {
          method: 'POST',
          signal: controller.signal,
          body: {
            rawText,
            fileName: selectedFiles[0]?.name,
            resourceId: assistResourceId,
            modelName: assistModelName.trim(),
            ...(mode === 'reimport' && roleId ? { roleId } : {}),
          },
        },
      );
      setPreAssistSet(prev => prev ?? cardSet);
      setCardSet(result.stageCardSet);
      if ((!displayName.trim() || !displayNameEdited) && result.stageCardSet.name.trim()) {
        setDisplayName(result.stageCardSet.name);
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(errorText(reason));
      }
    } finally {
      if (assistAbortRef.current === controller) assistAbortRef.current = null;
      setAssisting(false);
    }
  };

  const handleCommit = async () => {
    if (!preview || !cardSet || busy) return;
    if (!displayName.trim()) {
      setError('请填写角色显示名。');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      let commitResult: RoleCardCommitResult | undefined;
      const endpoint =
        mode === 'reimport' && roleId
          ? `/v1/roles/${encodeURIComponent(roleId)}/import-card`
          : '/v1/roles/import-card';
      const run = await write.runWrite({
        ...(mode === 'reimport' && roleId ? { roleIds: [roleId] } : {}),
        verb: mode === 'reimport' ? '导入替换角色卡' : '导入角色卡',
        announceSuccess: false,
        commit: async () => {
          const form = new FormData();
          if (preview.portrait && usePngPortrait) {
            const portraitFile =
              selectedFiles.find(file => file.name === preview.portrait?.fileName) ??
              selectedFiles.find(file => file.name.toLowerCase().endsWith('.png'));
            if (portraitFile) {
              form.append('portrait', portraitFile, portraitFile.name);
            }
          }
          form.append('stageCardSet', JSON.stringify({ ...cardSet, name: displayName.trim() }));
          form.append('displayName', displayName.trim());
          form.append('importWorldbook', importWorldbook ? 'true' : 'false');
          form.append('usePngPortrait', usePngPortrait ? 'true' : 'false');
          if (preview.worldbooks.length > 0 && importWorldbook) {
            form.append('worldbooks', JSON.stringify(preview.worldbooks));
          }
          if (mode === 'reimport' && expectedRevision !== undefined) {
            form.append('expectedRevision', String(expectedRevision));
          }
          commitResult = await apiUpload<RoleCardCommitResult>(endpoint, form);
        },
      });
      if (!run.ok) {
        setError(run.failure.message);
        return;
      }
      if (commitResult) {
        write.reportResult(mode === 'reimport' ? '已替换角色卡并同步阶段设定' : `已导入角色「${commitResult.role.displayName}」`);
        onClose();
        await onSuccess(commitResult);
      }
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={mode === 'reimport' ? '导入替换角色卡' : '导入角色卡'}
      description="支持 Nowadays JSON、单/多选 Markdown 阶段卡、SillyTavern V2/V3 JSON 与 PNG（含内嵌世界书与立绘）。"
      className="role-transfer-modal role-transfer-import role-card-import-modal"
      closeDisabled={busy}
      onClose={onClose}
    >
      <div className="role-transfer-body">
        <section className="role-transfer-section">
          <div className="role-transfer-file-actions">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".md,.markdown,.txt,.json,.png"
              aria-label="选择角色卡文件"
              disabled={busy}
              className="role-card-file-input"
              onChange={event => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                if (files.length) void previewFiles(files);
              }}
            />
            <Button
              size="sm"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              {selectedFiles.length > 0 ? '重新选择文件…' : '选择文件（支持多选阶段 .md / .json / .png）'}
            </Button>
            {selectedFiles.length > 0 && (
              <span className="role-transfer-notice">
                已选 {selectedFiles.length} 个文件：{selectedFiles.map(f => f.name).join('、')}
              </span>
            )}
          </div>
          {error && !preview && selectedFiles.length > 1 && (
            <ul aria-label="可移除的角色卡文件">
              {selectedFiles.map((file, index) => (
                <li key={`${file.name}:${index}`} className="role-transfer-file-actions">
                  <span>{file.name}</span>
                  <Button
                    size="sm"
                    disabled={busy}
                    aria-label={`移除 ${file.name}`}
                    onClick={() => void previewFiles(selectedFiles.filter((_, itemIndex) => itemIndex !== index))}
                  >
                    移除
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {parsing && <p className="role-transfer-notice" role="status">正在解析角色卡结构…</p>}
        </section>

        {error && <p className="role-transfer-error" role="alert">{error}</p>}

        {preview && cardSet && (
          <>
            <section className="role-transfer-section">
              <div className="role-card-preview-head">
                <strong>识别格式：{FORMAT_LABELS[preview.detectedFormat]}</strong>
                <span>共 {cardSet.stages.length} 个阶段 · {cardSet.greetings.length} 条开场白</span>
              </div>
              <Field label="角色显示名">
                <Input
                  value={displayName}
                  maxLength={200}
                  disabled={busy}
                  onChange={event => {
                    setDisplayName(event.target.value);
                    setDisplayNameEdited(true);
                  }}
                />
              </Field>
              <Field label="默认起始阶段">
                <Select
                  value={cardSet.defaultStageId}
                  disabled={busy}
                  onChange={event => setCardSet({ ...cardSet, defaultStageId: event.target.value })}
                >
                  {cardSet.stages.map(stage => (
                    <option key={stage.stageId} value={stage.stageId}>
                      {stage.order}. {stage.title}（{stage.stageId}）
                    </option>
                  ))}
                </Select>
              </Field>
              <ul className="role-card-stage-preview-list">
                {cardSet.stages.map(stage => (
                  <li key={stage.stageId}>
                    <strong>{stage.order}. {stage.title}</strong>
                    <span>
                      {' '}· 设定 {(stage.profile.length + (stage.appearance?.length ?? 0) + (stage.behavior?.length ?? 0)).toLocaleString()} 字
                      · 示范 {stage.examples.length} 组
                      · 出边 {stage.transitions.length} 条
                    </span>
                  </li>
                ))}
              </ul>
              {preview.warnings.length > 0 && (
                <div className="role-card-warnings">
                  {preview.warnings.map((warning, idx) => (
                    <p key={idx} className="role-transfer-notice">{warning}</p>
                  ))}
                </div>
              )}
            </section>

            {preview.portrait && (
              <section className="role-transfer-section">
                <div className="role-card-portrait-row">
                  <img
                    className="role-card-portrait-thumb"
                    src={`data:${preview.portrait.mediaType};base64,${preview.portrait.dataBase64}`}
                    alt={preview.portrait.fileName}
                  />
                  <label className="role-card-checkbox-row">
                    <Checkbox
                      checked={usePngPortrait}
                      disabled={busy}
                      onChange={event => setUsePngPortrait(event.target.checked)}
                    />
                    <span>
                      {mode === 'reimport' ? '替换为默认外观主页立绘' : '导入 PNG 立绘为默认外观主页立绘'}
                      （{preview.portrait.width}×{preview.portrait.height}）
                    </span>
                  </label>
                </div>
              </section>
            )}

            {preview.worldbooks.length > 0 && (
              <section className="role-transfer-section">
                <label className="role-card-checkbox-row">
                  <Checkbox
                    checked={importWorldbook}
                    disabled={busy}
                    onChange={event => setImportWorldbook(event.target.checked)}
                  />
                  <span>
                    导入角色卡内嵌世界书（共 {preview.worldbookPreview?.importedEntries ?? preview.worldbooks.reduce((n, b) => n + (Array.isArray(b.entries) ? b.entries.length : 0), 0)} 条条目）
                  </span>
                </label>
              </section>
            )}

            {modelResources.length > 0 && (
              <section className="role-transfer-section">
                <p className="role-transfer-notice">
                  可选：若自由文本未能自动切分阶段或触发条件，可由已启用的模型辅助归类到规范槽位（原文完整保留不删改）。
                </p>
                <div className="role-transfer-file-actions">
                  <Field label="整理模型服务">
                    <Select
                      aria-label="整理模型服务"
                      value={assistResourceId}
                      disabled={busy}
                      onChange={event => {
                        const nextId = event.target.value;
                        setAssistResourceId(nextId);
                        const picked = modelResources.find(item => item.resourceId === nextId);
                        if (picked) setAssistModelName(savedModelNameOf(picked));
                      }}
                    >
                      {modelResources.map(item => (
                        <option key={item.resourceId} value={item.resourceId}>{item.name}</option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="整理模型 ID">
                    <Input
                      aria-label="整理模型 ID"
                      placeholder="输入模型 ID"
                      value={assistModelName}
                      disabled={busy}
                      onChange={event => setAssistModelName(event.target.value)}
                    />
                  </Field>
                  <Button
                    size="sm"
                    busy={assisting}
                    disabled={busy || !assistResourceId || !assistModelName.trim()}
                    onClick={() => void runAssistNormalize()}
                  >
                    {assisting ? '整理中…' : '使用 AI 辅助结构化整理'}
                  </Button>
                  {preAssistSet && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setCardSet(preAssistSet);
                        setPreAssistSet(null);
                        if (!displayNameEdited) setDisplayName(preAssistSet.name);
                      }}
                    >
                      撤销 AI 整理
                    </Button>
                  )}
                </div>
                {preAssistSet && (
                  <div className="role-card-assist-diff" role="region" aria-label="AI 整理前后对比">
                    <div className="role-card-assist-diff-head">
                      <strong>整理前后对比（可核对或撤销）</strong>
                      <span>
                        阶段：{preAssistSet.stages.length} → {cardSet.stages.length} · 开场白：{preAssistSet.greetings.length} → {cardSet.greetings.length}
                      </span>
                    </div>
                    <ul className="role-card-stage-preview-list">
                      {cardSet.stages.map(stage => {
                        const before = preAssistSet.stages.find(s => s.stageId === stage.stageId);
                        return (
                          <li key={stage.stageId}>
                            <strong>{stage.order}. {before ? `${before.title} → ${stage.title}` : stage.title}</strong>
                            <span>
                              {' '}· 设定 {(before ? before.profile.length : 0)}→{stage.profile.length} 字
                              · 出边 {(before ? before.transitions.length : 0)}→{stage.transitions.length} 条
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
      <footer className="ui-dialog-actions">
        <Button size="sm" variant="ghost" disabled={submitting} onClick={onClose}>取消</Button>
        <Button
          size="sm"
          variant="primary"
          busy={submitting}
          disabled={busy || !preview || !cardSet}
          onClick={() => void handleCommit()}
        >
          {mode === 'reimport' ? '确认替换角色卡' : '确认创建角色'}
        </Button>
      </footer>
    </Modal>
  );
}
