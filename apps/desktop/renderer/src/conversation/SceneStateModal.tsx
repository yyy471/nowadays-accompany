/**
 * DL-210：场景与故事状态弹窗。
 *
 * 以分组编辑器完整呈现窗口级场景账本；聊天气泡与主面板不内嵌任何状态块。
 * 生成中只读，轮次结束后按 `sceneStateRevision` 自动重读；版本冲突提供载入最新状态。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../api';
import {
  Button,
  Checkbox,
  Disclosure,
  Field,
  Icon,
  IconButton,
  Input,
  Modal,
  Select,
  Switch,
  Textarea,
  useConfirm
} from '../ui';
import type {
  CharacterProfileEntry,
  DialogueMode,
  PresentEntry,
  SceneGoalEntry,
  WindowSceneState,
  WindowSceneStateView
} from './api-types';
import {
  cloneWindowSceneState,
  effectiveSceneLedgerEnabled,
  isSceneStateDirty,
  linesToList,
  listToLines,
  normalizeWindowSceneStateForSave,
  sceneLedgerModeSummary,
  sceneStateErrorText
} from './scene-state';

const MAX_NOTES = 10;
const MAX_WINDOW_RULES = 20;

type TextFieldProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
  placeholder?: string;
  multiline?: boolean;
  rows?: number;
  disabled?: boolean;
  className?: string;
};

function TextField({
  label,
  value,
  onChange,
  hint,
  placeholder,
  multiline = false,
  rows = 3,
  disabled = false,
  className
}: TextFieldProps) {
  return (
    <div className={className}>
      <Field label={label} hint={hint}>
        {multiline
          ? <Textarea value={value} rows={rows} placeholder={placeholder} disabled={disabled}
              onChange={event => onChange(event.target.value)} />
          : <Input value={value} placeholder={placeholder} disabled={disabled}
              onChange={event => onChange(event.target.value)} />}
      </Field>
    </div>
  );
}

function EntryCard({ title, disabled, onRemove, children }: {
  title: string;
  disabled: boolean;
  onRemove: () => void;
  children: ReactNode;
}) {
  return <div className="dialogue-scene-entry">
    <div className="dialogue-scene-entry-head">
      <span>{title || '未命名条目'}</span>
      <IconButton icon="trash" size={15} label={`删除${title || '这条条目'}`} disabled={disabled} onClick={onRemove} />
    </div>
    <div className="dialogue-scene-grid">{children}</div>
  </div>;
}

export type SceneStateModalProps = {
  open: boolean;
  onClose: () => void;
  /** 触发按钮：让弹窗按同一锚点进退场。 */
  source?: HTMLElement | null;
  dialogueMode: DialogueMode;
  /** 窗口上的显式覆写；null 表示跟随对话模式。 */
  explicitEnabled: boolean | null;
  /** 当前窗口是否有生成中的回复（与 view.busy 合并判断只读）。 */
  generating: boolean;
  /** 当前窗口编号；切换窗口时丢弃旧草稿并重读。 */
  windowId: string | null;
  /** 场景账本读取代际；变化时在草稿未改动的情况下静默重读。 */
  revision: number;
  loadSceneState: () => Promise<WindowSceneStateView | null>;
  saveSceneState: (state: WindowSceneState, expectedVersion: number) => Promise<WindowSceneStateView | null>;
  resetSceneState: (preserveUserLocked: boolean) => Promise<WindowSceneStateView | null>;
  /** 切换启用／恢复默认；返回错误文案或 null。 */
  onChangeEnabled: (enabled: boolean | null) => Promise<string | null>;
};

