import { RoleSourceButton, type RoleSource } from '../RoleImportSource';
import { useRef, useState } from 'react';
import type {
  NowadaysStageCardSet,
  StageCardGreeting,
  StageCardItem,
  StageNarrationPov,
  StageTransitionRule,
} from '../../../types';
import { Button, Disclosure, Field, Input, Select, Textarea, useConfirm } from '../../../ui';

export function readStageCardSetClient(
  payload: Record<string, unknown> | undefined,
): NowadaysStageCardSet | null {
  const raw = payload?.stageCardSet;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Partial<NowadaysStageCardSet>;
  if (
    candidate.spec !== 'nowadays.stage-card-bundle/v1' ||
    !Array.isArray(candidate.stages) ||
    candidate.stages.length === 0
  ) {
    return null;
  }
  return {
    spec: 'nowadays.stage-card-bundle/v1',
    name: typeof candidate.name === 'string' ? candidate.name : '未命名角色',
    ...(typeof candidate.englishName === 'string' ? { englishName: candidate.englishName } : {}),
    ...(typeof candidate.bio === 'string' ? { bio: candidate.bio } : {}),
    defaultStageId:
      typeof candidate.defaultStageId === 'string' && candidate.defaultStageId
        ? candidate.defaultStageId
        : candidate.stages[0]!.stageId,
    ...(candidate.defaultPov ? { defaultPov: candidate.defaultPov } : {}),
    stages: candidate.stages,
    greetings: Array.isArray(candidate.greetings) ? candidate.greetings : [],
  };
}

