import type { IconName } from '../ui';

type Destination = { id: string; label: string; icon: IconName };

export const dockDestinations: Destination[] = [
  { id: 'home', label: '桌面', icon: 'user' },
  { id: 'roles', label: '关系', icon: 'accounts' },
  { id: 'conversation', label: '对话', icon: 'messages' },
];

export const moreDestinations: Destination[] = [
  { id: 'feed', label: '动态', icon: 'activity' },
  { id: 'role-config', label: '角色配置', icon: 'user' },
  { id: 'extensions', label: '扩展', icon: 'slots' },
  { id: 'settings', label: '设置', icon: 'settings' },
];