export function SceneStateModal({
  open,
  onClose,
  source,
  dialogueMode,
  explicitEnabled,
  generating,
  windowId,
  revision,
  loadSceneState,
  saveSceneState,
  resetSceneState,
  onChangeEnabled
}: SceneStateModalProps) {
  const confirm = useConfirm();
  const [view, setView] = useState<WindowSceneStateView | null>(null);
  const [saved, setSaved] = useState<WindowSceneState | null>(null);
  const [draft, setDraft] = useState<WindowSceneState | null>(null);
  const [rulesText, setRulesText] = useState('');
  const [notesText, setNotesText] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [enabledBusy, setEnabledBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [note, setNote] = useState('');
  const requestSequence = useRef(0);
  const draftRef = useRef<WindowSceneState | null>(draft);
  draftRef.current = draft;
  const savedRef = useRef<WindowSceneState | null>(saved);
  savedRef.current = saved;
  // 确认框内的复选框在弹窗关闭时会被卸载，用外部引用保留用户选择。
  const preserveLocked = useRef(true);

  /** 用服务端返回的完整状态替换草稿，并同步两段多行规则的原文。 */
  const applyView = useCallback((next: WindowSceneStateView) => {
    setView(next);
    setSaved(normalizeWindowSceneStateForSave(next.state));
    setDraft(cloneWindowSceneState(next.state));
    setRulesText(listToLines(next.state.userLocked.windowRules));
    setNotesText(listToLines(next.state.notes));
  }, []);

  const load = useCallback(async (discardDraft: boolean) => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError('');
    setConflict(false);
    try {
      const next = await loadSceneState();
      if (requestSequence.current !== sequence) return;
      if (next === null) {
        setError('对话窗口已切换，请重新打开场景与故事状态。');
        return;
      }
      const normalized = normalizeWindowSceneStateForSave(next.state);
      const currentDraft = draftRef.current;
      const currentSaved = savedRef.current;
      setView(next);
      setSaved(normalized);
      if (discardDraft || currentDraft === null || currentSaved === null
        || !isSceneStateDirty(currentSaved, currentDraft)) {
        // 草稿未改动时同步到最新账本；有未保存修改时保留用户正在编辑的内容。
        setDraft(cloneWindowSceneState(next.state));
        setRulesText(listToLines(next.state.userLocked.windowRules));
        setNotesText(listToLines(next.state.notes));
      }
    } catch (loadError) {
      if (requestSequence.current !== sequence) return;
      setError(sceneStateErrorText(loadError));
      setConflict(loadError instanceof ApiError && loadError.code === 'SCENE_STATE_VERSION_CONFLICT');
    } finally {
      if (requestSequence.current === sequence) setLoading(false);
    }
  }, [loadSceneState]);

  const clearAfterExit = () => {
    setView(null);
    setSaved(null);
    setDraft(null);
    setRulesText('');
    setNotesText('');
    setLoading(false);
    setSaving(false);
    setResetting(false);
    setEnabledBusy(false);
    setError('');
    setConflict(false);
    setNote('');
    preserveLocked.current = true;
  };

  useEffect(() => {
    if (!open) return;
    setConflict(false);
    setError('');
    setNote('');
    void load(true);
    return () => { requestSequence.current += 1; };
  }, [open, windowId, load]);

  // 生成结束、窗口切换或设置变更后：草稿没改动才静默同步，避免覆盖用户编辑。
  useEffect(() => {
    if (!open) return;
    const currentDraft = draftRef.current;
    const currentSaved = savedRef.current;
    if (currentDraft === null || currentSaved === null) return;
    if (isSceneStateDirty(currentSaved, currentDraft)) return;
    void load(false);
  }, [revision, open, load]);

  const effectiveEnabled = effectiveSceneLedgerEnabled(dialogueMode, explicitEnabled);
  const busy = generating || Boolean(view?.busy);
  const dirty = draft !== null && saved !== null && isSceneStateDirty(saved, draft);
  const editingDisabled = busy || loading || saving || resetting || enabledBusy;

  const edit = (mutate: (next: WindowSceneState) => void) => {
    if (editingDisabled) return;
    setDraft(current => {
      if (current === null) return current;
      const next = cloneWindowSceneState(current);
      mutate(next);
      return next;
    });
  };

  const handleSave = async () => {
    if (draft === null || view === null || editingDisabled) return;
    const normalized = normalizeWindowSceneStateForSave(draft);
    setDraft(cloneWindowSceneState(normalized));
    setSaving(true);
    setError('');
    setConflict(false);
    setNote('');
    try {
      const next = await saveSceneState(normalized, view.version);
      if (next === null) {
        setError('对话窗口已切换，请重新打开场景与故事状态。');
        return;
      }
      applyView(next);
      setNote('场景账本已保存。');
    } catch (saveError) {
      if (saveError instanceof ApiError && saveError.code === 'SCENE_STATE_VERSION_CONFLICT') setConflict(true);
      setError(sceneStateErrorText(saveError));
      if (saveError instanceof ApiError && saveError.code === 'WINDOW_GENERATING') void load(false);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (editingDisabled) return;
    const accepted = await confirm({
      title: '清空场景账本',
      description: <span className="dialogue-scene-confirm">
        <span>清空后当前窗口的时空、在场人物、人物档案、目标、关系基调与便签都会被移除，下一轮由模型重新建立。</span>
        <label className="dialogue-scene-confirm-option">
          <Checkbox defaultChecked onChange={event => { preserveLocked.current = event.target.checked; }} />
          <span>保留用户锁定规则</span>
        </label>
      </span>,
      confirmLabel: '清空场景',
      tone: 'danger'
    });
    if (!accepted) return;
    const keepLocked = preserveLocked.current;
    setResetting(true);
    setError('');
    setConflict(false);
    setNote('');
    try {
      const next = await resetSceneState(keepLocked);
      if (next === null) {
        setError('对话窗口已切换，请重新打开场景与故事状态。');
        return;
      }
      applyView(next);
      setNote(keepLocked ? '场景账本已清空，用户锁定规则已保留。' : '场景账本与用户锁定规则都已清空。');
    } catch (resetError) {
      setError(sceneStateErrorText(resetError));
      if (resetError instanceof ApiError && resetError.code === 'WINDOW_GENERATING') void load(false);
    } finally {
      setResetting(false);
    }
  };

  const handleEnabledChange = async (next: boolean | null) => {
    if (enabledBusy) return;
    setEnabledBusy(true);
    setError('');
    setNote('');
    try {
      const failure = await onChangeEnabled(next);
      if (failure) {
        setError(failure);
        return;
      }
      setNote(next === null ? '已恢复跟随对话模式。' : next ? '场景账本已开启。' : '场景账本已关闭。');
    } catch (toggleError) {
      setError(sceneStateErrorText(toggleError));
    } finally {
      setEnabledBusy(false);
    }
  };

  const updatePresent = (index: number, patch: Partial<PresentEntry>) =>
    edit(next => { next.present[index] = { ...next.present[index], ...patch }; });
  const updateProfile = (index: number, patch: Partial<CharacterProfileEntry>) =>
    edit(next => { next.characterProfiles[index] = { ...next.characterProfiles[index], ...patch }; });
  const updateGoal = (index: number, patch: Partial<SceneGoalEntry>) =>
    edit(next => { next.goals[index] = { ...next.goals[index], ...patch }; });
  const noteCount = linesToList(notesText).length;
  const ruleCount = linesToList(rulesText).length;

  return <Modal open={open} onClose={onClose} title="场景与故事状态"
    description="只作用于当前对话窗口；聊天气泡与主面板保持原有节奏。"
    className="dialogue-scene-state-modal" source={source} onExited={clearAfterExit}>
    <div className="dialogue-scene-state">
      <div className="dialogue-scene-state-status">
        <div className="dialogue-scene-state-headline">
          <span className="dialogue-scene-state-dot" data-on={effectiveEnabled || undefined} aria-hidden="true" />
          <span>{effectiveEnabled ? '当前窗口已启用场景账本' : '当前窗口未启用场景账本'}</span>
        </div>
        <p className="dialogue-scene-state-summary">
          {dialogueMode === 'story' ? '故事模式' : '普通对话'} · {sceneLedgerModeSummary(dialogueMode, explicitEnabled)}
        </p>
        <Switch label="场景账本" checked={effectiveEnabled} busy={enabledBusy}
          disabled={busy || loading || saving || resetting}
          onCheckedChange={checked => void handleEnabledChange(checked)} />
        {explicitEnabled !== null
          ? <Button size="sm" className="dialogue-scene-state-restore" disabled={busy || loading || saving || resetting || enabledBusy}
              onClick={() => void handleEnabledChange(null)}>恢复默认</Button>
          : null}
      </div>

      {busy
        ? <div className="dialogue-scene-readonly" role="status">
            <Icon name="clock" size={16} />
            <span>当前窗口正在生成回复，场景账本暂为只读；生成结束后会自动读取最新状态。</span>
          </div>
        : null}

      {view?.enabled && view.lastScenePatchInvalid && !busy
        ? <p className="dialogue-scene-readonly dialogue-scene-patch-warning" role="status">上轮回复的场景数据格式有误，未通过校验的内容已跳过。</p>
        : null}

      {conflict
        ? <div className="dialogue-scene-conflict" role="alert">
            <p>{error || '场景账本已在别处更新。'}</p>
            <Button size="sm" disabled={loading} onClick={() => void load(true)}>载入最新状态</Button>
          </div>
        : error
          ? <p className="dialogue-scene-error" role="alert">{error}</p>
          : null}

      {loading && draft === null
        ? <p className="dialogue-scene-loading" role="status">正在读取场景账本…</p>
        : draft === null
          ? <p className="dialogue-scene-loading" role="status">暂时没有可编辑的场景账本。</p>
          : <div className="dialogue-scene-state-body">
              <Disclosure title="时空与场景" description="时钟、地点、天气与固定样貌" defaultOpen>
                <div className="dialogue-scene-grid">
                  <Field label="时钟模式">
                    <Select value={draft.timeAndScene.clockMode} disabled={editingDisabled}
                      onChange={event => edit(next => { next.timeAndScene.clockMode = event.target.value === 'story' ? 'story' : 'realtime'; })}>
                      <option value="realtime">实时时钟</option>
                      <option value="story">剧情时钟</option>
                    </Select>
                  </Field>
                  <TextField label="时间" value={draft.timeAndScene.storyTime} disabled={editingDisabled}
                    onChange={value => edit(next => { next.timeAndScene.storyTime = value; })} />
                  <TextField label="地点" value={draft.timeAndScene.location} disabled={editingDisabled}
                    onChange={value => edit(next => { next.timeAndScene.location = value; })} />
                  <TextField label="子地点" value={draft.timeAndScene.subLocation} disabled={editingDisabled}
                    onChange={value => edit(next => { next.timeAndScene.subLocation = value; })} />
                  <TextField label="天气" value={draft.timeAndScene.weather} disabled={editingDisabled}
                    onChange={value => edit(next => { next.timeAndScene.weather = value; })} />
                  <TextField label="光线与氛围" value={draft.timeAndScene.lightingAndEnv} disabled={editingDisabled}
                    onChange={value => edit(next => { next.timeAndScene.lightingAndEnv = value; })} multiline />
                  <TextField label="固定样貌" value={draft.timeAndScene.fixedAppearance} disabled={editingDisabled}
                    hint="进入新地点时固化建筑风格、主色调与核心家具布局。"
                    onChange={value => edit(next => { next.timeAndScene.fixedAppearance = value; })} multiline className="dialogue-scene-wide" />
                </div>
              </Disclosure>

              <Disclosure title="在场人物" description={`${draft.present.length} 位在场`}>
                <div className="dialogue-scene-list">
                  {draft.present.map((entry, index) => <EntryCard key={`present-${index}`}
                    title={entry.name || `第 ${index + 1} 位`} disabled={editingDisabled}
                    onRemove={() => edit(next => { next.present.splice(index, 1); })}>
                    <TextField label="姓名" value={entry.name} disabled={editingDisabled}
                      onChange={value => updatePresent(index, { name: value })} />
                    <Field label="身份">
                      <Select value={entry.kind} disabled={editingDisabled}
                        onChange={event => updatePresent(index, { kind: event.target.value as PresentEntry['kind'] })}>
                        <option value="role">AI 角色</option>
                        <option value="protagonist">主角</option>
                        <option value="npc">配角</option>
                      </Select>
                    </Field>
                    <TextField label="位置" value={entry.position} disabled={editingDisabled}
                      onChange={value => updatePresent(index, { position: value })} />
                    <TextField label="动作" value={entry.action} disabled={editingDisabled}
                      onChange={value => updatePresent(index, { action: value })} />
                    <TextField label="手持物" value={entry.holding} disabled={editingDisabled}
                      onChange={value => updatePresent(index, { holding: value })} />
                    <TextField label="外观差分" value={entry.appearanceDelta} disabled={editingDisabled}
                      onChange={value => updatePresent(index, { appearanceDelta: value })} />
                    <TextField label="情绪" value={entry.mood} disabled={editingDisabled}
                      onChange={value => updatePresent(index, { mood: value })} />
                    <TextField label="潜台词" value={entry.subtext} disabled={editingDisabled}
                      onChange={value => updatePresent(index, { subtext: value })} />
                  </EntryCard>)}
                  {draft.present.length === 0 ? <p className="dialogue-scene-empty">还没有记录在场人物。</p> : null}
                </div>
                <Button size="sm" icon="plus" disabled={editingDisabled} className="dialogue-scene-add"
                  onClick={() => edit(next => {
                    next.present.push({ name: '', kind: 'npc', position: '', action: '', holding: '', appearanceDelta: '', mood: '', subtext: '' });
                  })}>新增在场人物</Button>
              </Disclosure>

              <Disclosure title="空间关系" description="人物之间的方位、距离与遮挡">
                <TextField label="空间关系" value={draft.spatialRelations} disabled={editingDisabled}
                  placeholder="例如：主角坐在书桌后，角色站在窗边，两人相距两步。"
                  onChange={value => edit(next => { next.spatialRelations = value; })} multiline rows={4} />
              </Disclosure>

              <Disclosure title="人物档案" description={`${draft.characterProfiles.length} 份档案`}>
                <div className="dialogue-scene-list">
                  {draft.characterProfiles.map((profile, index) => <EntryCard key={`profile-${index}`}
                    title={profile.name || `第 ${index + 1} 份`} disabled={editingDisabled}
                    onRemove={() => edit(next => { next.characterProfiles.splice(index, 1); })}>
                    <TextField label="姓名" value={profile.name} disabled={editingDisabled}
                      onChange={value => updateProfile(index, { name: value })} />
                    <Field label="状态">
                      <Select value={profile.status} disabled={editingDisabled}
                        onChange={event => updateProfile(index, { status: event.target.value as CharacterProfileEntry['status'] })}>
                        <option value="present">在场</option>
                        <option value="offscreen">离场</option>
                      </Select>
                    </Field>
                    <TextField label="外貌" value={profile.appearance} disabled={editingDisabled}
                      onChange={value => updateProfile(index, { appearance: value })} multiline />
                    <TextField label="穿着" value={profile.clothing} disabled={editingDisabled}
                      onChange={value => updateProfile(index, { clothing: value })} multiline />
                    <TextField label="离场位置" value={profile.offscreenLocation} disabled={editingDisabled}
                      onChange={value => updateProfile(index, { offscreenLocation: value })} />
                    <TextField label="离场活动" value={profile.offscreenActivity} disabled={editingDisabled}
                      onChange={value => updateProfile(index, { offscreenActivity: value })} />
                    <TextField label="知情边界" value={profile.knowledgeBoundary} disabled={editingDisabled}
                      hint="记录这个人知道什么、不知道什么，避免越界知情。"
                      onChange={value => updateProfile(index, { knowledgeBoundary: value })} multiline className="dialogue-scene-wide" />
                  </EntryCard>)}
                  {draft.characterProfiles.length === 0 ? <p className="dialogue-scene-empty">还没有持久配角档案。</p> : null}
                </div>
                <Button size="sm" icon="plus" disabled={editingDisabled} className="dialogue-scene-add"
                  onClick={() => edit(next => {
                    next.characterProfiles.push({ name: '', appearance: '', clothing: '', status: 'present',
                      offscreenLocation: '', offscreenActivity: '', knowledgeBoundary: '' });
                  })}>新增人物档案</Button>
              </Disclosure>

              <Disclosure title="目标账本" description={`${draft.goals.length} 个目标`}>
                <div className="dialogue-scene-list">
                  {draft.goals.map((goal, index) => <EntryCard key={`goal-${index}`}
                    title={goal.title || `第 ${index + 1} 个目标`} disabled={editingDisabled}
                    onRemove={() => edit(next => { next.goals.splice(index, 1); })}>
                    <TextField label="目标" value={goal.title} disabled={editingDisabled}
                      onChange={value => updateGoal(index, { title: value })} />
                    <Field label="进度">
                      <Select value={goal.status} disabled={editingDisabled}
                        onChange={event => updateGoal(index, { status: event.target.value as SceneGoalEntry['status'] })}>
                        <option value="active">进行中</option>
                        <option value="completed">已完成</option>
                      </Select>
                    </Field>
                    <TextField label="进展" value={goal.progress} disabled={editingDisabled}
                      onChange={value => updateGoal(index, { progress: value })} multiline className="dialogue-scene-wide" />
                  </EntryCard>)}
                  {draft.goals.length === 0 ? <p className="dialogue-scene-empty">还没有记录目标。</p> : null}
                </div>
                <Button size="sm" icon="plus" disabled={editingDisabled} className="dialogue-scene-add"
                  onClick={() => edit(next => { next.goals.push({ title: '', progress: '', status: 'active' }); })}>新增目标</Button>
              </Disclosure>

              <Disclosure title="关系与基调" description="当前互动语气与关系动态">
                <div className="dialogue-scene-grid">
                  <TextField label="基调" value={draft.relationshipAndTone.tone} disabled={editingDisabled}
                    onChange={value => edit(next => { next.relationshipAndTone.tone = value; })} />
                  <TextField label="关系动态" value={draft.relationshipAndTone.relationshipDynamics} disabled={editingDisabled}
                    onChange={value => edit(next => { next.relationshipAndTone.relationshipDynamics = value; })} multiline className="dialogue-scene-wide" />
                </div>
              </Disclosure>

              <Disclosure title="用户锁定" description="模型只读，合并补丁时严格保留">
                <div className="dialogue-scene-lock-note">
                  <Icon name="shield" size={16} />
                  <span><strong>模型只读</strong>　这些内容只由你维护，模型不会修改、覆盖或删除。</span>
                </div>
                <div className="dialogue-scene-grid">
                  <TextField label="窗口规则" value={rulesText} disabled={editingDisabled}
                    hint={`每行一条，最多保留 ${MAX_WINDOW_RULES} 条；当前 ${ruleCount} 条。`}
                    onChange={value => {
                      setRulesText(value);
                      edit(next => { next.userLocked.windowRules = linesToList(value); });
                    }} multiline rows={4} className="dialogue-scene-wide" />
                  <TextField label="主角外观" value={draft.userLocked.protagonistAppearance} disabled={editingDisabled}
                    hint="留空时按主角 POV 呈现，不额外锁定外观。"
                    onChange={value => edit(next => { next.userLocked.protagonistAppearance = value; })} multiline className="dialogue-scene-wide" />
                </div>
              </Disclosure>

              <Disclosure title="便签" description={`${noteCount} / ${MAX_NOTES}`}>
                <TextField label="便签" value={notesText} disabled={editingDisabled}
                  hint={`每行一条，当前 ${noteCount} / ${MAX_NOTES} 条；保存时保留前 ${MAX_NOTES} 条。`}
                  onChange={value => {
                    setNotesText(value);
                    edit(next => { next.notes = linesToList(value); });
                  }} multiline rows={5} className="dialogue-scene-wide" />
                <p className="dialogue-scene-count" data-over={noteCount > MAX_NOTES || undefined}>
                  {noteCount} / {MAX_NOTES}
                </p>
              </Disclosure>
            </div>}

      <div className="dialogue-scene-state-note" role="status" aria-live="polite">{note}</div>

      <footer className="dialogue-scene-state-actions">
        <div className="dialogue-scene-state-actions-group">
          <Button size="sm" variant="danger" icon="trash" disabled={editingDisabled}
            onClick={() => void handleReset()}>清空场景</Button>
          <Button size="sm" icon="refresh" disabled={loading || saving || resetting} busy={loading}
            onClick={() => void load(false)}>刷新</Button>
        </div>
        <div className="dialogue-scene-state-actions-group">
          <Button size="sm" disabled={saving || resetting} onClick={onClose}>关闭</Button>
          <Button size="sm" variant="primary" busy={saving} disabled={editingDisabled || !dirty}
            onClick={() => void handleSave()}>保存修改</Button>
        </div>
      </footer>
    </div>
  </Modal>;
}
