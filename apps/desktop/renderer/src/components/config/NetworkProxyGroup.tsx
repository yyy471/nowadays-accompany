import { errorText } from '../../lib/error-text';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { Button, Field, Input, Select, StatusDot } from '../../ui';
import {
  NETWORK_PROXY_MODES,
  isNetworkProxyDirty,
  networkProxyEffectiveText,
  networkProxyStatusLabel,
  networkProxySystemHint,
  toNetworkProxyDraft,
  validateNetworkProxyDraft,
  type NetworkProxyDraft,
  type NetworkProxySettings,
} from './network-proxy';
import { FORM_INVALID_HINT } from './MediaSheet';

const endpoint = '/v1/network/proxy-settings';

const emptyDraft: NetworkProxyDraft = { mode: 'auto', proxyUrl: '', noProxy: '' };

/**
 * 本机设置中的「网络代理」（DL-209）。
 * 默认跟随系统代理：没配代理的机器解析为空即直连，不需要代理的用户无需任何操作。
 */
export function NetworkProxyGroup({ active }: { active: boolean }) {
  const [settings, setSettings] = useState<NetworkProxySettings | null>(null);
  const [draft, setDraft] = useState(emptyDraft);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const proxyRef = useRef<HTMLInputElement>(null);

  // 分区可见时静默读取；隐藏即中止，避免跨页迟到回包覆盖草稿。
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setReadError('');
    void api<{ settings: NetworkProxySettings }>(endpoint, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setSettings(result.settings);
        setDraft(toNetworkProxyDraft(result.settings));
        setShowErrors(false);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setReadError(errorText(reason));
      });
    return () => controller.abort();
  }, [active]);

  const status = networkProxyStatusLabel(settings);
  const validation = validateNetworkProxyDraft(draft);
  const dirty = isNetworkProxyDirty(draft, settings);
  const canSave = settings !== null && !saving && dirty;

  const save = async () => {
    if (!validation.ok) {
      setShowErrors(true);
      setWriteError('');
      setNotice('');
      if (validation.field === 'proxyUrl') proxyRef.current?.focus({ preventScroll: true });
      return;
    }
    setShowErrors(false);
    setSaving(true);
    setWriteError('');
    setNotice('');
    try {
      const result = await api<{ settings: NetworkProxySettings }>(endpoint, {
        method: 'PUT',
        body: validation.payload,
      });
      setSettings(result.settings);
      setDraft(toNetworkProxyDraft(result.settings));
      setNotice('已保存网络代理设置，新请求立即生效');
    } catch (reason) {
      setWriteError(errorText(reason));
    } finally {
      setSaving(false);
    }
  };

  const systemHint = settings === null ? null : networkProxySystemHint(settings);
  const needsAddress = draft.mode !== 'off';

  return <div className="config-grp" id="config-local-network">
    <div className="config-grp-label"><b>网络代理</b><span className="nd-usage-caption">模型请求 · 默认跟随系统</span></div>
    <div className="config-grp-fields">
      <p className="nd-usage-caption">模型请求、记忆向量检索与工程模型转发共用这条出站策略。连接阶段上限为 30 秒；回环地址（127.0.0.1、localhost）始终直连。</p>
      <StatusDot status={status.tone} label={status.label}/>
      {settings !== null && <p className="nd-usage-caption" role="status">{networkProxyEffectiveText(settings)}</p>}
      <Field label="策略">
        <Select value={draft.mode} disabled={saving || settings === null}
          onChange={event => {
            setNotice('');
            setWriteError('');
            setDraft(previous => ({ ...previous, mode: event.target.value as typeof previous.mode }));
          }}>
          {NETWORK_PROXY_MODES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </Select>
      </Field>
      <p className="nd-usage-caption">{NETWORK_PROXY_MODES.find(item => item.value === draft.mode)?.hint}</p>
      {needsAddress && <Field label={draft.mode === 'manual' ? '代理地址' : '代理地址（可选）'}
        error={showErrors && !validation.ok ? validation.message : undefined}>
        <Input ref={proxyRef} value={draft.proxyUrl} maxLength={300} disabled={saving}
          placeholder="http://127.0.0.1:10808 或 socks5://127.0.0.1:1080"
          onChange={event => {
            setNotice('');
            setWriteError('');
            setDraft(previous => ({ ...previous, proxyUrl: event.target.value }));
          }}/>
      </Field>}
      <Field label="绕过列表（可选）">
        <Input value={draft.noProxy} maxLength={2000} disabled={saving}
          placeholder="例如 internal.example.com, *.corp.local"
          onChange={event => {
            setNotice('');
            setWriteError('');
            setDraft(previous => ({ ...previous, noProxy: event.target.value }));
          }}/>
      </Field>
      {draft.mode !== 'manual' && <p className="nd-usage-caption">留空即按策略自动判断；只有需要强制指定时才填写地址。</p>}
      {systemHint !== null && <p className="nd-usage-caption">{systemHint}</p>}
      <div>
        <div className="config-actions">
          <Button size="sm" busy={saving} disabled={!canSave} onClick={() => void save()}>保存</Button>
        </div>
        {showErrors && !validation.ok && <p className="nd-usage-caption" role="alert">{FORM_INVALID_HINT}</p>}
        {readError && <p role="alert">{readError}</p>}
        {writeError && <p role="alert">{writeError}</p>}
        {notice && <p className="nd-usage-caption" role="status">{notice}</p>}
      </div>
    </div>
  </div>;
}
