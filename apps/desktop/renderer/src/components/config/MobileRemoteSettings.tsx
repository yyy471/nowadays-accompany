import { useState } from 'react';
import { Button, Disclosure, Field, Select, copyText } from '../../ui';

export type RemoteStatus = {
  enabled: boolean;
  running: boolean;
  addresses: { name: string; address: string }[];
  address?: string;
  name?: string;
  error?: string;
  lastContactAt?: number;
};
export type RemoteChange = {
  action: 'remote';
  body: { deviceId: string; enabled: false }
    | { deviceId: string; enabled: true; address: string; previousAddress: string; port: number };
};
type Props = {
  remote: RemoteStatus;
  deviceId: string;
  port: number;
  lanRunning: boolean;
  blocked: boolean;
  busy: boolean;
  submit: (change: RemoteChange) => void;
  refresh: () => void;
};

export const remoteNotice = '此端口可能在公网可见。只接受已配对手机的签名请求，不经过中继。';

function CurrentAddress({ address, port, name, blocked }: {
  address: string; port: number; name?: string; blocked: boolean;
}) {
  const [result, setResult] = useState<'copying' | 'copied' | 'failed'>();
  const copy = async () => {
    if (blocked || document.hidden || result === 'copying') return;
    setResult('copying');
    setResult(await copyText(address) ? 'copied' : 'failed');
  };
  return <>
    <div className="config-mobile-row">
      <b>当前入口{name && ' · ' + name}</b>
      <code className="config-mobile-remote-address">[{address}]:{port}</code>
      <Button size="sm" variant="ghost" disabled={blocked} busy={result === 'copying'} onClick={copy}>复制 IPv6 地址</Button>
    </div>
    {result === 'copied' && <p className="nd-usage-caption" role="status">已复制地址，端口 {port} 请单独填写。</p>}
    {result === 'failed' && <p role="alert">复制失败，请手动复制方括号内的地址。</p>}
  </>;
}

function AddressPicker({ remote, deviceId, port, blocked, submit, refresh }: Props) {
  const [selection, setSelection] = useState('');
  const options = remote.addresses.filter(item => !remote.running || item.address !== remote.address);
  const address = options.some(item => item.address === selection) ? selection : '';
  const activate = () => {
    if (!address || blocked) return;
    submit({ action: 'remote', body: { deviceId, enabled: true, address, previousAddress: remote.address ?? '', port } });
  };
  if (!options.length && remote.running) return null;
  return <>
    {options.length ? <Field label={remote.enabled ? '重新选择公网 IPv6 地址' : '公网 IPv6 地址'}
      error={selection && !address ? '所选地址已不可用，请重新选择。' : undefined}>
      <Select name="mobile-remote-address" truncateLabel value={address} disabled={blocked}
        onChange={event => setSelection(event.target.value)}>
        <option value="">请选择家庭网卡上的地址</option>
        {options.map(item => <option key={item.address} value={item.address}>{item.address} · {item.name}</option>)}
      </Select>
    </Field> : <p>家庭网卡暂无可用的公网 IPv6 地址。请检查家庭网络是否支持 IPv6。</p>}
    <div className="config-mobile-row">
      {!!options.length && <Button size="sm" disabled={blocked || !address} onClick={activate}>
        {!remote.enabled ? '开启直连' : address && address === remote.address ? '重新监听' : '替换地址'}
      </Button>}
      <Button size="sm" variant="ghost" disabled={blocked} onClick={refresh}>刷新 IPv6 地址</Button>
    </div>
  </>;
}

export function MobileRemoteSettings(props: Props) {
  const { remote, deviceId, port, lanRunning, blocked, busy, submit } = props;
  const summary = busy ? '正在更新直连设置…' : remote.running ? '电脑已监听 · 外网可用性需用手机验证'
    : remote.enabled ? '已开启 · 电脑未监听' : '已关闭 · 无需重新配对';
  return <Disclosure title="外出直连 · IPv6" description={summary} action={remote.enabled &&
    <div className="config-mobile-row">
      <Button size="sm" disabled={blocked} onClick={() => submit({ action: 'remote', body: { deviceId, enabled: false } })}>
        关闭直连
      </Button>
    </div>}>
    <div className="config-mobile-grant config-mobile-remote">
      {remote.enabled && remote.address && <CurrentAddress key={'address:' + remote.address} address={remote.address} name={remote.name}
        port={port} blocked={blocked}/>}
      {remote.error && <p role="alert">{remote.error}</p>}
      {remote.lastContactAt !== undefined && <p className="nd-usage-caption">
        手机最近一次通过此入口验证的时间为 <time dateTime={new Date(remote.lastContactAt).toISOString()}>
          {new Date(remote.lastContactAt).toLocaleString()}
        </time>。
      </p>}
      <p>{remoteNotice}</p>
      <p className="nd-usage-caption">家庭路由器和系统防火墙都需允许此地址的 TCP 端口 {port}，无需关闭防火墙或更改全局安全设置。</p>
      {lanRunning
        ? <AddressPicker key={'picker:' + (remote.address ?? '')} {...props}/>
        : <p>请先开启局域网连接，再选择或替换直连地址。</p>}
      <p className="nd-usage-caption">开启后，先在同一 Wi-Fi 下打开 Android 端，点「设置 → 刷新授权」同步地址，再切换到手机流量测试。</p>
      <p className="nd-usage-caption">地址变化时，请在电脑上重新选择。也可以在手机设置中手动更新数字 IPv6 地址和端口。</p>
    </div>
  </Disclosure>;
}
