import type { ReactNode } from 'react';
import { ListDetailLayout } from '../../ui';

/** 材料选择与衣柜归并共用同一清单和详情导航。是否勾选始终由清单控制。 */
export function ImportWorkspace({ listTitle, list, detailKey, title, children, split = true }: {
  listTitle: string;
  list: (open: (trigger: HTMLElement) => void) => ReactNode;
  detailKey: string;
  title: string;
  children: ReactNode;
  split?: boolean;
}) {
  if (!split) return list(() => {});
  return <ListDetailLayout className="role-material-layout" listTitle={listTitle} listKey={listTitle} list={list}
    detail={detailKey ? {
      key: detailKey, title,
      content: <div className="role-import-reader">{children}</div>,
    } : undefined}
    emptyDetail={<p className="role-transfer-notice">点击材料名称查看内容。勾选后才会导入。</p>}/>;
}
