import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AccountsResponse } from '../types';
import { api } from '../api';
import { Button, ErrorNote, Icon, LoadingNote } from '../ui';
import type { RoleFaceImage } from '../components/RoleFace';
import { HomeScene } from '../components/home/HomeScene';
import { deriveOnboardingState, hasUsableChatBinding, type OnboardingSnapshot } from '../components/home/onboarding-steps';
import { errorText } from '../lib/error-text';
import { useThemePreset } from '../ui/presets';
import { useRoleActivity, type RoleActivityView } from '../activity/role-activity';

const ONBOARDING_COLLAPSED_KEY = 'nowadays-home-onboarding-collapsed';

function readOnboardingCollapsed(): boolean {
  try { return window.localStorage.getItem(ONBOARDING_COLLAPSED_KEY) !== '0'; } catch { return true; }
}

function activityText(activity: RoleActivityView): string {
  if (activity.state === 'stopping') return '正在收尾';
  if (activity.state === 'stopped') return '已停止';
  return '活动中';
}

export interface HomePageProps {
  accounts?: AccountsResponse;
  selectedAccountId: string;
  faceImage?: RoleFaceImage;
  outfitHomeUrl?: string | null;
  outfitName?: string | null;
  loading: boolean;
  appearanceLoading: boolean;
  hasOutfits: boolean;
  error?: string;
  locked?: boolean;
  retrying?: boolean;
  onRetry: () => Promise<void>;
  onGoWorkbench: () => void;
  onCreateRole?: () => void;
  onOpenModelSettings?: () => void;
  onConfigureRoleModel?: () => void;
  onStartConversation?: () => void;
  onSwitchRole?: () => void;
}

function ReadingGroup({ index, children }: { index: 0 | 1 | 2; children: ReactNode }) {
  return <div data-home-reading={index}>{children}</div>;
}

type OnboardingResource = { kind: string; enabled: boolean };
type OnboardingBinding = { capability?: string; resourceId?: string; modelName?: string | null; enabled?: boolean };