export function buildStageCardSummaryClient(cardSet: NowadaysStageCardSet): string {
  const sorted = [...cardSet.stages].sort((a, b) => a.order - b.order);
  const first =
    sorted.find(stage => stage.stageId === cardSet.defaultStageId) ?? sorted[0];
  const stageList = sorted.map(stage => `${stage.order}. ${stage.title}`).join(' / ');
  const excerpt = (first?.profile ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
  return [`【${cardSet.name}】多阶段设定（默认：${first?.title ?? cardSet.defaultStageId}；全部阶段：${stageList}）`, excerpt]
    .filter(Boolean)
    .join('\n\n');
}

// 只有仍跟随上一版自动摘要时才联动更新，包括重新打开已保存的角色卡。
export function nextStageSummary(current: NowadaysStageCardSet | null, text: string, next: NowadaysStageCardSet) {
  return !current || text === buildStageCardSummaryClient(current) ? buildStageCardSummaryClient(next) : text;
}

export function validateStageCardSetClient(cardSet: NowadaysStageCardSet): string | null {
  for (const stage of cardSet.stages) {
    if (!stage.title.trim()) {
      return `阶段「${stage.stageId}」的标题不能为空`;
    }
    if (!stage.profile.trim()) {
      return `阶段「${stage.title}」的核心设定正文不能为空`;
    }
    for (const rule of stage.transitions) {
      if (!rule.trigger.trim()) {
        return `阶段「${stage.title}」存在触发条件为空的流转规则`;
      }
    }
  }
  for (const greeting of cardSet.greetings) {
    if (!greeting.title.trim()) {
      return '存在标题为空的开场白';
    }
    if (!greeting.content.trim()) {
      return `开场白「${greeting.title}」的正文不能为空`;
    }
  }
  return null;
}

export function normalizeStageCardSetForSave(
  cardSet: NowadaysStageCardSet,
  roleName?: string,
): NowadaysStageCardSet {
  const cleanOpt = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  return {
    ...cardSet,
    name: (roleName?.trim() || cardSet.name.trim()).slice(0, 200),
    ...(cleanOpt(cardSet.englishName) ? { englishName: cleanOpt(cardSet.englishName) } : { englishName: undefined }),
    ...(cleanOpt(cardSet.bio) ? { bio: cleanOpt(cardSet.bio) } : { bio: undefined }),
    stages: cardSet.stages.map(stage => ({
      ...stage,
      title: stage.title.trim(),
      profile: stage.profile.trim(),
      appearance: cleanOpt(stage.appearance),
      behavior: cleanOpt(stage.behavior),
      boundary: cleanOpt(stage.boundary),
      style: cleanOpt(stage.style),
      phoneVoiceHint: cleanOpt(stage.phoneVoiceHint),
      terminalNote: cleanOpt(stage.terminalNote),
      authorNotes: cleanOpt(stage.authorNotes),
      transitions: stage.transitions.map(rule => ({
        toStageId: rule.toStageId,
        trigger: rule.trigger.trim(),
        ...(cleanOpt(rule.exclude) ? { exclude: cleanOpt(rule.exclude) } : {}),
        ...(rule.evidenceMode !== undefined ? { evidenceMode: rule.evidenceMode } : {}),
        ...(rule.actorScope !== undefined ? { actorScope: rule.actorScope } : {}),
        ...(rule.minimumDistinctEvents !== undefined ? { minimumDistinctEvents: rule.minimumDistinctEvents } : {}),
      })),
    })),
    greetings: cardSet.greetings.map(g => ({
      ...g,
      title: g.title.trim(),
      content: g.content.trim(),
      ...(g.stageId?.trim() ? { stageId: g.stageId.trim() } : {}),
    })),
  };
}

export function StageCardEditorSection({
  roleName,
  definitionText,
  payload,
  disabled,
  validationError,
  onChange,
  onOpenAppend,
  needsSavedProfile,
  pendingStageIds,
}: {
  roleName: string;
  definitionText: string;
  payload: Record<string, unknown>;
  disabled: boolean;
  validationError?: string;
  onChange: (nextPayload: Record<string, unknown>, syncedSummaryText: string) => void;
  onOpenAppend: (source: RoleSource) => void;
  needsSavedProfile: boolean;
  pendingStageIds: readonly string[];
}) {
  const confirm = useConfirm();
  const cardSet = readStageCardSetClient(payload);
  const [selectedStageId, setSelectedStageId] = useState<string>('');
  const transitionsRef = useRef<HTMLDivElement>(null);

  const updateCardSet = (nextSet: NowadaysStageCardSet) => {
    const nextPayload: Record<string, unknown> = { ...payload };
    delete nextPayload.character_book;
    nextPayload.stageCardSet = nextSet;
    onChange(nextPayload, nextStageSummary(cardSet, definitionText, nextSet));
  };

  if (!cardSet) {
    return (
      <Disclosure title="按剧情阶段变化" description="可选">
        <div className="config-stage-card-head">
          <p className="config-inline-hint">当前人设将成为第一个阶段。</p>
          <div className="config-stage-card-actions">
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled || !definitionText.trim()}
              onClick={() => {
                const initialSet: NowadaysStageCardSet = {
                  spec: 'nowadays.stage-card-bundle/v1',
                  name: roleName.trim() || '未命名角色',
                  defaultStageId: 'stage_1',
                  defaultPov: 'auto',
                  stages: [
                    {
                      stageId: 'stage_1',
                      order: 1,
                      title: '初始阶段',
                      profile: definitionText.trim(),
                      examples: [],
                      transitions: [],
                    },
                  ],
                  greetings: [],
                };
                updateCardSet(initialSet);
                setSelectedStageId('stage_1');
              }}
            >
              转为多阶段角色卡
            </Button>
          </div>
        </div>
      </Disclosure>
    );
  }

  const activeStage =
    cardSet.stages.find(s => s.stageId === selectedStageId) ??
    cardSet.stages.find(s => s.stageId === cardSet.defaultStageId) ??
    cardSet.stages[0]!;

  const updateStage = (patch: Partial<StageCardItem>) => {
    const nextStages = cardSet.stages.map(item =>
      item.stageId === activeStage.stageId ? { ...item, ...patch } : item,
    );
    updateCardSet({ ...cardSet, stages: nextStages });
  };

  const addStage = () => {
    if (cardSet.stages.length >= 20) return;
    const nextOrder = Math.max(...cardSet.stages.map(s => s.order), 0) + 1;
    let candidateId = `stage_${nextOrder}`;
    while (cardSet.stages.some(s => s.stageId === candidateId)) {
      candidateId = `${candidateId}_x`;
    }
    const nextStage: StageCardItem = {
      stageId: candidateId,
      order: nextOrder,
      title: `第${nextOrder}阶段`,
      profile: '在此填写本阶段设定正文。',
      examples: [],
      transitions: [],
    };
    updateCardSet({ ...cardSet, stages: [...cardSet.stages, nextStage] });
    setSelectedStageId(candidateId);
  };

  const removeActiveStage = () => {
    if (cardSet.stages.length <= 1) return;
    const remaining = cardSet.stages
      .filter(s => s.stageId !== activeStage.stageId)
      .map(s => ({
        ...s,
        transitions: s.transitions.filter(t => t.toStageId !== activeStage.stageId),
      }));
    const nextDefault =
      cardSet.defaultStageId === activeStage.stageId
        ? remaining[0]!.stageId
        : cardSet.defaultStageId;
    const nextGreetings = cardSet.greetings.map(g =>
      g.stageId === activeStage.stageId ? { ...g, stageId: undefined } : g,
    );
    updateCardSet({
      ...cardSet,
      defaultStageId: nextDefault,
      stages: remaining,
      greetings: nextGreetings,
    });
    setSelectedStageId(remaining[0]!.stageId);
  };

  const addTransition = () => {
    const target = cardSet.stages.find(s => s.stageId !== activeStage.stageId);
    if (!target) return;
    const next: StageTransitionRule[] = [
      ...activeStage.transitions,
      { toStageId: target.stageId, trigger: '当明确的阶段触发事实在对话中发生时。' },
    ];
    updateStage({ transitions: next });
  };

  const addGreeting = () => {
    const id = `greet_${Date.now().toString(36)}`;
    const next: StageCardGreeting[] = [
      ...cardSet.greetings,
      {
        id,
        title: `开场白 ${cardSet.greetings.length + 1}`,
        content: '',
        stageId: activeStage.stageId,
      },
    ];
    updateCardSet({ ...cardSet, greetings: next });
  };

  const otherStages = cardSet.stages.filter(s => s.stageId !== activeStage.stageId);
  const incoming = new Set(cardSet.stages.flatMap(stage => stage.transitions.map(rule => rule.toStageId)));
  const stagesWithoutIncoming = cardSet.stages.filter(stage => pendingStageIds.includes(stage.stageId) && !incoming.has(stage.stageId));

  return (
    <section className="config-stage-card-box">
      <header className="config-stage-card-head">
        <div>
          <strong>多阶段角色卡（{cardSet.stages.length} 阶段 · {cardSet.greetings.length} 开场白）</strong>
          <p className="config-inline-hint">阶段决定角色当前的身份、关系和表现。</p>
        </div>
        <div className="config-stage-card-actions">
          {definitionText !== buildStageCardSummaryClient(cardSet) && <Button size="sm" variant="ghost" disabled={disabled}
            onClick={async () => {
              const summary = buildStageCardSummaryClient(cardSet);
              if (await confirm({ title: '替换角色摘要？', description: <div className="role-summary-preview">
                <p>替换后，摘要将随阶段更新。</p><p>{summary}</p>
              </div>, confirmLabel: '替换摘要', cancelLabel: '保留原文' })) onChange(payload, summary);
            }}>按阶段更新摘要</Button>}
          <RoleSourceButton label="添加阶段" disabled={disabled || needsSavedProfile || cardSet.stages.length >= 20} onPick={onOpenAppend}/>
        </div>
      </header>
      {needsSavedProfile && <p className="config-inline-hint">保存当前设定后可从文件或文件夹添加阶段。</p>}
      {validationError && <p className="role-transfer-error" role="alert">{validationError}</p>}
      {stagesWithoutIncoming.length > 0 && (
        <div className="config-stage-card-actions">
          <p className="config-inline-hint" role="status">以下阶段尚未设置入口：{stagesWithoutIncoming.map(stage => stage.title).join('、')}</p>
          <Button size="sm" variant="ghost" onClick={() => {
            if (stagesWithoutIncoming.some(stage => stage.stageId === activeStage.stageId)) {
              setSelectedStageId(cardSet.defaultStageId);
            }
            transitionsRef.current?.focus();
          }}>设置流转</Button>
        </div>
      )}

      <div className="config-stage-controls">
        <Field label="默认起始阶段">
          <Select
            aria-label="默认起始阶段"
            value={cardSet.defaultStageId}
            disabled={disabled}
            onChange={event => updateCardSet({ ...cardSet, defaultStageId: event.target.value })}
          >
            {cardSet.stages.map(stage => (
              <option key={stage.stageId} value={stage.stageId}>
                {stage.order}. {stage.title}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="当前编辑阶段">
          <Select
            aria-label="选择要编辑的阶段"
            value={activeStage.stageId}
            disabled={disabled}
            onChange={event => setSelectedStageId(event.target.value)}
          >
            {cardSet.stages.map(stage => (
              <option key={stage.stageId} value={stage.stageId}>
                {stage.order}. {stage.title}（{stage.stageId}）
              </option>
            ))}
          </Select>
        </Field>
        <div className="config-stage-btn-pair">
          <Button size="sm" variant="ghost" disabled={disabled || cardSet.stages.length >= 20} onClick={addStage}>
            手动新建阶段
          </Button>
          <Button size="sm" variant="ghost" disabled={disabled || cardSet.stages.length <= 1} onClick={removeActiveStage}>
            删除阶段
          </Button>
        </div>
      </div>

      <div className="config-stage-fields">
        <Field label="阶段标题">
          <Input
            value={activeStage.title}
            maxLength={120}
            disabled={disabled}
            onChange={event => updateStage({ title: event.target.value })}
          />
        </Field>
        <Field label="叙事人称">
          <Select
            value={activeStage.pov ?? 'auto'}
            disabled={disabled}
            onChange={event => updateStage({ pov: event.target.value as StageNarrationPov })}
          >
            <option value="auto">跟随角色预设 / 自动</option>
            <option value="first_person">第一人称</option>
            <option value="third_person">第三人称</option>
          </Select>
        </Field>
        <Field label="核心设定与关系定位">
          <Textarea
            rows={5}
            value={activeStage.profile}
            disabled={disabled}
            onChange={event => updateStage({ profile: event.target.value })}
          />
        </Field>
        <Field label="外貌与状态描写">
          <Textarea
            rows={3}
            value={activeStage.appearance ?? ''}
            disabled={disabled}
            onChange={event => updateStage({ appearance: event.target.value || undefined })}
          />
        </Field>
        <Field label="行为准则与性格侧写">
          <Textarea
            rows={3}
            value={activeStage.behavior ?? ''}
            disabled={disabled}
            onChange={event => updateStage({ behavior: event.target.value || undefined })}
          />
        </Field>
        <Field label="互动边界">
          <Textarea
            rows={3}
            value={activeStage.boundary ?? ''}
            disabled={disabled}
            onChange={event => updateStage({ boundary: event.target.value || undefined })}
          />
        </Field>
        <Field label="现场文风与演出要求">
          <Textarea
            rows={3}
            value={activeStage.style ?? ''}
            disabled={disabled}
            onChange={event => updateStage({ style: event.target.value || undefined })}
          />
        </Field>
        <Field label="电话与自主通道口吻">
          <Input
            value={activeStage.phoneVoiceHint ?? ''}
            maxLength={2000}
            disabled={disabled}
            onChange={event => updateStage({ phoneVoiceHint: event.target.value || undefined })}
          />
        </Field>
      </div>

      <div className="config-stage-sublist" tabIndex={-1} ref={transitionsRef} aria-label="阶段流转">
        <div className="config-stage-subhead">
          <strong>阶段流转</strong>
          <Button size="sm" variant="ghost" disabled={disabled || otherStages.length === 0} onClick={addTransition}>
            ＋ 添加流转
          </Button>
        </div>
        {activeStage.transitions.map((rule, idx) => (
          <div key={`${activeStage.stageId}:tr:${idx}`} className="config-stage-subitem">
            <Field label="目标阶段">
              <Select
                value={rule.toStageId}
                disabled={disabled}
                onChange={event => {
                  const next = activeStage.transitions.map((r, i) =>
                    i === idx ? { ...r, toStageId: event.target.value } : r,
                  );
                  updateStage({ transitions: next });
                }}
              >
                {otherStages.map(target => (
                  <option key={target.stageId} value={target.stageId}>
                    {target.order}. {target.title}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="触发条件">
              <Textarea
                rows={2}
                value={rule.trigger}
                disabled={disabled}
                onChange={event => {
                  const next = activeStage.transitions.map((r, i) =>
                    i === idx ? { ...r, trigger: event.target.value } : r,
                  );
                  updateStage({ transitions: next });
                }}
              />
            </Field>
            <Field label="排除条件（可选）">
              <Input
                value={rule.exclude ?? ''}
                disabled={disabled}
                onChange={event => {
                  const next = activeStage.transitions.map((r, i) =>
                    i === idx ? { ...r, exclude: event.target.value || undefined } : r,
                  );
                  updateStage({ transitions: next });
                }}
              />
            </Field>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => updateStage({ transitions: activeStage.transitions.filter((_, i) => i !== idx) })}
            >
              移除此流转
            </Button>
          </div>
        ))}
      </div>

      <div className="config-stage-sublist">
        <div className="config-stage-subhead">
          <strong>预设开场白（对话前可一键切换）</strong>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={addGreeting}>
            ＋ 新增开场白
          </Button>
        </div>
        {cardSet.greetings.map((greeting, idx) => (
          <div key={greeting.id} className="config-stage-subitem">
            <Field label="开场白标题">
              <Input
                value={greeting.title}
                maxLength={120}
                disabled={disabled}
                onChange={event => {
                  const next = cardSet.greetings.map((g, i) =>
                    i === idx ? { ...g, title: event.target.value } : g,
                  );
                  updateCardSet({ ...cardSet, greetings: next });
                }}
              />
            </Field>
            <Field label="关联阶段">
              <Select
                value={greeting.stageId ?? ''}
                disabled={disabled}
                onChange={event => {
                  const next = cardSet.greetings.map((g, i) =>
                    i === idx ? { ...g, stageId: event.target.value || undefined } : g,
                  );
                  updateCardSet({ ...cardSet, greetings: next });
                }}
              >
                <option value="">跟随默认阶段</option>
                {cardSet.stages.map(s => (
                  <option key={s.stageId} value={s.stageId}>
                    {s.order}. {s.title}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="开场白正文">
              <Textarea
                rows={3}
                value={greeting.content}
                disabled={disabled}
                onChange={event => {
                  const next = cardSet.greetings.map((g, i) =>
                    i === idx ? { ...g, content: event.target.value } : g,
                  );
                  updateCardSet({ ...cardSet, greetings: next });
                }}
              />
            </Field>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => updateCardSet({ ...cardSet, greetings: cardSet.greetings.filter((_, i) => i !== idx) })}
            >
              移除此开场白
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
