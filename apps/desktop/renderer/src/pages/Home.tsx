import { useEffect, useState } from 'react';
import type { AccountsResponse } from '../types';
import { api } from '../api';
import { Button, ErrorNote, Icon, IconButton, LoadingNote } from '../ui';
import { HomeScene } from '../components/home/HomeScene';
import { HomeRoleName } from '../components/home/HomeRoleName';
import { deriveOnboardingState, modelSetup, type OnboardingBinding, type OnboardingResource } from '../components/home/onboarding-steps';
import { errorText } from '../lib/error-text';
import { useThemePreset } from '../ui/presets';
import { useRoleActivity, type RoleActivityView } from '../activity/role-activity';

function activityText(activity: RoleActivityView): string {
  if (activity.initStatus === 'failed') return '初始化失败';
  if (activity.state === 'stopping') return '正在收尾';
  if (activity.state === 'stopped') return '已停止';
  return '活动中';
}

export interface HomePageProps {
  accounts?: AccountsResponse;
  selectedAccountId: string;
  outfitHomeUrl?: string | null;
  loading: boolean;
  appearanceLoading: boolean;
  onConfigureAppearance: () => void;
  error?: string;
  locked?: boolean;
  retrying?: boolean;
  onRetry: () => Promise<void>;
  onGoWorkbench: () => void;
  onCreateRole?: () => void;
  onOpenModelSettings?: (id: string) => void;
  onOpenStatus?: () => void;
  onOpenRooms?: () => void;
  onConfigureRoleModel?: () => void;
  onStartConversation?: () => void;
  onSwitchRole?: () => void;
}

