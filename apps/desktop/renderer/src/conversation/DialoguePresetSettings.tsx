import { useEffect, useState } from 'react';
import { api } from '../api';
import { errorText } from '../lib/error-text';
import { Button, Disclosure, Switch } from '../ui';
import type { RoleDialoguePresetView, WindowSettingsInput, WindowView } from './api-types';
import { BUILTIN_SCENE_GROUP_KEYS } from './scene-state';

const SYSTEM_PRESET_ID = 'system';

export function DialoguePresetSettings({
  open,
  roleId,
  windowView,
  busy,
  apply,
  onConfigureDialoguePreset,
}: {
  open: boolean;
  roleId: string;
  windowView: WindowView | undefined;
  busy: boolean;
  apply: (settings: WindowSettingsInput) => Promise<void>;
  onConfigureDialoguePreset: () => void;
}) {
  const [rolePreset, setRolePreset] = useState<RoleDialoguePresetView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const mode = windowView?.dialogueMode ?? 'chat';
  const storyAutoContinue = windowView?.storyAutoContinue ?? false;

  useEffect(() => {
    if (!open || !roleId) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api<RoleDialoguePresetView>(
      `/v1/roles/${encodeURIComponent(roleId)}/dialogue-preset`,
      { signal: controller.signal },
    )
      .then(result => {
        if (controller.signal.aborted) return;
        if (result && typeof result.presetName === 'string' && result.builtinGroups) {
          setRolePreset(result);
        }
      })
      .catch(failure => {
        if (!controller.signal.aborted) setError(errorText(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, roleId, mode, storyAutoContinue]);

  const baseDisabled = !windowView;
  const validPreset = rolePreset && rolePreset.builtinGroups ? rolePreset : null;
  const fallbackName = windowView?.dialoguePreset?.name ?? '系统原生预设';
  const presetName = validPreset?.presetName ?? fallbackName;
  const isCustomPreset = validPreset ? validPreset.presetId !== SYSTEM_PRESET_ID : Boolean(windowView?.dialoguePreset);
  const enabledGroupsCount = validPreset
    ? BUILTIN_SCENE_GROUP_KEYS.filter(key => Boolean(validPreset.builtinGroups[key]?.enabled)).length
    : null;
  const snapshotItems = Array.isArray(validPreset?.presetSnapshot?.items) ? validPreset.presetSnapshot.items : null;
  const overrides = Array.isArray(validPreset?.itemOverrides) ? validPreset.itemOverrides : [];
  const customItemsCount = snapshotItems ? snapshotItems.length : null;
  const customEnabledCount = snapshotItems && validPreset
    ? snapshotItems.filter(item => {
        const override = overrides.find(
          entry => entry.presetId === validPreset.presetId && entry.itemId === item.id,
        );
        return override?.enabled ?? item.enabled;
      }).length
    : null;

  return (
    <section className="dialogue-preset-settings" aria-label="对话预设与演出模式">
      <div className="dialogue-preset-summary">
        <div className="dialogue-preset-summary-head">
          <div className="dialogue-preset-summary-title">
            <span className="dialogue-preset-summary-kicker">角色对话预设</span>
            <strong className="dialogue-preset-summary-name">{presetName}</strong>
            {isCustomPreset && validPreset ? (
              <span className="dialogue-preset-badge">v{validPreset.version}</span>
            ) : null}
            {validPreset?.templateUpdateAvailable ? (
              <span className="dialogue-preset-badge" data-tone="accent">模板有更新</span>
            ) : null}
          </div>
          <Button size="sm" onClick={onConfigureDialoguePreset}>
            去配置对话预设
          </Button>
        </div>
        <div className="dialogue-preset-summary-meta">
          {loading && !validPreset ? (
            <span className="dialogue-setting-hint">正在读取角色预设摘要…</span>
          ) : validPreset ? (
            <>
              <span className="dialogue-preset-pill">内置场景 {enabledGroupsCount} / 7</span>
              {customItemsCount !== null ? (
                <span className="dialogue-preset-pill">预设条目 {customEnabledCount} / {customItemsCount}</span>
              ) : null}
              <span className="dialogue-preset-pill">
                {validPreset.guardrailsEnabled ? '4 条守则开启' : '4 条守则关闭'}
              </span>
            </>
          ) : (
            <span className="dialogue-setting-hint">
              {mode === 'story' ? '当前为故事模式。' : '当前为普通对话模式。'}
            </span>
          )}
        </div>
        <p className="dialogue-setting-hint">
          预设模板、内置场景分组与 4 条守则在角色配置中统一管理，作用于当前角色全部直接对话窗口。
        </p>
        {error ? <p className="dialogue-reply-error" role="alert">{error}</p> : null}
      </div>

      <div className="dialogue-preset-rows" key={windowView?.windowId ?? ''}>
        <Disclosure
          title="故事模式"
          action={
            <Switch
              className="dialogue-preset-switch"
              label="故事模式"
              checked={mode === 'story'}
              aria-disabled={busy || baseDisabled}
              disabled={baseDisabled}
              onCheckedChange={enabled => void apply({ dialogueMode: enabled ? 'story' : 'chat' })}
            />
          }
        >
          <p>以小说式叙述推进，区分对白与旁白；关闭时按普通对话回复。切换同步作用于本角色全部直接对话窗口。</p>
          {mode === 'story' ? (
            <Switch
              label="输入为空时可推进故事"
              checked={storyAutoContinue}
              busy={busy}
              disabled={baseDisabled}
              onCheckedChange={enabled => void apply({ storyAutoContinue: enabled })}
            />
          ) : null}
        </Disclosure>
      </div>
    </section>
  );
}
