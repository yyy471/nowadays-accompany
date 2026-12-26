import type { ReactNode, Ref } from 'react';
import { DropdownMenu, type IconName } from '../../ui';
import { moreDestinations } from '../../lib/navigation';
export function MoreMenu({ label = '全部菜单', onNavigate, currentLabel, selectedPage, triggerIcon, triggerRef, triggerClassName, triggerLayout, triggerDecoration }: {
  label?: string; currentLabel?: string; selectedPage?: string; onNavigate: (page: string) => void;
  triggerIcon?: IconName; triggerRef?: Ref<HTMLButtonElement>; triggerClassName?: string;
  triggerLayout?: 'inline' | 'stacked'; triggerDecoration?: ReactNode;
}) {
  return <DropdownMenu label={label} currentLabel={currentLabel} selectedPage={selectedPage} items={moreDestinations.map(page => ({ id: page.id, label: page.label, icon: page.icon, onSelect: () => onNavigate(page.id) }))}
    triggerIcon={triggerIcon} triggerRef={triggerRef} triggerClassName={triggerClassName} triggerLayout={triggerLayout} triggerDecoration={triggerDecoration}/>;
}