/** 首页承载主题画幅、角色姓名与常用入口；起手引导旁路读取配置进度。 */
export function HomePage({
  accounts,
  selectedAccountId,
  outfitHomeUrl,
  hasOutfits,
  loading,
  appearanceLoading,
  error,
  locked,
  retrying,
  onRetry,
  onGoWorkbench,
  onCreateRole,
  onOpenModelSettings,
  onConfigureRoleModel,
  onStartConversation,
  onSwitchRole,
}: HomePageProps) {
  const { preset } = useThemePreset();
  const night = preset === 'nightwave';
  const account = accounts?.accounts.find(item => item.accountId === selectedAccountId);
  const accountCount = accounts?.accounts.length ?? 0;
  const roleName = account?.nickname?.trim() || '未命名角色';
  const [onboardingCapabilities, setOnboardingCapabilities] = useState<{ resources: OnboardingResource[]; bindings: OnboardingBinding[] } | null>(null);
  const [onboardingActivityScope, setOnboardingActivityScope] = useState<string | null>(null);
  const [onboardingCollapsed, setOnboardingCollapsed] = useState(readOnboardingCollapsed);
  const [onboardingResuming, setOnboardingResuming] = useState(false);
  const [onboardingError, setOnboardingError] = useState('');
  // 角色活动快照由 App 层的 RoleActivityProvider 统一维护；首页只订阅，不重复读取。
  const { activities: roleActivities, refresh: refreshActivities, apply: applyActivity } = useRoleActivity();
  const onboardingScope = `${selectedAccountId} ${accountCount}`;
  const lastOnboardingScope = useRef<string | null>(null);
  // 起手快照只做静默旁路读取：资源/绑定成功且当前活动快照刷新完成才展示，读取失败不报红。
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    // 角色切换或数量变化时清空旧快照并刷新共享活动；恢复活动后由 Provider 快照直接更新。
    if (lastOnboardingScope.current !== onboardingScope) {
      lastOnboardingScope.current = onboardingScope;
      setOnboardingCapabilities(null);
      setOnboardingActivityScope(null);
      setOnboardingError('');
      void refreshActivities().then(ok => {
        if (!signal.aborted && ok) setOnboardingActivityScope(onboardingScope);
      });
    }
    const bindings = selectedAccountId
      ? api<{ items: OnboardingBinding[] }>(`/v1/roles/${encodeURIComponent(selectedAccountId)}/bindings`, { signal })
      : Promise.resolve({ items: [] as OnboardingBinding[] });
    Promise.all([
      api<{ items: OnboardingResource[] }>('/v1/resources', { signal }),
      bindings,
    ]).then(([resources, roleBindings]) => {
      if (signal.aborted) return;
      setOnboardingCapabilities({ resources: resources.items, bindings: roleBindings.items });
    }).catch(() => { /* 起手引导是辅助信息，读取失败时安静地不展示。 */ });
    return () => request.abort();
  }, [onboardingScope, refreshActivities]);
  const onboardingActivity = roleActivities.find(item => item.roleId === selectedAccountId);
  const onboardingSnapshot = useMemo<OnboardingSnapshot | null>(() => {
    if (!onboardingCapabilities || onboardingActivityScope !== onboardingScope) return null;
    return {
      hasRole: Boolean(selectedAccountId),
      roleId: selectedAccountId,
      hasEnabledModelService: onboardingCapabilities.resources.some(item => item.kind === 'model' && item.enabled),
      hasChatBinding: hasUsableChatBinding(onboardingCapabilities.bindings),
      roleActive: onboardingActivity?.state === 'active',
      roleStopped: onboardingActivity?.state === 'stopped' && onboardingActivity?.initStatus !== 'failed',
    };
  }, [onboardingCapabilities, selectedAccountId, onboardingActivity, onboardingActivityScope, onboardingScope]);
  const onboarding = onboardingSnapshot ? deriveOnboardingState(onboardingSnapshot) : null;
  const showOnboarding = !!onboarding && onboarding.visible && !loading && !error;
  const toggleOnboarding = () => {
    setOnboardingCollapsed(previous => {
      const next = !previous;
      try { window.localStorage.setItem(ONBOARDING_COLLAPSED_KEY, next ? '1' : '0'); } catch { /* 本机偏好不可写时仅保留本次状态。 */ }
      return next;
    });
  };
  // 复用原活动接口与守卫：先确认未在活动，再恢复并写回共享快照。
  const resumeOnboardingRole = async () => {
    if (!selectedAccountId || onboardingResuming) return;
    setOnboardingResuming(true);
    setOnboardingError('');
    try {
      const roleUrl = `/v1/roles/${encodeURIComponent(selectedAccountId)}`;
      const before = await api<{ activity: { state: string } }>(`${roleUrl}/activity`);
      if (before.activity.state !== 'active') {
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
      <HomeScene key={selectedAccountId} outfitHomeUrl={appearanceLoading ? null : outfitHomeUrl} hasOutfits={hasOutfits}
        ready={!!account && !loading && !appearanceLoading && !error} />
      <div className="home-copy">
        <h1 className="nd-visually-hidden">书房</h1>
        <section className="home-letter" aria-label="当前角色">
          <ReadingGroup index={0}>
            {/* 读取中、离线错误与角色资料共用同一状态位：离线只保留一条带重试的提示，避免重复展示。 */}
            <div className="home-state" data-state={error ? 'error' : !accounts && loading ? 'loading' : account ? 'ready' : 'empty'}>
              {error ? <ErrorNote busy={retrying} message={accounts?.accounts.length ? '角色资料暂时无法更新，仍显示上次的内容。' : '暂时无法读取角色资料。'} onRetry={() => { void onRetry(); }} /> : null}
              {!accounts && loading ? <div className="home-state-panel"><LoadingNote label="正在读取角色资料…" /></div> : account ? (
                <div className="home-account">
                  <h2 title={account.nickname?.trim() || account.accountId}><span>{roleName}</span></h2>
                </div>
              ) : !error && <p className="home-welcome">还没有角色。</p>}
            </div>
          </ReadingGroup>
          {account && onboardingActivity ? <ReadingGroup index={1}>
            <p className="home-activity-pill" data-activity={onboardingActivity.state}>
              <i aria-hidden="true" />
              <span>{activityText(onboardingActivity)}</span>
            </p>
          </ReadingGroup> : null}
          <ReadingGroup index={2}>
            <div className="home-primary-actions">
              {account && onStartConversation ? (
                <>
                  <Button variant="entry" icon="messages" className="home-letter-primary" onClick={onStartConversation} disabled={locked}>开始对话</Button>
                  <div className="home-link-row">
                    <Button variant="ghost" icon="notebook" className="home-letter-link" onClick={onGoWorkbench} disabled={locked}>查看关系<Icon name="chev-right" size={14} /></Button>
                    {showSwitchRole ? (
                      <Button variant="ghost" icon="accounts" className="home-letter-link home-switch-role" onClick={onSwitchRole} disabled={locked}
                        title={accountCount > 1 ? `共 ${accountCount} 位角色，回到选角书架` : '回到选角书架'}>切换角色<Icon name="chev-right" size={14} /></Button>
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
          </ReadingGroup>
        </section>
        <ReadingGroup index={2}>
          {showOnboarding && onboarding ? <section className="home-onboarding" aria-label="起手引导">
            <Button variant="ghost" className="home-onboarding-head" aria-expanded={!onboardingCollapsed} aria-controls="home-onboarding-steps" onClick={toggleOnboarding}>
              <strong>起手三步</strong>
              <span className="home-onboarding-progress">已完成 {onboarding.completedCount}/{onboarding.totalCount} 项</span>
              <Icon name="chev-right" size={14} />
            </Button>
            {onboardingError ? <p className="home-onboarding-error" role="alert">{onboardingError}</p> : null}
            <ol id="home-onboarding-steps" className="home-onboarding-steps" hidden={onboardingCollapsed}>
              {onboarding.steps.map(step => {
                const action = step.recovery ? () => { void resumeOnboardingRole(); }
                  : step.id === 'model-service' ? onOpenModelSettings
                  : step.id === 'role-binding' ? (onboardingSnapshot?.hasRole ? onConfigureRoleModel : onCreateRole)
                  : onStartConversation;
                return <li key={step.id} className="home-onboarding-step" data-done={step.done ? 'true' : undefined} data-current={step.current ? 'true' : undefined}>
                  <span className="home-onboarding-badge" aria-hidden="true">{step.done ? '✓' : step.index}</span>
                  <div className="home-onboarding-copy">
                    <strong title={step.title}>{step.title}</strong>
                    <span className="home-onboarding-detail">{step.detail}</span>
                  </div>
                  <Button size="sm" variant={step.current ? 'primary' : 'default'} busy={step.recovery && onboardingResuming} disabled={locked || step.disabled} onClick={() => action?.()}>{step.actionLabel}</Button>
                </li>;
              })}
            </ol>
          </section> : null}
        </ReadingGroup>
      </div>
    </section>
  </div>;
}
