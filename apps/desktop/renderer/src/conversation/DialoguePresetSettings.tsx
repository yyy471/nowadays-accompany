import { useEffect, useState } from 'react';
import { api } from '../api';
import { errorText } from '../lib/error-text';
import { Button, Switch } from '../ui';
import type { RoleDialoguePresetView, WindowSettingsInput, WindowView } from './api-types';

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
  const [error, setError] = useState('');

  const mode = windowView?.dialogueMode ?? 'chat';
  const storyAutoContinue = windowView?.storyAutoContinue ?? false;

  useEffect(() => {
    if (!open || !roleId) return;
    const controller = new AbortController();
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
      });
    return () => controller.abort();
  }, [open, roleId, mode, storyAutoContinue]);

  const baseDisabled = !windowView;
  const validPreset = rolePreset && rolePreset.builtinGroups ? rolePreset : null;
  const fallbackName = windowView?.dialoguePreset?.name ?? '系统原生预设';
  const presetName = validPreset?.presetName ?? fallbackName;

  return (
    <section className="dialogue-preset-settings" aria-label="对话预设与演出模式">
      <div className="dialogue-preset-summary">
        <div className="dialogue-preset-summary-head">
          <div className="dialogue-preset-summary-title">
            <span className="dialogue-preset-summary-kicker">角色预设</span>
            <strong className="dialogue-preset-summary-name">{presetName}</strong>
            {validPreset?.templateUpdateAvailable ? (
              <span className="dialogue-preset-badge" data-tone="accent">模板有更新</span>
            ) : null}
          </div>
          <Button size="sm" onClick={onConfigureDialoguePreset}>
            去配置对话预设
          </Button>
        </div>
        {error ? <p className="dialogue-reply-error" role="alert">{error}</p> : null}
      </div>

      <div className="dialogue-preset-rows">
        <div className="dialogue-preset-row">
          <div className="dialogue-preset-row-info">
            <strong>故事模式</strong>
            <small>以小说式叙述推进，区分对白与旁白；作用于当前角色全部对话窗口。</small>
          </div>
          <Switch
            hideValue
            className="dialogue-preset-switch"
            label="故事模式"
            checked={mode === 'story'}
            aria-disabled={busy || baseDisabled}
            disabled={baseDisabled}
            onCheckedChange={enabled => void apply({ dialogueMode: enabled ? 'story' : 'chat' })}
          />
        </div>
        {mode === 'story' ? (
          <div className="dialogue-preset-row">
            <div className="dialogue-preset-row-info">
              <strong>输入为空时可推进故事</strong>
              <small>留空发送时由角色直接续写下一段。</small>
            </div>
            <Switch
              hideValue
              className="dialogue-preset-switch"
              label="输入为空时可推进故事"
              checked={storyAutoContinue}
              busy={busy}
              disabled={baseDisabled}
              onCheckedChange={enabled => void apply({ storyAutoContinue: enabled })}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
