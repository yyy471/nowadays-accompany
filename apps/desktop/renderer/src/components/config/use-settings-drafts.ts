import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { useConfirm } from '../../ui';
import type { ConfigNavigationGuard, Draft, RoleDirty, RoleEditorState } from './settings-shared';
import type { MemoryEmbeddingDraft } from './memory-embedding';
import type { NetworkProxyDraft } from './network-proxy';
import type { SheetContextValue } from './sheet/sheet-context';
import type { useWrite } from './write-runner';

// 角色脏分区提示顺序与文案。
const ROLE_DIRTY_LABELS: Array<[keyof RoleDirty, string]> = [
  ['profile', '设定'],
  ['look', '外观'],
  ['models', '模型'],
  ['voice', '语音'],
  ['image', '生图'],
  ['worldbooks', '世界书'],
  ['presets', '预设'],
  ['ext', '工具与技能'],
  ['quota', '自主额度'],
];

// 两页常驻。导航、窗口关闭和切换角色共用当前编辑器登记，角色、代理与记忆检索草稿分别保留。
export function useSettingsDrafts(
  navigationGuard: MutableRefObject<ConfigNavigationGuard | null> | undefined,
  sheetController: MutableRefObject<SheetContextValue | null>,
  writeController: MutableRefObject<ReturnType<typeof useWrite> | null>,
  focusSectionHeadingSoon: () => void,
) {
  // 底栏角色下拉的目标：脏改动时先出 T37 确认，再把切换交给纸笺回调（规范 §7.9）。
  const [pendingSwitch, setPendingSwitch] = useState<{ roleId: string; to: string; count: number; sections: string[] } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [roleDirty, setRoleDirty] = useState<Record<string, RoleDirty>>({});
  const [profileCounts, setProfileCounts] = useState<Record<string, number>>({});
  const editorActions = useRef(new Map<string, RoleEditorState>());
  const [embeddingDraft, setEmbeddingDraft] = useState<MemoryEmbeddingDraft | null>(null);
  const [embeddingSaving, setEmbeddingSaving] = useState(false);
  const [proxyDraft, setProxyDraft] = useState<NetworkProxyDraft | null>(null);
  const [proxySaving, setProxySaving] = useState(false);
  const [localDiscardToken, setLocalDiscardToken] = useState(0);
  const updateEditorState = useCallback((roleId: string, value: RoleEditorState | null) => {
    if (!value) { editorActions.current.delete(roleId); return; }
    editorActions.current.set(roleId, value);
    setProfileCounts(previous => previous[roleId] === value.profileCount ? previous : { ...previous, [roleId]: value.profileCount });
    setRoleDirty(previous => {
      const current = previous[roleId];
      return current && current.look === value.dirty.look && current.profile === value.dirty.profile && current.models === value.dirty.models && current.voice === value.dirty.voice && current.image === value.dirty.image && current.worldbooks === value.dirty.worldbooks && current.presets === value.dirty.presets && current.ext === value.dirty.ext && current.quota === value.dirty.quota ? previous : { ...previous, [roleId]: value.dirty };
    });
  }, []);
  const confirm = useConfirm();
  const leaveConfirmingRef = useRef(false);
  const hasDrafts = () => !!proxyDraft || !!embeddingDraft || !!sheetController.current?.dirty || [...editorActions.current.values()].some(item => Object.values(item.dirty).some(Boolean));
  useLayoutEffect(() => {
    if (!navigationGuard) return;
    navigationGuard.current = (next, proceed) => {
      const controller = sheetController.current;
      if (proxySaving || embeddingSaving || controller?.busy || controller?.closing || writeController.current?.busy || [...editorActions.current.values()].some(item => item.busy)) return;
      if (next === 'role-config' || next === 'settings') {
        if (controller?.sheet) controller.requestClose(() => { proceed(); focusSectionHeadingSoon(); });
        else proceed();
        return;
      }
      if (hasDrafts()) {
        if (leaveConfirmingRef.current) return;
        leaveConfirmingRef.current = true;
        void confirm({
          title: '放弃未保存的改动？',
          description: '还有改动没保存，要放弃修改并离开配置页吗？',
          confirmLabel: '放弃修改',
          cancelLabel: '继续编辑',
          tone: 'danger',
        }).then(accepted => {
          leaveConfirmingRef.current = false;
          if (!accepted) return;
          const leave = () => {
            setProxyDraft(null);
            setEmbeddingDraft(null);
            setLocalDiscardToken(token => token + 1);
            editorActions.current.forEach(item => { if (Object.values(item.dirty).some(Boolean)) item.discard(); });
            proceed();
          };
          const currentController = sheetController.current;
          if (currentController?.sheet) currentController.discardNow(leave);
          else leave();
        });
        return;
      }
      const leave = () => { editorActions.current.forEach(item => { if (Object.values(item.dirty).some(Boolean)) item.discard(); }); proceed(); };
      if (controller?.sheet) controller.discardNow(leave);
      else leave();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasDrafts() && !writeController.current?.busy) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const checkDrafts = (event: Event) => {
      if (hasDrafts() || writeController.current?.busy) event.preventDefault();
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('nowadays:check-drafts', checkDrafts);
    return () => {
      navigationGuard.current = null;
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('nowadays:check-drafts', checkDrafts);
    };
  }, [navigationGuard, confirm, proxyDraft, proxySaving, embeddingDraft, embeddingSaving]);
  return {
    drafts, setDrafts, roleDirty, profileCounts, updateEditorState,
    embeddingDraft, setEmbeddingDraft, embeddingSaving, setEmbeddingSaving,
    proxyDraft, setProxyDraft, proxySaving, setProxySaving, localDiscardToken, pendingSwitch, setPendingSwitch,
    profileCount: (id: string) => editorActions.current.get(id)?.profileCount ?? 0,
    dirtySections: (id: string) => {
      const dirty = editorActions.current.get(id)?.dirty;
      return dirty ? ROLE_DIRTY_LABELS.filter(([key]) => Boolean(dirty[key])).map(([, label]) => label) : [];
    },
    busy: (id: string) => editorActions.current.get(id)?.busy ?? false,
    discardProfile: (id: string) => editorActions.current.get(id)?.discardProfile(),
    discardRole: (id: string) => editorActions.current.get(id)?.discard(),
  };
}
