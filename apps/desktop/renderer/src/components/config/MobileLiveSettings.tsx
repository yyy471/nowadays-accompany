import { useRef, useState } from 'react';
import { Button, Checkbox, Disclosure, Field, Input, StatusDot, type ConfirmOptions } from '../../ui';
import { MobileLiveNotes } from './MobileLiveNotes';

type LiveOptions = { version: number; enabled: boolean; limitSeconds: number; dailySeconds: number };
type CurrentCall = {
  callId: string;
  status: 'dialing' | 'ready' | 'connected' | 'reconnecting' | 'closing' | 'unconfirmed';
  registered: number;
  usageSeconds: number;
  limitSeconds: number;
};
export type LiveStatus = LiveOptions & {
  remainingSeconds: number;
  credential: 'stored' | 'missing' | 'unavailable';
  noteCount: number;
  current?: CurrentCall;
};
export type LiveChange =
  | { action: 'live'; body: LiveOptions & { apiKey?: string; clearKey?: true } }
  | { action: 'live-end'; body: { callId: string } }
  | { action: 'live-review'; body: { callId: string; confirmed: true } }
  | { action: 'live-forget'; body: { callId: string } };
type Actions = { blocked: boolean; busy?: string; submit: (change: LiveChange) => Promise<boolean | void> };

export const callGrant = '本机启用 GPT Live 后，拨号时手机会把音频直传 OpenAI，电脑会发送角色设定、近期已授权短信和你保留的通话片段。手机可为当次通话选用较早的已授权短信片段。通话另行计费，静音期间也计费。';
const statusLabels = {
  dialing: '正在拨号', ready: '等待接通', connected: '通话中', reconnecting: '正在重连',
  closing: '正在确认通话结束', unconfirmed: '通话结束待核实',
};
const keyLabels = {
  stored: '已保存，留空保留原密钥', missing: '尚未设置', unavailable: '原密钥不可用，请重新填写',
};

function reservation(call: CurrentCall) {
  return '释放后，本次仍按 ' + Math.max(call.limitSeconds, call.usageSeconds)
    + ' 秒计入额度，从本次核实起保留 24 小时。实际费用以 OpenAI 账单为准。';
}

export function liveConfirmation(live: LiveStatus | undefined, change: LiveChange): ConfirmOptions | null | undefined {
  if (!live) return null;
  const call = live.current;
  switch (change.action) {
    case 'live':
      if (call || live.version !== change.body.version) return null;
      if (change.body.clearKey) return {
        title: '清除独立的 OpenAI 密钥？', tone: 'danger', confirmLabel: '清除并保存',
        description: '本机将关闭 GPT Live 语音通话。再次启用时需要重新输入密钥。',
      };
      if (change.body.enabled && !live.enabled) return {
        title: '在本机启用 GPT Live 语音通话？', confirmLabel: '启用并保存',
        description: '只有你另行允许的手机单聊能拨号。' + callGrant,
      };
      return;
    case 'live-end':
      if (!call || call.callId !== change.body.callId || call.status === 'unconfirmed' || call.status === 'closing') return null;
      return;
    case 'live-review':
      if (call?.status !== 'unconfirmed' || call.callId !== change.body.callId || change.body.confirmed !== true) return null;
      return {
        title: '已向 OpenAI 核实本次通话结束？', tone: 'danger', confirmLabel: '已核实结束，释放占位',
        description: '释放占位不会挂断上游通话。若尚未结束，可能继续计费。' + reservation(call),
      };
    case 'live-forget':
      return {
        title: '删除这次通话的保留片段？', tone: 'danger', confirmLabel: '删除片段',
        description: '删除后，同一授权下的手机单聊和语音续聊将无法再引用这些片段。此操作无法撤销。',
      };
  }
}

function LiveCall({ call, blocked, busy, submit }: Actions & { call: CurrentCall }) {
  const review = call.status === 'unconfirmed';
  return <div className="config-mobile-grant config-mobile-call">
    <div className="config-mobile-row">
      <span role="status"><StatusDot status={review ? 'error' : call.status === 'connected' ? 'ok' : 'dirty'}
        label={'GPT Live · ' + statusLabels[call.status]}/></span>
      <span className="nd-usage-caption">{new Date(call.registered).toLocaleString()} · 已知用量 {call.usageSeconds} 秒 / 上限 {call.limitSeconds} 秒</span>
    </div>
    {review
      ? <p role="alert">断线或关闭应用后仍可能计费。请先向 OpenAI 核实通话已结束，再释放占位。{reservation(call)}</p>
      : <p className="nd-usage-caption">确认通话结束后才能更改语音设置。断线或关闭应用后仍可能计费。</p>}
    <div className="config-mobile-row">
      {review
        ? <Button size="sm" disabled={blocked} busy={busy === 'live-review'}
            onClick={() => submit({ action: 'live-review', body: { callId: call.callId, confirmed: true } })}>核实并释放占位</Button>
        : <Button size="sm" variant="danger" disabled={blocked || call.status === 'closing'} busy={busy === 'live-end'}
            onClick={() => submit({ action: 'live-end', body: { callId: call.callId } })}>结束通话</Button>}
    </div>
  </div>;
}

type Draft = {
  version: number; enabled: boolean; limit: string; daily: string; clearKey: boolean;
  replacement: 'empty' | 'valid' | 'invalid';
};

function keyState(value: string): Draft['replacement'] {
  return !value ? 'empty' : /^[!-~]{1,512}$/.test(value) ? 'valid' : 'invalid';
}

