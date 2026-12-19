import type { EngineeringSettings } from '../components/config/engineering-settings';

/** 扩展页对「后台工程模型池」未配置的提示，方案 B 保持独立工程池（DL-201）。 */
export type EngineeringPoolHint = {
  kind: 'empty' | 'disabled';
  title: string;
  detail: string;
  actionLabel: string;
};

export function resolveEngineeringPoolHint(settings: Pick<EngineeringSettings, 'enabled' | 'readiness' | 'members'> | null | undefined): EngineeringPoolHint | null {
  if (!settings) return null;
  if (settings.enabled && (settings.readiness === 'unavailable' || settings.readiness === 'disabled' ||
      (settings.readiness === 'empty' && settings.members.length))) {
    return {
      kind: 'disabled', title: '默认执行器暂不可用',
      detail: '请检查默认执行器的开关、程序位置和可用模型，或更换默认执行器。',
      actionLabel: '检查执行器',
    };
  }
  if (settings.readiness === 'empty' || (settings.enabled && settings.members.length === 0)) {
    return {
      kind: 'empty',
      title: '尚未添加工程模型',
      detail: '制作扩展需要单独的工程模型。',
      actionLabel: '添加工程模型',
    };
  }
  if (settings.readiness === 'disabled' || !settings.enabled) {
    return {
      kind: 'disabled',
      title: '扩展制作未开启',
      detail: '开启后可请主角色制作扩展。',
      actionLabel: '设置扩展制作',
    };
  }
  return null;
}