/** 首页承载主题画幅、角色姓名与常用入口；起手引导旁路读取配置进度。 */
export function HomePage({
  accounts,
  selectedAccountId,
  outfitHomeUrl,
  onConfigureAppearance,
  loading,
  appearanceLoading,
  error,
  locked,
  retrying,
  onRetry,
  onGoWorkbench,
  onCreateRole,
  onOpenModelSettings,
  onOpenStatus,
  onOpenRooms,
  onConfigureRoleModel,
  onStartConversation,
  onSwitchRole,
}: HomePageProps) {
  const { preset } = useThemePreset();
  const night = preset === 'nightwave';
  const account = accounts?.accounts.find(item => item.accountId === selectedAccountId);
  const accountCount = accounts?.accounts.length ?? 0;
  const roleName = account?.nickname?.trim() || '未命名角色';
  const [setup, setSetup] = useState<(ReturnType<typeof modelSetup> & { scope: string }) | null>(null);
  const [onboardingResuming, setOnboardingResuming] = useState(false);
  const [onboardingError, setOnboardingError] = useState('');
  // 角色活动快照由 App 层的 RoleActivityProvider 统一维护；首页只订阅，不重复读取。
  const { activities: roleActivities, refresh: refreshActivities, apply: applyActivity } = useRoleActivity();
  const onboardingScope = `${selectedAccountId} ${accountCount}`;
  // 起手快照只做静默旁路读取：资源/绑定成功且当前活动快照刷新完成才展示，读取失败不报红。
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    setSetup(null);
    setOnboardingError('');
    const bindings = selectedAccountId
      ? api<{ items: OnboardingBinding[] }>(`/v1/roles/${encodeURIComponent(selectedAccountId)}/bindings`, { signal })
      : Promise.resolve({ items: [] as OnboardingBinding[] });
    Promise.all([
      api<{ items: OnboardingResource[] }>('/v1/resources', { signal }),
      bindings,
      refreshActivities(),
    ]).then(([resources, roleBindings, refreshed]) => {
      if (signal.aborted || !refreshed) return;
      setSetup({ scope: onboardingScope, ...modelSetup(resources.items, roleBindings.items) });
    }).catch(() => { /* 起手引导是辅助信息，读取失败时安静地不展示。 */ });
    return () => request.abort();
  }, [onboardingScope, refreshActivities]);
  const onboardingActivity = roleActivities.find(item => item.roleId === selectedAccountId);
  const onboarding = setup?.scope === onboardingScope ? deriveOnboardingState({
    ...setup,
    hasRole: Boolean(account),
    stopping: onboardingActivity?.state === 'stopping',
    roleActive: onboardingActivity?.state === 'active' && onboardingActivity.initStatus !== 'failed',
    roleStopped: onboardingActivity?.state === 'stopped' && onboardingActivity.initStatus !== 'failed',
  }) : null;
  const action = !loading && !error ? onboarding?.action : undefined;
  const hasSetupAction = action && action !== 'chat';
  const start = () => {
    switch (action) {
      case 'resume': void resumeOnboardingRole(); break;
      case 'configure': onConfigureRoleModel?.(); break;
      case 'enable': if (setup?.disabledServiceId) onOpenModelSettings?.(setup.disabledServiceId); break;
      case 'status': onOpenStatus?.(); break;
      case 'wait': break;
      default: onStartConversation?.();
    }
  };
  // 复用原活动接口与守卫：先确认未在活动，再恢复并写回共享快照。
  const resumeOnboardingRole = async () => {
    if (!selectedAccountId || onboardingResuming) return;
    setOnboardingResuming(true);
    setOnboardingError('');
    try {
      const roleUrl = `/v1/roles/${encodeURIComponent(selectedAccountId)}`;
      const before = await api<{ activity: { state: string } }>(`${roleUrl}/activity`);
      if (before.activity.state === 'stopped') {
        const result = await api<{ activity: RoleActivityView }>(`${roleUrl}/activity/resume`, { method: 'POST' });
        applyActivity(result.activity);
      } else {
        await refreshActivities();
      }
    } catch (error) {
      setOnboardingError(errorText(error));
    } finally {
      setOnboardingResuming(false);
    }
  };
  const showSwitchRole = Boolean(onSwitchRole && !loading && !error && (account || accountCount > 0));
  return <div className="home-studio">
    <section className="home-hero" aria-label={night ? '晚风电台桌面' : '白昼来信桌面'}>
      <HomeScene key={selectedAccountId} outfitHomeUrl={appearanceLoading ? null : outfitHomeUrl} onConfigureAppearance={onConfigureAppearance} locked={locked}
        ready={!!account && !loading && !appearanceLoading && !error} />
      <div className="home-copy">
        <h1 className="nd-visually-hidden">桌面</h1>
        <section className="home-letter" aria-label="当前角色">
          {/* 读取中、离线错误与角色资料共用同一状态位：离线只保留一条带重试的提示，避免重复展示。 */}
          <div className="home-state" data-state={error ? 'error' : !accounts && loading ? 'loading' : account ? 'ready' : 'empty'}>
            {error ? <ErrorNote busy={retrying} message={accounts?.accounts.length ? '角色资料暂时无法更新，仍显示上次的内容。' : '暂时无法读取角色资料。'} onRetry={() => { void onRetry(); }} /> : null}
            {!accounts && loading ? <div className="home-state-panel"><LoadingNote label="正在读取角色资料…" /></div> : account ? (
              <HomeRoleName name={roleName} />
            ) : !error && <p className="home-welcome">还没有角色。</p>}
          </div>
          {account && onboardingActivity ? <p className="home-activity-pill" data-activity={onboardingActivity.state}>
            <i aria-hidden="true" />
            <span>{activityText(onboardingActivity)}</span>
            {hasSetupAction && onStartConversation && <Button size="sm" variant="ghost" icon="history" className="home-history" disabled={locked} onClick={onStartConversation}>查看历史</Button>}
          </p> : null}
          <div className="home-primary-actions">
            {account && onStartConversation ? (
              <>
                <div className="home-chat-actions">
                  <Button variant="entry" icon={action === 'resume' ? 'play' : hasSetupAction ? 'settings' : 'messages'}
                    className="home-letter-primary" onClick={start} busy={onboardingResuming} disabled={locked || action === 'wait'}>
                    {action ? onboarding?.label : '进入对话'}
                  </Button>
                  {onOpenRooms && <IconButton icon="accounts" label="群聊" className="home-rooms" disabled={locked} onClick={onOpenRooms}/>}
                </div>
                {onboardingError && <p className="home-onboarding-error" role="alert">{onboardingError}</p>}
                <div className="home-link-row">
                  <Button variant="ghost" icon="notebook" className="home-letter-link" onClick={onGoWorkbench} disabled={locked}>查看关系<Icon name="chev-right" size={14} /></Button>
                  {showSwitchRole ? (
                    <Button variant="ghost" icon="person" className="home-letter-link home-switch-role" onClick={onSwitchRole} disabled={locked}
                      title={accountCount > 1 ? `共 ${accountCount} 位角色，回到选角书架` : '回到选角书架'}>{accountCount > 1 ? '切换角色' : '选择角色'}<Icon name="chev-right" size={14} /></Button>
                  ) : null}
                </div>
              </>
            ) : !loading && accounts && accounts.accounts.length === 0 && onCreateRole ? (
              <>
                <Button variant="entry" icon="accounts" className="home-letter-primary" onClick={onCreateRole} disabled={locked}>创建角色</Button>
                <div className="home-link-row">
                  <Button variant="ghost" icon="notebook" className="home-letter-link" onClick={onGoWorkbench} disabled={locked}>查看关系<Icon name="chev-right" size={14} /></Button>
                </div>
              </>
            ) : (
              <Button variant="entry" icon="notebook" className="home-letter-primary" onClick={onGoWorkbench} disabled={locked}>查看关系</Button>
            )}
          </div>
        </section>
      </div>
    </section>
  </div>;
}