export function MobileLiveSettings({ live, roles, visible, blocked, busy, submit }: Actions & {
  live: LiveStatus; roles: { roleId: string; name: string }[]; visible: boolean;
}) {
  const [open, setOpen] = useState(false);
  const key = useRef<HTMLInputElement>(null);
  // 只保存密钥是否有效。未编辑时跟随主机轮询，编辑后始终沿用动笔时的版本。
  const [draft, setDraft] = useState<Draft>();
  const value: Draft = draft ?? {
    version: live.version, enabled: live.enabled, limit: String(live.limitSeconds), daily: String(live.dailySeconds),
    clearKey: false, replacement: 'empty',
  };
  const stale = value.version !== live.version;
  const locked = blocked || !!live.current || stale;
  const stored = live.credential === 'stored';
  const enabled = value.enabled && !value.clearKey;
  const update = (patch: Partial<Draft>) => {
    const next = { ...value, ...patch };
    setDraft(next.enabled === live.enabled && next.limit === String(live.limitSeconds) && next.daily === String(live.dailySeconds)
      && !next.clearKey && next.replacement === 'empty' ? undefined : next);
  };
  const reset = () => {
    if (key.current) key.current.value = '';
    setDraft(undefined);
  };
  const limitSeconds = Number(value.limit);
  const dailySeconds = Number(value.daily);
  const limitError = !/^\d+$/.test(value.limit) || limitSeconds < 30 || limitSeconds > 3600
    ? '请输入 30 至 3600 的整数。' : undefined;
  const dailyError = !/^\d+$/.test(value.daily) || dailySeconds > 86400 || dailySeconds < 30 || (!limitError && dailySeconds < limitSeconds)
    ? '不能低于单次上限，最多 86400 秒，请填写整数。' : undefined;
  const keyError = value.replacement === 'invalid' ? '仅支持 1 至 512 个可见 ASCII 字符，不含空格。'
    : enabled && !stored && value.replacement === 'empty' ? '启用前请填写独立的 OpenAI 密钥。' : undefined;
  const ready = !!draft && !locked && !limitError && !dailyError && !keyError;
  const save = async () => {
    const apiKey = key.current?.value ?? '';
    if (!ready || keyState(apiKey) !== value.replacement) return;
    const saved = await submit({ action: 'live', body: {
      version: value.version, enabled, limitSeconds, dailySeconds,
      ...(value.clearKey ? { clearKey: true } : apiKey ? { apiKey } : {}),
    } });
    if (saved) reset();
  };
  const summary = (!live.enabled ? '已关闭' : !stored ? '密钥不可用' : '已启用')
    + ' · 单次 ' + live.limitSeconds + ' 秒 · 滚动 24 小时剩余 ' + live.remainingSeconds + ' / ' + live.dailySeconds + ' 秒'
    + (live.noteCount ? ' · ' + live.noteCount + ' 通有保留片段' : '') + (draft ? ' · 有未保存的修改' : '');
  return <>
    {live.current && <LiveCall call={live.current} blocked={blocked} busy={busy} submit={submit}/>}
    <Disclosure title="GPT Live 1.2 语音通话" description={summary} open={open} onOpenChange={setOpen}>
      <div className="config-mobile-grant">
        <label className="config-checkbox-row">
          <Checkbox name="mobile-live-enabled" checked={enabled} disabled={locked || value.clearKey}
            onChange={event => update({ enabled: event.target.checked })}/>
          <span>在本机启用手机语音通话</span>
        </label>
        <p className="nd-usage-caption">还需单独授权手机上的单聊。{callGrant}初始化可能计入 15 秒，服务可用性取决于地区和项目权限。</p>
        <Field label="独立的 OpenAI API 密钥" error={keyError}
          hint={value.replacement === 'valid' ? '保存后将使用新密钥。密钥仅保存在电脑上。' : keyLabels[live.credential]}>
          <Input type="password" autoComplete="off" spellCheck={false} ref={key} disabled={locked || value.clearKey}
            onChange={event => update({ replacement: keyState(event.target.value) })}/>
        </Field>
        {live.credential !== 'missing' && <label className="config-checkbox-row">
          <Checkbox name="mobile-live-clear" checked={value.clearKey} disabled={locked || value.replacement !== 'empty'}
            onChange={event => update({ clearKey: event.target.checked })}/>
          <span>清除密钥并关闭通话</span>
        </label>}
        <div className="config-mobile-limits">
          <Field label="单次上限（秒）" error={limitError}>
            <Input name="mobile-live-limit" inputMode="numeric" value={value.limit} disabled={locked}
              onChange={event => update({ limit: event.target.value })}/>
          </Field>
          <Field label="滚动 24 小时上限（秒）" error={dailyError}>
            <Input name="mobile-live-daily" inputMode="numeric" value={value.daily} disabled={locked}
              onChange={event => update({ daily: event.target.value })}/>
          </Field>
        </div>
        <p className="nd-usage-caption">电脑收到通话结束确认后，整通用量计入额度 24 小时。未确认时保留预留额度，并暂停新拨号。</p>
        {stale && <p role="alert">本机设置已更新。当前草稿未覆盖新设置，请载入最新设置后重新编辑。</p>}
        <div className="config-mobile-row">
          <Button size="sm" variant="primary" disabled={!ready} busy={busy === 'live'} onClick={save}>保存语音设置</Button>
          {draft && <Button size="sm" variant="ghost" disabled={blocked} onClick={reset}>
            {stale ? '放弃草稿并载入最新设置' : '放弃修改'}
          </Button>}
        </div>
        {visible && open && live.noteCount > 0 && <MobileLiveNotes count={live.noteCount} roles={roles} blocked={blocked} submit={submit}/>}
      </div>
    </Disclosure>
  </>;
}
