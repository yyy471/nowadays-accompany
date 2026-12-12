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
export function NetworkProxyGroup({ active, initialDraft, onDraftChange, onSaving }: {
  active: boolean;
  initialDraft?: NetworkProxyDraft | null;
  onDraftChange?: (draft: NetworkProxyDraft | null) => void;
  onSaving?: (value: boolean) => void;
}) {
  const [settings, setSettings] = useState<NetworkProxySettings | null>(null);
  const [draft, setDraft] = useState(initialDraft ?? emptyDraft);
  const restored = useRef(initialDraft);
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
        setDraft(restored.current ?? toNetworkProxyDraft(result.settings));
        setShowErrors(false);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setReadError(errorText(reason));
      });
    return () => controller.abort();
  }, [active]);

  const status = networkProxyStatusLabel(settings);
  const validation = validateNetworkProxyDraft(draft, settings);
  const dirty = isNetworkProxyDirty(draft, settings);
  useEffect(() => {
    if (settings) onDraftChange?.(dirty ? draft : null);
  }, [dirty, draft, settings, onDraftChange]);
  // 旧版允许跟随系统时显式覆盖地址。这种设置须能在不切到手动档的情况下清除。
  const hasOverride = draft.mode === 'auto' && settings?.mode === 'auto' && Boolean(settings.proxyUrl);
  const canSave = settings !== null && !saving && (dirty || hasOverride);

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
    onSaving?.(true);
    setWriteError('');
    setNotice('');
    try {
      const result = await api<{ settings: NetworkProxySettings }>(endpoint, {
        method: 'PUT',
        body: validation.payload,
      });
      setSettings(result.settings);
      setDraft(toNetworkProxyDraft(result.settings));
      restored.current = null;
      onDraftChange?.(null);
      setNotice('已保存网络代理设置，新请求立即生效');
    } catch (reason) {
      setWriteError(errorText(reason));
    } finally {
      setSaving(false);
      onSaving?.(false);
    }
  };

  const addressError = showErrors && !validation.ok ? validation.message : undefined;
  const systemHint = settings && draft.mode === 'auto' ? networkProxySystemHint(settings) : null;
  const route = settings?.effective.kind === 'proxy' ? networkProxyEffectiveText(settings) : systemHint || status.label;

  return <div className="config-grp" id="config-local-network">
    <div className="config-grp-label"><b>网络代理</b>{dirty && <span className="config-network-dirty">未保存</span>}<span className="nd-usage-caption">保存后对新请求生效</span></div>
    <div className="config-grp-fields">
      <p className="nd-usage-caption">适用于模型请求、记忆向量检索和工程模型转发。连接超时为 30 秒，本机回环地址始终直连。</p>
      <div role="status" className="config-network-route nd-usage-caption">
        <span aria-hidden="true"><StatusDot status={status.tone} label={status.label} bare/></span>
        <span>{route}</span>
      </div>
      <Field label="策略" hint={hasOverride ? '旧设置指定了代理地址，保存后清除该地址并跟随系统。'
        : NETWORK_PROXY_MODES.find(item => item.value === draft.mode)?.hint}>
        <Select value={draft.mode} disabled={saving || settings === null}
          onChange={event => {
            setNotice('');
            setWriteError('');
            setShowErrors(false);
            setDraft(previous => ({ ...previous, mode: event.target.value as typeof previous.mode }));
          }}>
          {NETWORK_PROXY_MODES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </Select>
      </Field>
      {draft.mode === 'manual' && <Field label="代理地址"
        hint={addressError ? undefined : '支持 HTTP、HTTPS、SOCKS4 和 SOCKS5。'} error={addressError}>
        <Input ref={proxyRef} value={draft.proxyUrl} maxLength={300} disabled={saving}
          placeholder="例如 http://127.0.0.1:10808"
          onChange={event => {
            setNotice('');
            setWriteError('');
            setDraft(previous => ({ ...previous, proxyUrl: event.target.value }));
          }}/>
      </Field>}
      {draft.mode === 'manual' && <Field label="绕过列表（可选）">
        <Input value={draft.noProxy} maxLength={2000} disabled={saving}
          placeholder="例如 internal.example.com, *.corp.local"
          onChange={event => {
            setNotice('');
            setWriteError('');
            setDraft(previous => ({ ...previous, noProxy: event.target.value }));
          }}/>
      </Field>}
      {draft.mode === 'auto' && settings?.noProxy && <p className="nd-usage-caption">当前沿用已保存的绕过列表，可在「手动填写」中修改。</p>}
      <div className="config-actions">
        <Button size="sm" busy={saving} disabled={!canSave} onClick={() => void save()}>保存</Button>
        <div className="config-field-feedback">
          {addressError || readError || writeError
            ? <span role="alert" className="config-sheet-error">{readError || writeError || FORM_INVALID_HINT}</span>
            : notice && <span className="nd-usage-caption" role="status">{notice}</span>}
        </div>
      </div>
    </div>
  </div>;
}
