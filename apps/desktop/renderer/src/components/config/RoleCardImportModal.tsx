import '../../styles/role-transfer-workspace.css';
import { ImportFeedback, RoleSourceButton, useRolePicker, type RoleSource } from './RoleImportSource';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { api, apiUpload } from '../../api';
import { errorText } from '../../lib/error-text';
import type {
  NowadaysStageCardSet,
  RoleCardCommitResult,
  RoleCardParsePreview,
} from '../../types';
import { MaterialContents } from './MaterialPreview';
import { Button, Checkbox, Disclosure, EditableCombobox, fileDropProps, Field, Input, Modal, Select, useConfirm } from '../../ui';
import { textCandidates } from '../model/model-catalog';
import { StageCardPreview } from './StageCardPreview';
import { stageImportChoices, stageImportSelection } from './role-stage-append';
import { savedModelNameOf, type Resource } from './settings-shared';
import { useWrite } from './write-runner';

export type RoleCardImportModalProps = {
  source: RoleSource;
  onPick: (source: RoleSource) => void;
  onUseMaterials?: (path: string) => void;
  mode: 'create' | 'reimport' | 'append';
  existingCard?: NowadaysStageCardSet | null;
  targetName?: string;
  roleId?: string;
  expectedRevision?: number;
  defaultResourceId?: string;
  defaultModelName?: string;
  resources: Resource[];
  onClose: () => void;
  onSuccess: (result: RoleCardCommitResult) => void | Promise<void>;
};

type CardSourceItem = { id: string; label: string; defaultSelected: boolean };
const moduleImportsEndpoint = '/v1/role-module-imports';

const FORMAT_LABELS: Record<RoleCardParsePreview['detectedFormat'], string> = {
  nowadays_json: 'Nowadays 多阶段 JSON',
  structured_markdown: '结构化 Markdown 阶段卡',
  sillytavern_v2_v3: 'SillyTavern V2/V3 JSON',
  sillytavern_png: 'SillyTavern PNG 角色卡',
  plain_markdown: '自由文本无损导入',
};

