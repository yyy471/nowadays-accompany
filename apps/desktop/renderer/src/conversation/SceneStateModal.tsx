/**
 * DL-210 & 2A：对话情景与场景状态弹窗。
 *
 * 默认进入简洁只读卡片视图，仅展示「角色预设已启用 + 勾选对话情景展示 + 当前有内容」的区块；
 * 支持一键切换行内编辑态（含 7 组内置账本、B3 自定义结构化字段与起止标签抓取内容）、
 * 乐观锁冲突重载及一键清空重置（可选保留用户锁定区）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../api';
import {
  Button,
  Checkbox,
  Disclosure,
  Field,
  IconButton,
  Input,
  Modal,
  Select,
  Textarea,
} from '../ui';
import type {
  BuiltinSceneGroupKey,
  CharacterProfileEntry,
  CustomSceneValue,
  DialogueMode,
  PresentEntry,
  SceneGoalEntry,
  VisibleCaptureSceneBlockMeta,
  VisibleCustomSceneFieldMeta,
  WindowSceneState,
  WindowSceneStateView,
} from './api-types';
import {
  BUILTIN_SCENE_GROUP_KEYS,
  BUILTIN_SCENE_GROUP_LABELS,
  cloneWindowSceneState,
  hasBuiltinGroupContent,
  hasCustomValueContent,
  isSceneStateDirty,
  linesToList,
  listToLines,
  normalizeWindowSceneStateForSave,
  sceneStateErrorText,
} from './scene-state';

const MAX_NOTES = 10;
const MAX_WINDOW_RULES = 20;

const PRESENT_KIND_LABEL: Record<PresentEntry['kind'], string> = {
  role: '角色',
  protagonist: '主角',
  npc: 'NPC',
};

const PROFILE_STATUS_LABEL: Record<CharacterProfileEntry['status'], string> = {
  present: '在场',
  offscreen: '离场',
};

const GOAL_STATUS_LABEL: Record<SceneGoalEntry['status'], string> = {
  active: '进行中',
  completed: '已完成',
};

export type SceneStateModalProps = {
  open: boolean;
  onClose: () => void;
  source?: HTMLElement | null;
  dialogueMode: DialogueMode;
  generating: boolean;
  windowId: string | null;
  revision: number;
  loadSceneState: () => Promise<WindowSceneStateView | null>;
  saveSceneState: (next: WindowSceneState, expectedVersion: number) => Promise<WindowSceneStateView | null>;
  resetSceneState: (preserveUserLocked: boolean) => Promise<WindowSceneStateView | null>;
  onConfigureDialoguePreset?: () => void;
};

type ModalMode = 'view' | 'edit';

type TextFieldProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
  placeholder?: string;
  multiline?: boolean;
  rows?: number;
  disabled?: boolean;
};

function TextField({
  label,
  value,
  onChange,
  hint,
  placeholder,
  multiline,
  rows = 2,
  disabled,
}: TextFieldProps) {
  return (
    <Field label={label} hint={hint}>
      {multiline ? (
        <Textarea
          value={value}
          rows={rows}
          placeholder={placeholder}
          disabled={disabled}
          onChange={event => onChange(event.target.value)}
        />
      ) : (
        <Input
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={event => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

function EntryCard({
  title,
  onRemove,
  removeLabel,
  disabled,
  children,
}: {
  title: string;
  onRemove: () => void;
  removeLabel: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="dialogue-scene-entry">
      <div className="dialogue-scene-entry-head">
        <strong>{title}</strong>
        <IconButton icon="close" label={removeLabel} size={15} disabled={disabled} onClick={onRemove} />
      </div>
      <div className="dialogue-scene-entry-grid">{children}</div>
    </div>
  );
}

function SectionBadges({
  sectionKey,
  updatedSet,
  staleSet,
}: {
  sectionKey: string;
  updatedSet: ReadonlySet<string>;
  staleSet: ReadonlySet<string>;
}) {
  if (updatedSet.has(sectionKey)) {
    return <span className="dialogue-scene-badge" data-tone="updated">本轮更新</span>;
  }
  if (staleSet.has(sectionKey)) {
    return <span className="dialogue-scene-badge" data-tone="stale">上次记录</span>;
  }
  return null;
}

function SceneCard({
  title,
  subtitle,
  badges,
  extraTag,
  children,
}: {
  title: string;
  subtitle?: string;
  badges?: ReactNode;
  extraTag?: ReactNode;
  children: ReactNode;
}) {
  return (
    <article className="dialogue-scene-card">
      <header className="dialogue-scene-card-head">
        <div className="dialogue-scene-card-titles">
          <h4>{title}</h4>
          {subtitle ? <span className="dialogue-scene-card-sub">{subtitle}</span> : null}
        </div>
        <div className="dialogue-scene-card-badges">
          {extraTag}
          {badges}
        </div>
      </header>
      <div className="dialogue-scene-card-body">{children}</div>
    </article>
  );
}

function KvRows({ items }: { items: Array<{ label: string; value: string }> }) {
  const visible = items.filter(item => item.value.trim().length > 0);
  if (visible.length === 0) return null;
  return (
    <dl className="dialogue-scene-kv">
      {visible.map(item => (
        <div key={item.label} className="dialogue-scene-kv-row">
          <dt>{item.label}</dt>
          <dd>{item.value.trim()}</dd>
        </div>
      ))}
    </dl>
  );
}

function BuiltinSceneCard({
  groupKey,
  state,
  updatedSet,
  staleSet,
}: {
  groupKey: BuiltinSceneGroupKey;
  state: WindowSceneState;
  updatedSet: ReadonlySet<string>;
  staleSet: ReadonlySet<string>;
}) {
  const badges = (
    <SectionBadges
      sectionKey={`builtin:${groupKey}`}
      updatedSet={updatedSet}
      staleSet={staleSet}
    />
  );
  const title = BUILTIN_SCENE_GROUP_LABELS[groupKey];

  switch (groupKey) {
    case 'time_and_scene': {
      const t = state.timeAndScene;
      const loc = [t.location.trim(), t.subLocation.trim()].filter(Boolean).join(' · ');
      const timeText = t.storyTime.trim() || (t.clockMode === 'realtime' ? '现实时间' : '');
      return (
        <SceneCard title={title} badges={badges}>
          <KvRows
            items={[
              { label: '时间', value: timeText },
              { label: '地点', value: loc },
              { label: '固定外观', value: t.fixedAppearance },
              { label: '天气', value: t.weather },
              { label: '光线氛围', value: t.lightingAndEnv },
            ]}
          />
        </SceneCard>
      );
    }

    case 'present_and_spatial': {
      const spatial = state.spatialRelations.trim();
      return (
        <SceneCard title={title} badges={badges}>
          {state.present.length > 0 ? (
            <ul className="dialogue-scene-people">
              {state.present.map((entry, idx) => {
                const details = [
                  entry.position.trim() ? `位置：${entry.position.trim()}` : '',
                  entry.action.trim() ? `动作：${entry.action.trim()}` : '',
                  entry.holding.trim() ? `手持/物品：${entry.holding.trim()}` : '',
                  entry.mood.trim() ? `神态心情：${entry.mood.trim()}` : '',
                  entry.appearanceDelta.trim() ? `外观变化：${entry.appearanceDelta.trim()}` : '',
                  entry.subtext.trim() ? `潜台词/状态：${entry.subtext.trim()}` : '',
                ].filter(Boolean);
                return (
                  <li key={`${idx}:${entry.name}`} className="dialogue-scene-person">
                    <div className="dialogue-scene-person-head">
                      <strong>{entry.name.trim() || '未命名人物'}</strong>
                      <span className="dialogue-scene-chip">{PRESENT_KIND_LABEL[entry.kind]}</span>
                    </div>
                    {details.length > 0 ? (
                      <p className="dialogue-scene-person-meta">{details.join(' ｜ ')}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {spatial ? (
            <div className="dialogue-scene-spatial">
              <span className="dialogue-scene-spatial-label">空间与相对位置</span>
              <p className="dialogue-scene-block-text">{spatial}</p>
            </div>
          ) : null}
        </SceneCard>
      );
    }

    case 'character_profiles':
      return (
        <SceneCard title={title} badges={badges}>
          <ul className="dialogue-scene-people">
            {state.characterProfiles.map((profile, idx) => {
              const rows = [
                profile.appearance.trim() ? `外貌：${profile.appearance.trim()}` : '',
                profile.clothing.trim() ? `穿着：${profile.clothing.trim()}` : '',
                profile.status === 'offscreen' && (profile.offscreenLocation.trim() || profile.offscreenActivity.trim())
                  ? `离场去向：${[profile.offscreenLocation.trim(), profile.offscreenActivity.trim()].filter(Boolean).join(' · ')}`
                  : '',
                profile.knowledgeBoundary.trim() ? `未知边界：${profile.knowledgeBoundary.trim()}` : '',
              ].filter(Boolean);
              return (
                <li key={`${idx}:${profile.name}`} className="dialogue-scene-person">
                  <div className="dialogue-scene-person-head">
                    <strong>{profile.name.trim() || '未命名角色'}</strong>
                    <span className="dialogue-scene-chip" data-tone={profile.status === 'offscreen' ? 'muted' : undefined}>
                      {PROFILE_STATUS_LABEL[profile.status]}
                    </span>
                  </div>
                  {rows.length > 0 ? <p className="dialogue-scene-person-meta">{rows.join(' ｜ ')}</p> : null}
                </li>
              );
            })}
          </ul>
        </SceneCard>
      );

    case 'goals':
      return (
        <SceneCard title={title} badges={badges}>
          <ul className="dialogue-scene-people">
            {state.goals.map((goal, idx) => (
              <li key={`${idx}:${goal.title}`} className="dialogue-scene-person">
                <div className="dialogue-scene-person-head">
                  <strong>{goal.title.trim() || '未命名目标'}</strong>
                  <span className="dialogue-scene-chip" data-tone={goal.status === 'completed' ? 'muted' : undefined}>
                    {GOAL_STATUS_LABEL[goal.status]}
                  </span>
                </div>
                {goal.progress.trim() ? (
                  <p className="dialogue-scene-person-meta">{goal.progress.trim()}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </SceneCard>
      );

    case 'relationship_and_tone':
      return (
        <SceneCard title={title} badges={badges}>
          <KvRows
            items={[
              { label: '氛围基调', value: state.relationshipAndTone.tone },
              { label: '互动动态', value: state.relationshipAndTone.relationshipDynamics },
            ]}
          />
        </SceneCard>
      );

    case 'user_locked':
      return (
        <SceneCard
          title={title}
          badges={badges}
          extraTag={<span className="dialogue-scene-chip">模型只读</span>}
        >
          {state.userLocked.protagonistAppearance.trim() ? (
            <KvRows items={[{ label: '主角外观', value: state.userLocked.protagonistAppearance }]} />
          ) : null}
          {state.userLocked.windowRules.length > 0 ? (
            <ul className="dialogue-scene-list">
              {state.userLocked.windowRules.map((rule, idx) => <li key={`${idx}:${rule}`}>{rule}</li>)}
            </ul>
          ) : null}
        </SceneCard>
      );

    case 'notes':
      return (
        <SceneCard title={title} badges={badges}>
          <ul className="dialogue-scene-list">
            {state.notes.map((note, idx) => <li key={`${idx}:${note}`}>{note}</li>)}
          </ul>
        </SceneCard>
      );
  }
}

function CustomSceneCard({
  field,
  value,
  updatedSet,
  staleSet,
}: {
  field: VisibleCustomSceneFieldMeta;
  value: CustomSceneValue;
  updatedSet: ReadonlySet<string>;
  staleSet: ReadonlySet<string>;
}) {
  const badges = (
    <SectionBadges
      sectionKey={`custom:${field.key}`}
      updatedSet={updatedSet}
      staleSet={staleSet}
    />
  );
  return (
    <SceneCard title={field.title} subtitle={field.description || undefined} badges={badges}>
      {value.kind === 'text' ? (
        <p className="dialogue-scene-block-text">{value.value.trim()}</p>
      ) : value.kind === 'list' ? (
        <ul className="dialogue-scene-list">
          {value.items.filter(item => item.trim().length > 0).map((item, idx) => (
            <li key={`${idx}:${item}`}>{item.trim()}</li>
          ))}
        </ul>
      ) : (
        <KvRows
          items={Object.entries(value.entries).map(([k, v]) => ({ label: k, value: v }))}
        />
      )}
    </SceneCard>
  );
}

function CaptureSceneCard({
  item,
  content,
  updatedSet,
  staleSet,
}: {
  item: VisibleCaptureSceneBlockMeta;
  content: string;
  updatedSet: ReadonlySet<string>;
  staleSet: ReadonlySet<string>;
}) {
  const badges = (
    <SectionBadges
      sectionKey={`capture:${item.id}`}
      updatedSet={updatedSet}
      staleSet={staleSet}
    />
  );
  return (
    <SceneCard
      title={item.title}
      subtitle={`${item.open} … ${item.close}`}
      badges={badges}
    >
      <pre className="dialogue-scene-block-pre">{content.trim()}</pre>
    </SceneCard>
  );
}

function KvFieldEditor({
  entries,
  disabled,
  onChange,
}: {
  entries: Record<string, string>;
  disabled?: boolean;
  onChange: (next: Record<string, string>) => void;
}) {
  const pairs = Object.entries(entries);
  const updatePair = (index: number, nextKey: string, nextVal: string) => {
    const next: Record<string, string> = {};
    pairs.forEach(([k, v], i) => {
      const targetKey = i === index ? nextKey : k;
      const targetVal = i === index ? nextVal : v;
      if (targetKey in next && i === index) {
        next[`${targetKey}_${i}`] = targetVal;
      } else {
        next[targetKey] = targetVal;
      }
    });
    onChange(next);
  };
  const removePair = (index: number) => {
    const next: Record<string, string> = {};
    pairs.forEach(([k, v], i) => {
      if (i !== index) next[k] = v;
    });
    onChange(next);
  };
  const addPair = () => {
    let candidate = '属性';
    let suffix = 1;
    while (Object.hasOwn(entries, candidate)) {
      suffix += 1;
      candidate = `属性${suffix}`;
    }
    onChange({ ...entries, [candidate]: '' });
  };

  return (
    <div className="dialogue-scene-kv-editor">
      {pairs.map(([k, v], idx) => (
        <div key={`${idx}:${k}`} className="dialogue-scene-kv-edit-row">
          <Input
            aria-label={`键名 ${idx + 1}`}
            value={k}
            placeholder="字段键名"
            disabled={disabled}
            onChange={event => updatePair(idx, event.target.value, v)}
          />
          <Input
            aria-label={`内容 ${idx + 1}`}
            value={v}
            placeholder="对应值"
            disabled={disabled}
            onChange={event => updatePair(idx, k, event.target.value)}
          />
          <IconButton
            icon="close"
            label="删除键值项"
            size={15}
            disabled={disabled}
            onClick={() => removePair(idx)}
          />
        </div>
      ))}
      <Button size="sm" disabled={disabled} onClick={addPair}>新增键值项</Button>
    </div>
  );
}

export function SceneStateModal({
  open,
  onClose,
  source,
  dialogueMode,
  generating,
  windowId,
  revision,
  loadSceneState,
  saveSceneState,
  resetSceneState,
  onConfigureDialoguePreset,
}: SceneStateModalProps) {
  const [view, setView] = useState<WindowSceneStateView | null>(null);
  const [saved, setSaved] = useState<WindowSceneState | null>(null);
  const [draft, setDraft] = useState<WindowSceneState | null>(null);
  const [mode, setMode] = useState<ModalMode>('view');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [resetPanelOpen, setResetPanelOpen] = useState(false);
  const [preserveUserLocked, setPreserveUserLocked] = useState(true);
  const loadSeq = useRef(0);
  const loadedRevision = useRef(-1);

  const applyView = useCallback((nextView: WindowSceneStateView) => {
    const cloned = cloneWindowSceneState(nextView.state);
    setView(nextView);
    setSaved(cloned);
    setDraft(cloneWindowSceneState(cloned));
    setConflict(false);
    setError('');
  }, []);

  const load = useCallback(async (forceResetDraft = false) => {
    if (!windowId) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setError('');
    try {
      const next = await loadSceneState();
      if (!next || seq !== loadSeq.current) return;
      setView(next);
      setSaved(cloneWindowSceneState(next.state));
      setDraft(prev => {
        if (forceResetDraft || !prev) return cloneWindowSceneState(next.state);
        return prev;
      });
      setConflict(false);
      loadedRevision.current = revision;
    } catch (failure) {
      if (seq !== loadSeq.current) return;
      setError(sceneStateErrorText(failure));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [loadSceneState, revision, windowId]);

  useEffect(() => {
    if (!open) {
      loadedRevision.current = -1;
      setMode('view');
      setResetPanelOpen(false);
      return;
    }
    setMode('view');
    setResetPanelOpen(false);
    void load(true);
  }, [open, windowId, load]);

  // 轮次流式提交了新场景状态或窗口配置变化时，无未保存编辑则自动刷新最新内容。
  useEffect(() => {
    if (!open || !windowId) return;
    if (loadedRevision.current === -1 || loadedRevision.current === revision) return;
    const canOverwrite = !saved || !draft || !isSceneStateDirty(saved, draft);
    if (canOverwrite) {
      void load(true);
    }
  }, [draft, load, open, revision, saved, windowId]);

  const busyGenerating = generating || Boolean(view?.busy);
  const editLocked = busy || busyGenerating;
  const dirty = Boolean(saved && draft && isSceneStateDirty(saved, draft));
  const updatedSet = useMemo(() => new Set(view?.updatedKeys ?? []), [view?.updatedKeys]);
  const staleSet = useMemo(() => new Set(view?.staleKeys ?? []), [view?.staleKeys]);
  const visibleBuiltinGroups = useMemo(
    () => view?.visibleBuiltinGroups ?? BUILTIN_SCENE_GROUP_KEYS,
    [view?.visibleBuiltinGroups],
  );
  const visibleBuiltinSet = useMemo(
    () => new Set<BuiltinSceneGroupKey>(visibleBuiltinGroups),
    [visibleBuiltinGroups],
  );
  const visibleCustomItems = useMemo(
    () => view?.visibleCustomItems ?? [],
    [view?.visibleCustomItems],
  );
  const visibleCaptureItems = useMemo(
    () => view?.visibleCaptureItems ?? [],
    [view?.visibleCaptureItems],
  );

  // 2A：只读态只展示「预设开启 + 对话情景展示 + 当前有内容」的条目。
  const nonEmptyBuiltinCards = useMemo(() => {
    if (!saved) return [] as BuiltinSceneGroupKey[];
    return visibleBuiltinGroups.filter(key => hasBuiltinGroupContent(saved, key));
  }, [saved, visibleBuiltinGroups]);

  const nonEmptyCustomCards = useMemo(() => {
    if (!saved) return [] as Array<{ field: VisibleCustomSceneFieldMeta; value: CustomSceneValue }>;
    const customMap = saved.custom ?? {};
    const list: Array<{ field: VisibleCustomSceneFieldMeta; value: CustomSceneValue }> = [];
    for (const field of visibleCustomItems) {
      const value = customMap[field.key];
      if (hasCustomValueContent(value)) {
        list.push({ field, value: value! });
      }
    }
    return list;
  }, [saved, visibleCustomItems]);

  const nonEmptyCaptureCards = useMemo(() => {
    if (!saved) return [] as Array<{ item: VisibleCaptureSceneBlockMeta; content: string }>;
    const blockMap = saved.capturedBlocks ?? {};
    const list: Array<{ item: VisibleCaptureSceneBlockMeta; content: string }> = [];
    for (const item of visibleCaptureItems) {
      const content = blockMap[item.id];
      if (content && content.trim().length > 0) {
        list.push({ item, content });
      }
    }
    return list;
  }, [saved, visibleCaptureItems]);

  const visibleCardCount =
    nonEmptyBuiltinCards.length + nonEmptyCustomCards.length + nonEmptyCaptureCards.length;

  const enterEdit = () => {
    if (saved) setDraft(cloneWindowSceneState(saved));
    setConflict(false);
    setError('');
    setMode('edit');
  };

  const cancelEdit = () => {
    if (saved) setDraft(cloneWindowSceneState(saved));
    setConflict(false);
    setError('');
    setMode('view');
  };

  const handleSave = async () => {
    if (!view || !draft || editLocked || conflict) return;
    setBusy(true);
    setError('');
    try {
      const normalized = normalizeWindowSceneStateForSave(draft);
      const next = await saveSceneState(normalized, view.version);
      if (next) {
        applyView(next);
        loadedRevision.current = revision;
        setMode('view');
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'SCENE_STATE_VERSION_CONFLICT') {
        setConflict(true);
      }
      setError(sceneStateErrorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    if (editLocked) return;
    setBusy(true);
    setError('');
    try {
      const next = await resetSceneState(preserveUserLocked);
      if (next) {
        applyView(next);
        loadedRevision.current = revision;
        setResetPanelOpen(false);
        setMode('view');
      }
    } catch (failure) {
      setError(sceneStateErrorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const editDraft = (mutator: (next: WindowSceneState) => void) => {
    setDraft(prev => {
      if (!prev) return prev;
      const next = cloneWindowSceneState(prev);
      mutator(next);
      return next;
    });
  };

  const updatePresent = (index: number, patch: Partial<PresentEntry>) => {
    editDraft(next => {
      if (next.present[index]) Object.assign(next.present[index], patch);
    });
  };

  const updateProfile = (index: number, patch: Partial<CharacterProfileEntry>) => {
    editDraft(next => {
      if (next.characterProfiles[index]) Object.assign(next.characterProfiles[index], patch);
    });
  };

  const updateGoal = (index: number, patch: Partial<SceneGoalEntry>) => {
    editDraft(next => {
      if (next.goals[index]) Object.assign(next.goals[index], patch);
    });
  };

  const updateCustomField = (key: string, value: CustomSceneValue) => {
    editDraft(next => {
      next.custom = { ...(next.custom ?? {}), [key]: value };
    });
  };

  const updateCapturedBlock = (itemId: string, content: string) => {
    editDraft(next => {
      next.capturedBlocks = { ...(next.capturedBlocks ?? {}), [itemId]: content };
    });
  };

  const effectiveMode = view?.dialogueMode ?? dialogueMode;
  const presetLabel = view?.presetName ?? '系统原生预设';
  const showEditMode = mode === 'edit' && !busyGenerating;
  const hiddenPresetSummary =
    visibleBuiltinGroups.length === 0 &&
    visibleCustomItems.length === 0 &&
    visibleCaptureItems.length === 0;

  // 编辑态除预设声明的自定义/抓取项外，保留已有但未声明展示的旧键值，避免误丢。
  const extraCustomKeys = useMemo(() => {
    if (!draft?.custom) return [] as string[];
    const declared = new Set(visibleCustomItems.map(item => item.key));
    return Object.keys(draft.custom).filter(key => !declared.has(key));
  }, [draft?.custom, visibleCustomItems]);

  const extraCaptureKeys = useMemo(() => {
    if (!draft?.capturedBlocks) return [] as string[];
    const declared = new Set(visibleCaptureItems.map(item => item.id));
    return Object.keys(draft.capturedBlocks).filter(id => !declared.has(id));
  }, [draft?.capturedBlocks, visibleCaptureItems]);

  return (
    <Modal
      open={open}
      title="对话情景与场景状态"
      description={
        mode === 'view'
          ? '按当前角色预设展示已启用且有记录的场景信息，随每轮对话自动刷新。'
          : '手工修订本窗口的场景与锁定设定；模型只读「用户锁定区」。'
      }
      source={source}
      className="dialogue-scene-state-modal"
      onClose={onClose}
    >
      <div className="dialogue-scene-state">
        <div className="dialogue-scene-state-top">
          <div className="dialogue-scene-state-summary">
            <div className="dialogue-scene-preset-row">
              <strong>{presetLabel}</strong>
              {view?.presetVersion ? (
                <span className="dialogue-scene-chip">v{view.presetVersion}</span>
              ) : null}
              <span className="dialogue-scene-chip">
                {effectiveMode === 'story' ? '故事模式' : '普通对话'}
              </span>
              {view ? (
                <span className="dialogue-scene-chip" data-tone={view.guardrailsEnabled === false ? 'muted' : undefined}>
                  {view.guardrailsEnabled === false ? '4 条守则关闭' : '4 条守则开启'}
                </span>
              ) : null}
            </div>
            <p className="dialogue-scene-state-hint">
              {view
                ? `窗口版本 v${view.version}${view.enabled ? ' · 场景注入已开启' : ' · 场景注入已全部关闭'}`
                : '正在同步当前窗口场景账本…'}
            </p>
          </div>
          <div className="dialogue-scene-state-controls">
            {onConfigureDialoguePreset ? (
              <Button size="sm" onClick={onConfigureDialoguePreset}>去配置预设</Button>
            ) : null}
            {!showEditMode ? (
              <Button
                size="sm"
                variant="primary"
                disabled={!saved || loading || editLocked}
                onClick={enterEdit}
              >
                编辑
              </Button>
            ) : (
              <Button size="sm" disabled={busy} onClick={cancelEdit}>
                返回查看
              </Button>
            )}
          </div>
        </div>

        {busyGenerating ? (
          <p className="dialogue-scene-state-banner" role="status">
            正在生成当前回复，场景状态暂时只读，完成后将自动同步本轮变更。
          </p>
        ) : null}
        {view?.lastScenePatchInvalid ? (
          <p className="dialogue-scene-state-banner" role="status">
            上一轮模型返回的部分场景标签未能解析，本窗口仍沿用上一版已确认场景。
          </p>
        ) : null}
        {conflict ? (
          <div className="dialogue-scene-state-conflict" role="alert">
            <span>场景状态已在别处更新，请先载入最新内容后再继续修改。</span>
            <Button size="sm" disabled={loading || busy} onClick={() => void load(true)}>
              载入最新状态
            </Button>
          </div>
        ) : null}
        {error ? <p className="dialogue-reply-error" role="alert">{error}</p> : null}

        {loading && !saved ? (
          <p className="dialogue-scene-state-loading">正在读取窗口场景状态…</p>
        ) : !showEditMode && saved ? (
          <div className="dialogue-scene-cards">
            {visibleCardCount > 0 ? (
              <>
                {nonEmptyBuiltinCards.map(groupKey => (
                  <BuiltinSceneCard
                    key={groupKey}
                    groupKey={groupKey}
                    state={saved}
                    updatedSet={updatedSet}
                    staleSet={staleSet}
                  />
                ))}
                {nonEmptyCustomCards.map(({ field, value }) => (
                  <CustomSceneCard
                    key={field.key}
                    field={field}
                    value={value}
                    updatedSet={updatedSet}
                    staleSet={staleSet}
                  />
                ))}
                {nonEmptyCaptureCards.map(({ item, content }) => (
                  <CaptureSceneCard
                    key={item.id}
                    item={item}
                    content={content}
                    updatedSet={updatedSet}
                    staleSet={staleSet}
                  />
                ))}
              </>
            ) : (
              <div className="dialogue-scene-empty">
                {!view?.enabled ? (
                  <>
                    <p>当前对话预设未启用任何场景数据或标签抓取。</p>
                    <p className="dialogue-scene-state-hint">
                      如需在对话中自动追踪时间、地点、人物或自定义属性，请前往「角色配置 → 扩展 → 对话预设」开启对应开关。
                    </p>
                    {onConfigureDialoguePreset ? (
                      <Button size="sm" onClick={onConfigureDialoguePreset}>去开启场景能力</Button>
                    ) : null}
                  </>
                ) : hiddenPresetSummary ? (
                  <>
                    <p>当前预设已启用的项目均未勾选「对话情景展示」。</p>
                    <p className="dialogue-scene-state-hint">
                      这些项目仍会在对话提示词中正常工作；如希望在这里查看实时卡片，请在「对话预设」中勾选展示开关，或点击右上角「编辑」手动调整。
                    </p>
                  </>
                ) : (
                  <>
                    <p>当前还没有记录到任何非空场景信息。</p>
                    <p className="dialogue-scene-state-hint">
                      随着对话推进将自动更新；也可以点击右上角「编辑」预先填入初始场景、物品与锁定规则。
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
        ) : showEditMode && draft ? (
          <div className="dialogue-scene-state-form">
            <Disclosure
              title={
                BUILTIN_SCENE_GROUP_LABELS.time_and_scene +
                (visibleBuiltinSet.has('time_and_scene') ? '' : '（未在情景页展示）')
              }
              defaultOpen={visibleBuiltinSet.has('time_and_scene')}
            >
              <div className="dialogue-scene-entry-grid">
                <Field label="时间模式">
                  <Select
                    value={draft.timeAndScene.clockMode}
                    disabled={editLocked}
                    onChange={event => {
                      const clockMode = event.target.value === 'story' ? 'story' : 'realtime';
                      editDraft(next => { next.timeAndScene.clockMode = clockMode; });
                    }}
                  >
                    <option value="realtime">现实时间</option>
                    <option value="story">剧情时间</option>
                  </Select>
                </Field>
                <TextField
                  label="剧情时间"
                  value={draft.timeAndScene.storyTime}
                  disabled={editLocked}
                  placeholder="例如：初秋傍晚、第三天夜里"
                  onChange={value => editDraft(next => { next.timeAndScene.storyTime = value; })}
                />
                <TextField
                  label="主地点"
                  value={draft.timeAndScene.location}
                  disabled={editLocked}
                  placeholder="例如：老城咖啡馆"
                  onChange={value => editDraft(next => { next.timeAndScene.location = value; })}
                />
                <TextField
                  label="细分位置"
                  value={draft.timeAndScene.subLocation}
                  disabled={editLocked}
                  placeholder="例如：临窗木桌旁"
                  onChange={value => editDraft(next => { next.timeAndScene.subLocation = value; })}
                />
                <TextField
                  label="天气"
                  value={draft.timeAndScene.weather}
                  disabled={editLocked}
                  placeholder="例如：细雨、微风"
                  onChange={value => editDraft(next => { next.timeAndScene.weather = value; })}
                />
                <TextField
                  label="光线与氛围"
                  value={draft.timeAndScene.lightingAndEnv}
                  disabled={editLocked}
                  placeholder="例如：暖黄壁灯与雨声"
                  onChange={value => editDraft(next => { next.timeAndScene.lightingAndEnv = value; })}
                />
                <TextField
                  label="固定场景外观"
                  value={draft.timeAndScene.fixedAppearance}
                  multiline
                  rows={2}
                  disabled={editLocked}
                  placeholder="长期保持一致的环境陈设"
                  onChange={value => editDraft(next => { next.timeAndScene.fixedAppearance = value; })}
                />
              </div>
            </Disclosure>

            <Disclosure
              title={
                BUILTIN_SCENE_GROUP_LABELS.present_and_spatial +
                (visibleBuiltinSet.has('present_and_spatial') ? '' : '（未在情景页展示）')
              }
              defaultOpen={visibleBuiltinSet.has('present_and_spatial')}
            >
              <div className="dialogue-scene-list-editor">
                <TextField
                  label="空间布局与相对位置"
                  value={draft.spatialRelations}
                  multiline
                  rows={2}
                  disabled={editLocked}
                  placeholder="例如：窗边与门廊之间相隔三步，桌面上放着咖啡杯"
                  onChange={value => editDraft(next => { next.spatialRelations = value; })}
                />
                {draft.present.map((entry, index) => (
                  <EntryCard
                    key={index}
                    title={entry.name.trim() || `在场人物 ${index + 1}`}
                    removeLabel={`移除在场人物 ${entry.name || index + 1}`}
                    disabled={editLocked}
                    onRemove={() => editDraft(next => { next.present.splice(index, 1); })}
                  >
                    <TextField
                      label="姓名"
                      value={entry.name}
                      disabled={editLocked}
                      onChange={value => updatePresent(index, { name: value })}
                    />
                    <Field label="身份">
                      <Select
                        value={entry.kind}
                        disabled={editLocked}
                        onChange={event => {
                          const v = event.target.value;
                          const kind = v === 'protagonist' || v === 'npc' ? v : 'role';
                          updatePresent(index, { kind });
                        }}
                      >
                        <option value="role">角色</option>
                        <option value="protagonist">主角</option>
                        <option value="npc">NPC</option>
                      </Select>
                    </Field>
                    <TextField label="位置与朝向" value={entry.position} disabled={editLocked} onChange={value => updatePresent(index, { position: value })} />
                    <TextField label="当前动作" value={entry.action} disabled={editLocked} onChange={value => updatePresent(index, { action: value })} />
                    <TextField label="手持或随身物品" value={entry.holding} disabled={editLocked} onChange={value => updatePresent(index, { holding: value })} />
                    <TextField label="即时外观变化" value={entry.appearanceDelta} disabled={editLocked} onChange={value => updatePresent(index, { appearanceDelta: value })} />
                    <TextField label="情绪与神态" value={entry.mood} disabled={editLocked} onChange={value => updatePresent(index, { mood: value })} />
                    <TextField label="潜台词或当前状态" value={entry.subtext} disabled={editLocked} onChange={value => updatePresent(index, { subtext: value })} />
                  </EntryCard>
                ))}
                <Button
                  size="sm"
                  disabled={editLocked}
                  onClick={() => editDraft(next => {
                    next.present.push({
                      name: '',
                      kind: 'role',
                      position: '',
                      action: '',
                      holding: '',
                      appearanceDelta: '',
                      mood: '',
                      subtext: '',
                    });
                  })}
                >
                  添加在场人物
                </Button>
              </div>
            </Disclosure>

            <Disclosure
              title={
                BUILTIN_SCENE_GROUP_LABELS.character_profiles +
                (visibleBuiltinSet.has('character_profiles') ? '' : '（未在情景页展示）')
              }
            >
              <div className="dialogue-scene-list-editor">
                {draft.characterProfiles.map((entry, index) => (
                  <EntryCard
                    key={index}
                    title={entry.name.trim() || `人物档案 ${index + 1}`}
                    removeLabel={`移除人物档案 ${entry.name || index + 1}`}
                    disabled={editLocked}
                    onRemove={() => editDraft(next => { next.characterProfiles.splice(index, 1); })}
                  >
                    <TextField label="姓名" value={entry.name} disabled={editLocked} onChange={value => updateProfile(index, { name: value })} />
                    <Field label="状态">
                      <Select
                        value={entry.status}
                        disabled={editLocked}
                        onChange={event => updateProfile(index, { status: event.target.value === 'offscreen' ? 'offscreen' : 'present' })}
                      >
                        <option value="present">在场</option>
                        <option value="offscreen">离场</option>
                      </Select>
                    </Field>
                    <TextField label="长期外观" value={entry.appearance} disabled={editLocked} onChange={value => updateProfile(index, { appearance: value })} />
                    <TextField label="当下衣着" value={entry.clothing} disabled={editLocked} onChange={value => updateProfile(index, { clothing: value })} />
                    <TextField label="离场去向" value={entry.offscreenLocation} disabled={editLocked} onChange={value => updateProfile(index, { offscreenLocation: value })} />
                    <TextField label="离场期间去做什么" value={entry.offscreenActivity} disabled={editLocked} onChange={value => updateProfile(index, { offscreenActivity: value })} />
                    <TextField label="未知信息边界" value={entry.knowledgeBoundary} multiline rows={2} disabled={editLocked} onChange={value => updateProfile(index, { knowledgeBoundary: value })} />
                  </EntryCard>
                ))}
                <Button
                  size="sm"
                  disabled={editLocked}
                  onClick={() => editDraft(next => {
                    next.characterProfiles.push({
                      name: '',
                      appearance: '',
                      clothing: '',
                      status: 'present',
                      offscreenLocation: '',
                      offscreenActivity: '',
                      knowledgeBoundary: '',
                    });
                  })}
                >
                  添加人物档案
                </Button>
              </div>
            </Disclosure>

            <Disclosure
              title={
                BUILTIN_SCENE_GROUP_LABELS.goals +
                (visibleBuiltinSet.has('goals') ? '' : '（未在情景页展示）')
              }
            >
              <div className="dialogue-scene-list-editor">
                {draft.goals.map((entry, index) => (
                  <EntryCard
                    key={index}
                    title={entry.title.trim() || `目标 ${index + 1}`}
                    removeLabel={`移除目标 ${entry.title || index + 1}`}
                    disabled={editLocked}
                    onRemove={() => editDraft(next => { next.goals.splice(index, 1); })}
                  >
                    <TextField label="目标标题" value={entry.title} disabled={editLocked} onChange={value => updateGoal(index, { title: value })} />
                    <Field label="完成状态">
                      <Select
                        value={entry.status}
                        disabled={editLocked}
                        onChange={event => updateGoal(index, { status: event.target.value === 'completed' ? 'completed' : 'active' })}
                      >
                        <option value="active">进行中</option>
                        <option value="completed">已完成</option>
                      </Select>
                    </Field>
                    <TextField label="进展摘要" value={entry.progress} multiline rows={2} disabled={editLocked} onChange={value => updateGoal(index, { progress: value })} />
                  </EntryCard>
                ))}
                <Button
                  size="sm"
                  disabled={editLocked}
                  onClick={() => editDraft(next => {
                    next.goals.push({ title: '', progress: '', status: 'active' });
                  })}
                >
                  添加目标
                </Button>
              </div>
            </Disclosure>

            <Disclosure
              title={
                BUILTIN_SCENE_GROUP_LABELS.relationship_and_tone +
                (visibleBuiltinSet.has('relationship_and_tone') ? '' : '（未在情景页展示）')
              }
            >
              <div className="dialogue-scene-entry-grid">
                <TextField
                  label="氛围基调"
                  value={draft.relationshipAndTone.tone}
                  disabled={editLocked}
                  onChange={value => editDraft(next => { next.relationshipAndTone.tone = value; })}
                />
                <TextField
                  label="关系与互动动态"
                  value={draft.relationshipAndTone.relationshipDynamics}
                  multiline
                  rows={2}
                  disabled={editLocked}
                  onChange={value => editDraft(next => { next.relationshipAndTone.relationshipDynamics = value; })}
                />
              </div>
            </Disclosure>

            <Disclosure
              title={
                BUILTIN_SCENE_GROUP_LABELS.user_locked +
                (visibleBuiltinSet.has('user_locked') ? '' : '（未在情景页展示）')
              }
            >
              <div className="dialogue-scene-entry-grid">
                <TextField
                  label="本窗永久规则"
                  hint="模型绝对只读，每行一条（最多 20 条）"
                  value={listToLines(draft.userLocked.windowRules)}
                  multiline
                  rows={3}
                  disabled={editLocked}
                  onChange={value => editDraft(next => {
                    next.userLocked.windowRules = linesToList(value, MAX_WINDOW_RULES);
                  })}
                />
                <TextField
                  label="主角固定外观"
                  hint="留空时按主角视角呈现；模型只读"
                  value={draft.userLocked.protagonistAppearance}
                  multiline
                  rows={2}
                  disabled={editLocked}
                  onChange={value => editDraft(next => {
                    next.userLocked.protagonistAppearance = value;
                  })}
                />
              </div>
            </Disclosure>

            <Disclosure
              title={
                BUILTIN_SCENE_GROUP_LABELS.notes +
                (visibleBuiltinSet.has('notes') ? '' : '（未在情景页展示）')
              }
            >
              <TextField
                label="最新便签"
                hint="每行一条，最多 10 条（超出时服务端裁掉最旧）"
                value={listToLines(draft.notes)}
                multiline
                rows={4}
                disabled={editLocked}
                onChange={value => editDraft(next => { next.notes = linesToList(value, MAX_NOTES); })}
              />
            </Disclosure>

            {visibleCustomItems.map(field => {
              const current = draft.custom?.[field.key];
              return (
                <Disclosure key={`custom:${field.key}`} title={`${field.title}（自定义 · ${field.key}）`} defaultOpen>
                  <div className="dialogue-scene-entry-grid">
                    {field.description ? (
                      <p className="dialogue-scene-state-hint">{field.description}</p>
                    ) : null}
                    {field.valueKind === 'text' ? (
                      <TextField
                        label={field.title}
                        multiline
                        rows={3}
                        disabled={editLocked}
                        value={current?.kind === 'text' ? current.value : ''}
                        onChange={value => updateCustomField(field.key, { kind: 'text', value })}
                      />
                    ) : field.valueKind === 'list' ? (
                      <TextField
                        label={field.title}
                        hint="每行一项"
                        multiline
                        rows={4}
                        disabled={editLocked}
                        value={listToLines(current?.kind === 'list' ? current.items : [])}
                        onChange={value => updateCustomField(field.key, {
                          kind: 'list',
                          items: linesToList(value, 64),
                        })}
                      />
                    ) : (
                      <KvFieldEditor
                        entries={current?.kind === 'kv' ? current.entries : {}}
                        disabled={editLocked}
                        onChange={entries => updateCustomField(field.key, { kind: 'kv', entries })}
                      />
                    )}
                  </div>
                </Disclosure>
              );
            })}

            {extraCustomKeys.map(key => {
              const current = draft.custom?.[key];
              if (!current) return null;
              return (
                <Disclosure key={`extra-custom:${key}`} title={`历史自定义字段 · ${key}`}>
                  {current.kind === 'text' ? (
                    <TextField
                      label={key}
                      multiline
                      rows={2}
                      disabled={editLocked}
                      value={current.value}
                      onChange={value => updateCustomField(key, { kind: 'text', value })}
                    />
                  ) : current.kind === 'list' ? (
                    <TextField
                      label={key}
                      hint="每行一项"
                      multiline
                      rows={3}
                      disabled={editLocked}
                      value={listToLines(current.items)}
                      onChange={value => updateCustomField(key, { kind: 'list', items: linesToList(value, 64) })}
                    />
                  ) : (
                    <KvFieldEditor
                      entries={current.entries}
                      disabled={editLocked}
                      onChange={entries => updateCustomField(key, { kind: 'kv', entries })}
                    />
                  )}
                </Disclosure>
              );
            })}

            {visibleCaptureItems.map(item => (
              <Disclosure key={`capture:${item.id}`} title={`${item.title}（标签抓取 ${item.open}…${item.close}）`} defaultOpen>
                <TextField
                  label={item.title}
                  multiline
                  rows={4}
                  disabled={editLocked}
                  value={draft.capturedBlocks?.[item.id] ?? ''}
                  onChange={value => updateCapturedBlock(item.id, value)}
                />
              </Disclosure>
            ))}

            {extraCaptureKeys.map(id => (
              <Disclosure key={`extra-capture:${id}`} title={`历史抓取块 · ${id}`}>
                <TextField
                  label={id}
                  multiline
                  rows={3}
                  disabled={editLocked}
                  value={draft.capturedBlocks?.[id] ?? ''}
                  onChange={value => updateCapturedBlock(id, value)}
                />
              </Disclosure>
            ))}
          </div>
        ) : null}

        {resetPanelOpen ? (
          <div className="dialogue-scene-reset-panel" role="region" aria-label="确认清空场景">
            <p className="dialogue-scene-reset-title">确认清空当前窗口的场景状态吗？历史消息正文不会被删除。</p>
            <label className="dialogue-option">
              <Checkbox
                checked={preserveUserLocked}
                disabled={editLocked}
                onChange={event => setPreserveUserLocked(event.target.checked)}
              />
              <span>保留用户锁定区（本窗永久规则与主角外观）</span>
            </label>
            <div className="dialogue-scene-reset-buttons">
              <Button size="sm" disabled={busy} onClick={() => setResetPanelOpen(false)}>取消</Button>
              <Button size="sm" variant="primary" busy={busy} disabled={editLocked} onClick={() => void handleReset()}>
                确认清空
              </Button>
            </div>
          </div>
        ) : null}

        <div className="dialogue-scene-state-footer">
          <p className="dialogue-scene-state-note">
            用户锁定区对模型严格只读；场景变更在每轮回复完成时原子落库。
          </p>
          <div className="dialogue-scene-state-actions">
            {!resetPanelOpen ? (
              <Button
                size="sm"
                disabled={!saved || editLocked}
                onClick={() => setResetPanelOpen(true)}
              >
                清空场景
              </Button>
            ) : null}
            {showEditMode ? (
              <>
                <Button size="sm" disabled={busy} onClick={cancelEdit}>取消编辑</Button>
                <Button
                  size="sm"
                  variant="primary"
                  busy={busy}
                  disabled={editLocked || conflict || !dirty}
                  onClick={() => void handleSave()}
                >
                  保存改动
                </Button>
              </>
            ) : (
              <Button size="sm" onClick={onClose}>关闭</Button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
