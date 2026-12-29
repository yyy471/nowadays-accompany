import { useEffect, useState, type ReactNode } from 'react';
import { Button, Checkbox, ControlButton } from '../../../ui';
import { RoleBrowser } from '../BrowserSettings';
import { T25 } from '../config-texts';
import { COMMAND_MCP_RISK, isCommandMcp } from '../extension-import';
import type { Activity, Binding, Resource } from '../settings-shared';
import { Sheet } from '../sheet/Sheet';
import { useSheet } from '../sheet/sheet-context';
import { roleResourceLists } from '../summary';
import { useWrite } from '../write-runner';
import { PcAssistant } from './PcAssistant';

type ResourceKind = 'mcp' | 'skill';
type Props = {
  kind: ResourceKind; roleId: string; roleName?: string; activityState?: Activity['state'];
  resources: Resource[]; bindings: Binding[]; loaded: boolean; busy: boolean; alert: ReactNode; error: string;
  onReload?: () => Promise<void>; onClearError: () => void; onSave: (items: Binding[]) => Promise<void>; onManage: (kind: ResourceKind) => void;
};

function ResourceName({ item }: { item: Resource }) {
  const description = typeof item.config.description === 'string' && item.config.description.trim();
  return <span className="config-resource-name">
    <strong>{item.name}</strong>
    {description && <small title={description}>{description}</small>}
    {item.kind === 'mcp' && isCommandMcp(item.config) && <small>本地命令</small>}
  </span>;
}

export function RoleResources({ kind, roleId, roleName, activityState, resources, bindings, loaded, busy, alert, error, onReload, onClearError, onSave, onManage }: Props) {
  const { sheet, open, requestClose, setBusy } = useSheet();
  const write = useWrite();
  const [selection, setSelection] = useState<string[]>([]);
  const title = kind === 'mcp' ? 'MCP' : 'Skill';
  const { current, choices } = roleResourceLists(kind, resources, bindings);
  const removing = sheet?.id === 'role-resource:remove';
  const editing = sheet?.id === 'role-resource:add' || removing;
  const target = removing && current.find(item => item.resourceId === sheet?.resourceId);
  const selected = choices.filter(item => selection.includes(item.resourceId));
  const stale = removing ? !target : selected.length !== selection.length;
  const locked = busy || write.busy || write.resuming;
  const disabled = locked || !loaded || !!onReload || !!error;
  useEffect(() => { if (editing) setBusy(busy); }, [editing, busy, setBusy]);

  const choose = (ids: string[]) => {
    onClearError();
    setSelection(ids);
  };
  const show = (trigger: HTMLElement, item?: Resource) => {
    setSelection([]);
    open({ id: item ? 'role-resource:remove' : 'role-resource:add', shape: 'compact',
      title: item ? '移除 ' + title : '为' + (roleName || '当前角色') + '添加 ' + title, resourceId: item?.resourceId, anchor: trigger, focusReturn: trigger });
  };
  const canSubmit = loaded && !onReload && !stale && (removing || selected.length > 0);
  const submit = () => {
    if (locked || !canSubmit) return;
    // 只替换本次选择的绑定，保留其他类型、旧版停用项和目录中隐藏的工程工具。
    const changed = new Set(target ? [target.resourceId] : selected.map(item => item.resourceId));
    const next = bindings.filter(item => (item.capability === 'mcp' || item.capability === 'skill')
      && !(item.capability === kind && changed.has(item.resourceId)));
    if (!removing) for (const resourceId of changed) next.push({ capability: kind, resourceId, enabled: true, modelName: null });
    void onSave(next);
  };
  const manage = <ControlButton className="config-resource-manage" onClick={() => editing ? requestClose(() => onManage(kind)) : onManage(kind)}>{T25.manage}</ControlButton>;
  const label = removing ? '移除' : selected.length ? '添加 ' + selected.length + ' 项' : '添加';
  const pause = activityState !== 'stopped';
  const ready = loaded && !alert;
  return <div className="config-prose config-role-resources">
    <header className="config-sec-head">
      <h2 tabIndex={-1}>{title}</h2>
      {ready && !choices.length ? <small className="config-muted">{kind === 'mcp' ? '暂无其他可添加项' : current.some(item => item.enabled) ? '已全部添加' : '暂无可用项'}</small>
        : <Button icon="plus" size="sm" aria-label={'添加 ' + title} aria-haspopup="dialog" disabled={disabled} onClick={event => show(event.currentTarget)}>添加</Button>}
    </header>
    {kind === 'mcp' && <PcAssistant key={roleId} roleId={roleId}/>}
    {alert || (!loaded && <p role="status">正在读取{title}…</p>)}
    {ready && <>
      {current.length === 0 && kind === 'skill' && <p className="config-muted">{roleName || '当前角色'}还没有添加 {title}。</p>}
      {current.map(item => <div className="config-role-resource" key={item.resourceId}>
        <ResourceName item={item}/>
        {!item.enabled ? <small className="config-muted">暂不可用</small>
          : kind === 'mcp' && item.config.command === 'nowadays-browser' && (
            activityState === 'active'
              ? <RoleBrowser roleId={roleId} roleName={roleName} resource={item} disabled={disabled}/>
              : <small className="config-role-browser config-muted">{activityState ? '恢复活动后可登录网站' : '正在确认活动状态…'}</small>)}
        <Button variant="ghost" size="sm" disabled={disabled} aria-haspopup="dialog" aria-label={'移除' + item.name} onClick={event => show(event.currentTarget, item)}>移除</Button>
      </div>)}
      {manage}
    </>}
    <Sheet idPrefix="role-resource:" footer={<div className="config-sheet-actions config-role-save-actions">
      <div className="config-sheet-spacer" role={error || stale ? 'alert' : undefined}>{stale ? (removing ? '该项已移除，请关闭窗口。' : '可用项已变化，请核对选择。') : error || (busy ? write.pauseNotice || '正在更新…' : '')}</div>
      <ControlButton className="config-sheet-cancel" disabled={locked} onClick={() => requestClose()}>取消</ControlButton>
      <ControlButton className="config-save-btn" busy={busy} data-on={canSubmit || undefined} disabled={locked || !canSubmit}
        onClick={submit}>{pause ? '暂停并' + label : label}</ControlButton>
    </div>}>
      {editing && <div className="config-sheet-groups"><div className="config-grp" data-sheet-group><div>
        {removing ? target && <p>从{roleName || '当前角色'}移除「{target.name}」？设置中的配置和其他角色均不受影响。</p> : <>
          {stale && <Button size="sm" disabled={locked} onClick={() => choose(selected.map(item => item.resourceId))}>
            {selected.length ? '保留其余可用项' : '清空失效选择'}
          </Button>}
          {choices.map(item => <label className="config-resource-choice" key={item.resourceId}>
            <Checkbox aria-label={item.name} checked={selection.includes(item.resourceId)}
              disabled={locked} onChange={event => choose(event.target.checked ? [...selection, item.resourceId] : selection.filter(id => id !== item.resourceId))}/>
            <ResourceName item={item}/>
          </label>)}
          {choices.some(item => item.kind === 'mcp' && isCommandMcp(item.config)) && <p className="config-sheet-note">{COMMAND_MCP_RISK}</p>}
          {manage}
        </>}
        {onReload && <Button size="sm" disabled={locked} onClick={() => void onReload()}>重新读取</Button>}
      </div></div></div>}
    </Sheet>
  </div>;
}
