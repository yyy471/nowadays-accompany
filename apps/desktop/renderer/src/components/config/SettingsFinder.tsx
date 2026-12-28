import { useState } from 'react';
import { Button, Modal, SearchInput } from '../../ui';
import { settingSections, type SettingsSection } from './settings-shared';

type Target = SettingsSection | 'browser' | 'role-browser';
const targets: ReadonlyArray<{ id: Target; title: string; hint: string }> = [
  ...settingSections,
  { id: 'skill', title: '技能', hint: '导入 Skill 和官方技能' },
  { id: 'embedding', title: '记忆搜索', hint: '语义搜索、向量模型' },
  { id: 'role-browser', title: '为角色打开浏览器', hint: '选择角色，在专用窗口登录网站或完成验证' },
  { id: 'browser', title: '共用浏览器程序', hint: 'Chrome、Edge 程序位置' },
];

/** 只匹配界面标题与公开别名，不收集服务地址、角色名或凭据。 */
export function SettingsFinder({ onSelect, roleNames, browserAvailable }: {
  onSelect: (id: Target, roleId?: string) => void;
  roleNames: ReadonlyMap<string, string>; browserAvailable: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [next, setNext] = useState<{ id: Target; roleId?: string }>();
  const [choosingRole, setChoosingRole] = useState(false);
  const search = query.trim().toLowerCase();
  const rows = targets.filter(item => (item.title + item.hint).toLowerCase().includes(search));
  return <>
    <Button size="sm" variant="ghost" icon="search" onClick={() => { setQuery(''); setChoosingRole(false); setOpen(true); }}>查找设置</Button>
    <Modal title="查找设置" open={open} onClose={() => setOpen(false)} onExited={() => {
      if (next) { setNext(undefined); onSelect(next.id, next.roleId); }
    }}>
      <div className="config-find">
        {choosingRole ? <div className="config-find-list">
          <Button size="sm" variant="ghost" icon="chev-left" onClick={() => setChoosingRole(false)}>返回搜索结果</Button>
          <p>选择角色，在 MCP 中添加浏览器或登录网站。</p>
          {!browserAvailable ? <p>共用浏览器暂不可用，请先在「工具与技能」里检查浏览器程序。</p>
            : !roleNames.size ? <p>请先在「角色管理」中添加角色。</p> : [...roleNames].map(([roleId, name]) =>
              <Button variant="ghost" key={roleId} onClick={() => {
                setNext({ id: 'role-browser', roleId }); setOpen(false);
              }}>{name}</Button>)}
        </div> : <>
          <SearchInput label="搜索设置名称" placeholder="手机、浏览器、Codex…" value={query}
            onChange={event => setQuery(event.target.value)} clear={{ label: '清除搜索', onClear: () => setQuery('') }}/>
          <div className="config-find-list">
            {!rows.length && <p role="status">没有匹配的设置。查找服务名称请进入对应清单。</p>}
            {rows.map(item => <Button key={item.id} variant="ghost" onClick={() => {
              if (item.id === 'role-browser') { setChoosingRole(true); return; }
              setNext({ id: item.id }); setOpen(false);
            }}><strong>{item.title}</strong><small>{item.hint}</small></Button>)}
          </div>
        </>}
      </div>
    </Modal>
  </>;
}