export function RoleCardImportModal({
  source,
  onPick,
  mode,
  existingCard,
  targetName,
  roleId,
  expectedRevision,
  defaultResourceId,
  defaultModelName,
  resources,
  onClose,
  onSuccess,
}: RoleCardImportModalProps) {
  const write = useWrite();
  const confirm = useConfirm();
  const mountedRef = useRef(true);
  const parseSeqRef = useRef(0);
  const assistAbortRef = useRef<AbortController | null>(null);

  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [sourcePath, setSourcePath] = useState('');
  const [sourceCards, setSourceCards] = useState<CardSourceItem[]>([]);
  const [sourceCardId, setSourceCardId] = useState('');
  const [selectedStageIds, setSelectedStageIds] = useState<string[]>([]);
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

  const drop = useRolePicker(onPick, setError);
  const readSource = useEffectEvent((picked: RoleSource) => {
    if (picked.kind === 'path') void previewDirectory(picked.path);
    else void previewFiles(picked.files);
  });
  useEffect(() => {
    mountedRef.current = true;
    readSource(source);
    return () => {
      mountedRef.current = false;
      parseSeqRef.current++;
      assistAbortRef.current?.abort();
    };
  }, [source]);

  useEffect(() => {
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
  }, [modelResources, assistResourceId, defaultResourceId, defaultModelName]);

  const busy = parsing || assisting || submitting;
  const appending = mode === 'append';
  const title = appending ? '添加阶段' : mode === 'reimport' ? '导入替换角色卡' : '导入角色卡';
  const stageChoices = cardSet && appending && existingCard ? stageImportChoices(existingCard, cardSet) : [];
  const stageSelection = cardSet && appending && existingCard
    ? stageImportSelection(existingCard, cardSet, selectedStageIds)
    : null;

  const showPreview = (res: RoleCardParsePreview, seq: number) => {
    if (parseSeqRef.current !== seq) return;
    setPreview(res);
    setCardSet(res.stageCardSet);
    setDisplayName(res.stageCardSet.name);
    setDisplayNameEdited(false);
    setImportWorldbook(res.worldbooks.length > 0);
    setUsePngPortrait(res.portrait !== null);
    setSelectedStageIds([]);
  };

  const clearPreview = () => {
    setPreview(null);
    setCardSet(null);
    setSelectedStageIds([]);
    setPreAssistSet(null);
    setError('');
  };

  const previewFiles = async (files: File[]) => {
    const seq = ++parseSeqRef.current;
    setSelectedFiles(files);
    setSourcePath('');
    setSourceCards([]);
    setSourceCardId('');
    clearPreview();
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
      const res = await apiUpload<RoleCardParsePreview>(`/v1/role-cards/parse${appending ? '?append=1' : ''}`, form);
      if (parseSeqRef.current !== seq) return;
      showPreview(res, seq);
    } catch (reason) {
      if (parseSeqRef.current !== seq) return;
      setError(errorText(reason));
    } finally {
      if (parseSeqRef.current === seq) setParsing(false);
    }
  };

  const previewSource = async (source: string, id: string, seq: number) => {
    const { preview: result } = await api<{ preview: RoleCardParsePreview }>(`${moduleImportsEndpoint}/card-preview`, {
      method: 'POST', body: { source, id, ...(appending ? { forStageAppend: true } : {}) },
    });
    showPreview(result, seq);
  };

  const previewDirectory = async (source: string) => {
    const seq = ++parseSeqRef.current;
    setParsing(true);
    try {
      clearPreview();
      setSelectedFiles([]);
      setSourcePath(source);
      setSourceCards([]);
      setSourceCardId('');
      const { source: inspected } = await api<{
        source: { kind: 'modules'; modules: { key: string; items: CardSourceItem[] }[] } | { kind: 'legacy-transfer' };
      }>(`${moduleImportsEndpoint}/inspect`, {
        method: 'POST', body: { source, entry: 'card', ...(appending ? { forStageAppend: true } : {}) },
      });
      if (parseSeqRef.current !== seq) return;
      const items = inspected.kind === 'modules' ? inspected.modules.find(item => item.key === 'card')?.items ?? [] : [];
      if (!items.length) throw new Error('此来源没有可导入的角色卡。');
      setSourceCards(items);
      if (items.length === 1) {
        const id = items[0]!.id;
        setSourceCardId(id);
        await previewSource(source, id, seq);
      }
    } catch (reason) {
      if (parseSeqRef.current === seq) setError(errorText(reason));
    } finally {
      if (parseSeqRef.current === seq) setParsing(false);
    }
  };

  const chooseSourceCard = async (id: string) => {
    const seq = ++parseSeqRef.current;
    setSourceCardId(id);
    clearPreview();
    if (!id) return;
    setParsing(true);
    try {
      await previewSource(sourcePath, id, seq);
    } catch (reason) {
      if (parseSeqRef.current === seq) setError(errorText(reason));
    } finally {
      if (parseSeqRef.current === seq) setParsing(false);
    }
  };

  const runAssistNormalize = async (reactions = false) => {
    if (!preview || !cardSet || busy) return;
    if (!assistResourceId || !assistModelName.trim()) {
      setError('请先选择已启用的模型服务与模型 ID。');
      return;
    }
    const pickedModel = modelResources.find(item => item.resourceId === assistResourceId);
    const modelLabel = pickedModel ? `${pickedModel.name}（${assistModelName.trim()}）` : assistModelName.trim();
    const accepted = await confirm(reactions ? {
      title: '提炼人物反应',
      description: `将向「${modelLabel}」发送当前各阶段名称与示范对话，用于提炼人物反应标签。原卡正文和阶段条件保持不变；本次操作会调用 1 次模型并可能产生费用。`,
      confirmLabel: '确认发送并提炼',
      cancelLabel: '取消',
    } : {
      title: '使用 AI 辅助结构化整理',
      description: `将向「${modelLabel}」发送当前角色卡${selectedFiles.some(file => !file.name.toLowerCase().endsWith('.png')) ? '原文' : '内容'}，用于归类到规范阶段槽位。本次操作会调用 1 次模型并可能产生费用。`,
      confirmLabel: '确认发送并整理',
      cancelLabel: '取消',
    });
    if (!accepted || !mountedRef.current) return;
    setError('');
    setAssisting(true);
    const controller = new AbortController();
    assistAbortRef.current = controller;
    try {
      const textParts: string[] = [];
      for (const file of reactions ? [] : selectedFiles) {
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
            target: reactions ? 'reactions' : 'normalize',
            fileName: selectedFiles[0]?.name,
            resourceId: assistResourceId,
            modelName: assistModelName.trim(),
            ...(mode === 'reimport' && roleId ? { roleId } : {}),
          },
        },
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      setPreAssistSet(prev => prev ?? cardSet);
      setCardSet(result.stageCardSet);
      if ((!displayName.trim() || !displayNameEdited) && result.stageCardSet.name.trim()) {
        setDisplayName(result.stageCardSet.name);
      }
    } catch (reason) {
      if (mountedRef.current && !controller.signal.aborted) {
        setError(errorText(reason));
      }
    } finally {
      if (assistAbortRef.current === controller) assistAbortRef.current = null;
      if (mountedRef.current) setAssisting(false);
    }
  };

  const handleCommit = async () => {
    if (!preview || !cardSet || busy) return;
    if (appending && (!roleId || expectedRevision === undefined || !selectedStageIds.length || stageSelection?.messages.length)) return;
    if (!appending && !displayName.trim()) {
      setError('请填写角色显示名。');
      return;
    }
    if (mode === 'reimport') {
      const accepted = await confirm({
        title: '替换当前角色卡',
        description: `确认后，将用当前预览内容替换「${targetName || displayName.trim()}」的现有角色卡，原有设定与阶段结构将被覆盖。`,
        confirmLabel: '确认替换',
        cancelLabel: '取消',
        tone: 'danger',
      });
      if (!accepted || !mountedRef.current) return;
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
        ...(mode !== 'create' && roleId ? { roleIds: [roleId] } : {}),
        verb: title,
        announceSuccess: false,
        commit: async () => {
          if (appending) {
            commitResult = await api<RoleCardCommitResult>(`/v1/roles/${encodeURIComponent(roleId!)}/stage-card/stages`, {
              method: 'POST', body: { stageCardSet: cardSet, expectedRevision, selectedStageIds },
            });
            return;
          }
          const form = new FormData();
          if (preview.portrait && usePngPortrait) {
            const portraitFile =
              selectedFiles.find(file => file.name === preview.portrait?.fileName) ??
              selectedFiles.find(file => file.name.toLowerCase().endsWith('.png'));
            if (portraitFile) {
              form.append('portrait', portraitFile, portraitFile.name);
            } else {
              const bytes = Uint8Array.from(atob(preview.portrait.dataBase64), char => char.charCodeAt(0));
              form.append('portrait', new Blob([bytes], { type: preview.portrait.mediaType }), preview.portrait.fileName);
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
        write.reportResult(appending ? `已添加 ${commitResult.addedStageIds?.length ?? 0} 个阶段` : mode === 'reimport'
          ? '已替换角色卡并同步阶段设定' : `已导入角色「${commitResult.role.displayName}」`);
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
      open
      title={title}
      description={appending && targetName ? `为「${targetName}」添加阶段` : undefined}
      className="role-transfer-modal role-transfer-import role-card-import-modal"
      closeDisabled={submitting}
      onClose={onClose}
    >
      <div className="role-transfer-body" data-autofocus tabIndex={-1} {...fileDropProps(files => void drop(files), busy)}>
        <section className="role-import-origin">
          <div className="role-transfer-file-actions">
            <strong className="role-import-source" title={sourcePath || selectedFiles.map(file => file.name).join('、')}>
              {sourcePath ? sourcePath.split(/[\\/]/).filter(Boolean).at(-1) : selectedFiles.length > 1
                ? `已选 ${selectedFiles.length} 个文件` : selectedFiles[0]?.name}
            </strong>
            <RoleSourceButton label="更换来源" disabled={busy} onPick={onPick} onError={setError}/>
          </div>
          {sourceCards.length > 1 && (
            <Field label="来源角色卡">
              <Select value={sourceCardId} disabled={busy} onChange={event => void chooseSourceCard(event.target.value)}>
                <option value="">请选择角色卡</option>
                {sourceCards.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
              </Select>
            </Field>
          )}
          {!preview && selectedFiles.length > 1 && (
            <ul className="role-import-files" aria-label="可移除的角色卡文件">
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
        </section>

        {preview && cardSet && (
          <>
            <section className="role-transfer-section">
              <strong>识别格式：{FORMAT_LABELS[preview.detectedFormat]}</strong>
              {appending && stageSelection && (
                <>
                  <fieldset disabled={busy}>
                    <legend>要添加的阶段（已选 {selectedStageIds.length}）</legend>
                    {stageChoices.map(({ stage, status }) => (
                      <label className="role-card-checkbox-row" key={stage.stageId}>
                        <Checkbox
                          checked={selectedStageIds.includes(stage.stageId)}
                          disabled={status !== 'new' || busy}
                          onChange={event => {
                            const checked = event.target.checked;
                            setSelectedStageIds(ids => checked ? [...ids, stage.stageId] : ids.filter(id => id !== stage.stageId));
                          }}
                        />
                        <span>{stage.title}（{stage.stageId}）{status === 'same' && ' · 相同，已跳过'}{status === 'conflict' && ' · 同标识内容不同，无法添加'}</span>
                      </label>
                    ))}
                  </fieldset>
                  {stageSelection.withoutIncoming.length > 0 && (
                    <p className="role-transfer-notice">这些阶段还没有入口，添加后可设置流转条件：{stageSelection.withoutIncoming.join('、')}</p>
                  )}
                </>
              )}
              {!appending && <><Field label="角色显示名">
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
              </Field></>}
              <StageCardPreview card={cardSet}/>
              {preview.warnings.length > 0 && (
                <div className="role-card-warnings">
                  {preview.warnings.map((warning, idx) => (
                    <p key={idx} className="role-transfer-notice">{warning}</p>
                  ))}
                </div>
              )}
            </section>

            {!appending && preview.portrait && (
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

            {!appending && preview.worldbooks.length > 0 && (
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
                {preview.worldbooks.map(book => <Disclosure key={book.id} title={`查看「${book.name}」`}>
                  <MaterialContents label="世界书" detail={{ name: book.name, enabled: book.enabled, sections: book.entries }}/>
                </Disclosure>)}
              </section>
            )}

            {!appending && modelResources.length > 0 && (
              <section className="role-transfer-section">
                <p className="role-transfer-notice">
                  阶段切分不完整时可辅助整理原文。只提炼人物反应时，向所选模型发送阶段名称与示例，调用一次，原卡正文和阶段条件保持不变。核对后再导入。
                </p>
                <div className="role-card-assist-fields">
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
                    <EditableCombobox
                      aria-label="整理模型 ID"
                      listLabel="整理模型候选"
                      options={textCandidates(modelResources.find(item => item.resourceId === assistResourceId)?.textModels)}
                      placeholder="输入模型 ID"
                      value={assistModelName}
                      disabled={busy}
                      onChange={setAssistModelName}
                    />
                  </Field>
                </div>
                <div className="role-card-assist-actions">
                  <Button
                    size="sm"
                    busy={assisting}
                    disabled={busy || !assistResourceId || !assistModelName.trim()}
                    onClick={() => void runAssistNormalize()}
                  >
                    {assisting ? '整理中…' : '使用 AI 辅助结构化整理'}
                  </Button>
                  {cardSet?.stages.some(stage => stage.examples.length > 0) && <Button
                    size="sm" disabled={busy || !assistResourceId || !assistModelName.trim()}
                    onClick={() => void runAssistNormalize(true)}
                  >只提炼人物反应</Button>}
                  {assisting && (
                    <Button size="sm" variant="ghost" onClick={() => assistAbortRef.current?.abort()}>
                      停止整理
                    </Button>
                  )}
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
                              · 阶段流转 {(before ? before.transitions.length : 0)}→{stage.transitions.length} 条
                              {' '}· 人物反应 {before?.examples.filter(e => e.reaction).length ?? 0}→{stage.examples.filter(e => e.reaction).length} 条
                            </span>
                            {stage.examples.some(e => e.reaction) && <Disclosure title="核对本阶段的人物反应" headingLevel={4}>
                              {stage.examples.map((e, i) => e.reaction && <p key={i} className="role-card-reaction-row">
                                <span><strong>{e.title ?? '示例 ' + (i + 1)}</strong>　{e.reaction}</span>
                                <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
                                  const draft = structuredClone(cardSet);
                                  const item = draft.stages.find(s => s.stageId === stage.stageId)?.examples[i];
                                  if (item) delete item.reaction;
                                  setCardSet(draft);
                                }}>不采用这条</Button>
                              </p>)}
                            </Disclosure>}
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
      <ImportFeedback error={error || stageSelection?.messages.join(' ') || ''}
        hint={parsing ? '正在解析角色卡结构…' : appending ? '只追加选中的阶段，原剧情进度保留。'
          : mode === 'reimport' ? '确认后将替换当前角色的整张卡。' : '确认后将创建新角色。'}/>
      <footer className="ui-dialog-actions">
        {assisting
          ? <Button variant="ghost" onClick={() => assistAbortRef.current?.abort()}>停止整理</Button>
          : <Button variant="ghost" disabled={submitting} onClick={onClose}>取消</Button>}
        <Button
          variant="primary"
          busy={submitting}
          disabled={busy || !preview || !cardSet || (appending && (!selectedStageIds.length || !!stageSelection?.messages.length))}
          onClick={() => void handleCommit()}
        >
          {appending ? '确认添加阶段' : mode === 'reimport' ? '确认替换角色卡' : '确认创建角色'}
        </Button>
      </footer>
    </Modal>
  );
}
