import { wardrobeCover } from '../../outfit-display';
import { errorText } from '../../lib/error-text';
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, apiUpload, ApiError } from '../../api';
import type { Outfit, OutfitAsset, RoleStateResponse, SpritePerformance } from '../../types';
import { assetKey, OutfitEditor, type OutfitDraft, type OutfitSelection } from './OutfitEditor';
import { appearanceAssetUrl } from '../../types';
import { Button, Checkbox, ControlButton, createMotionScope, Disclosure, fileDropProps, Icon, Input, Modal, SearchInput, Select, useMotionPolicy } from '../../ui';
import { PhotoDevelopment } from '../../ui/photo-development';
import { WardrobeThumbnail } from './WardrobeThumbnail';
import { Sheet } from '../config/sheet/Sheet';
import { animateSheetExit } from '../config/sheet/sheet-motion';
import { useSheet } from '../config/sheet/sheet-context';
import { MediaStateRow, RoleSaveActions } from '../config/MediaSheet';
import { ConfigNotice } from '../config/ConfigNotice';
import { pickImport } from '../config/import-source';
import { ImportFeedback } from '../config/RoleImportSource';
import { ImportWorkspace } from '../config/ImportWorkspace';
import { MaterialPreview } from '../config/MaterialPreview';
import { useImportProgress } from '../config/use-import-progress';
import { restoreBatch, updateBatch } from './wardrobe-batch';
import { RoleModuleImportModal, type OutfitBatch } from '../config/RoleModuleImportModal';
import { useWrite } from '../config/write-runner';
import { T22, T27, T29, T31, T36 } from '../config/config-texts';
import { announceLive } from '../../ui/live-announcer';
import {
  type AppearanceFile,
  markImportedPlans,
  mergeOutfitEntries,
  planOutfitImport,
  summarizeOutfitPlan,
  type AppearanceImportPlan,
  type AppearanceScanResult,
} from '../../appearance-import';
import { outfitIssues } from './outfit-validation';

type Props = {
  roleId: string;
  /** 只有当前激活的编辑器才能认领纸笺；访问过的角色会保留组件以保住草稿（R11-1）。 */
  active?: boolean;
  canWrite?: boolean;
  onChanged?: () => void;
  onPreview?: (outfit: Outfit) => void;
  onPreviewAsset?: (assetId: string) => void;
  /** 兼容旧调用方：写入已统一走 WriteProvider 的暂停管线。 */
  guardWrite?: <T>(action: () => Promise<T>) => Promise<T>;
  pausedWrite?: boolean;
  /** 「去生图设置 →」跳转设置页的生图服务。 */
  imageMode?: 'text2img' | 'img2img';
  onOpenImageSettings?: (name: string) => void;
};

const OUTFITS_PER_PAGE = 24;
const SKIP_REASON_LABELS: Record<string, string> = {
  DOCUMENT: '说明文件',
  NOT_IMAGE: '非图片',
  HIDDEN: '隐藏文件',
  OUTFITS_SKIPPED: 'outfits 锚点目录',
  OUTSIDE_SOURCE: '素材目录外',
  UNRECOGNIZED: '无法归类',
  OUTFIT_IMPORT_DISABLED: '源配置排除的服饰',
};

/** 替换图片后，尚未保存的文字与演出跟随到新的素材编号。 */
function moveDraftAsset(draft: OutfitDraft, from: string, to?: string): OutfitDraft {
  if (from === to) return draft;
  const assetNames = { ...draft.assetNames };
  const performances = { ...draft.performances };
  if (to && assetNames[from] !== undefined) assetNames[to] = assetNames[from];
  if (to && performances[from]) performances[to] = performances[from];
  delete assetNames[from];
  delete performances[from];
  return { ...draft, assetNames, performances };
}

type OutfitUpload = { file: File; kind: 'home' | 'sprite'; replaceAssetId?: string | null };

function draftOf(outfit: Outfit): OutfitDraft {
  return { name: outfit.name, description: outfit.description ?? '', assetNames: {}, performances: {} };
}

function changedAssetNames(outfit: Outfit, draft: OutfitDraft): Record<string, string> {
  const changes: Record<string, string> = {};
  for (const asset of [outfit.home, ...outfit.sprites]) {
    if (!asset) continue;
    const name = draft.assetNames[asset.assetId]?.trim();
    if (name !== undefined && name !== asset.displayName) changes[asset.assetId] = name;
  }
  return changes;
}

function changedPerformances(outfit: Outfit, draft: OutfitDraft) {
  const changes: Record<string, SpritePerformance> = {};
  for (const sprite of outfit.sprites) {
    const value = draft.performances[sprite.assetId];
    if (!value) continue;
    const voice = value.voice?.trim() || undefined;
    if (voice === sprite.performance?.voice && value.motion === sprite.performance?.motion) continue;
    changes[sprite.assetId] = { ...(voice && { voice }), ...(value.motion && { motion: value.motion }) };
  }
  return changes;
}

export function AppearancePanel({
  roleId,
  active = true,
  canWrite = true,
  onChanged,
  onPreview,
  onPreviewAsset,
  pausedWrite = false,
  imageMode, onOpenImageSettings,
}: Props) {
  const { sheet, open, closeNow, setDirty, setBusy } = useSheet();
  const write = useWrite();
  const { reduced } = useMotionPolicy();
  const [items, setItems] = useState<Outfit[]>([]);
  const [wardrobeQuery, setWardrobeQuery] = useState('');
  const [currentOutfitId, setCurrentOutfitId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [readAttempt, setReadAttempt] = useState(0);
  const [error, setError] = useState('');
  const [deleteNotice, setDeleteNotice] = useState('');
  const [deleteNoticeKey, setDeleteNoticeKey] = useState(0);
  const [draft, setDraft] = useState<OutfitDraft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [assetDelete, setAssetDelete] = useState<OutfitAsset | null>(null);
  const [selection, setSelection] = useState<OutfitSelection>({ key: 'outfit' });
  // DL-205：显式提交后才在具体字段内标错；底栏只留通用汇总。
  const [showErrors, setShowErrors] = useState(false);
  const [assetUpload, setAssetUpload] = useState<{ input: OutfitUpload; pending: boolean; error: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const picking = useRef(false);
  const [moduleImport, setModuleImport] = useState<{ path: string; sequence: number } | null>(null);
  const replacingSprite = useRef<string | null>(null);
  const [confirmationMotion] = useState(createMotionScope);
  const closingConfirmation = useRef<Animation | null>(null);
  const deleteTrigger = useRef('');
  const cancelConfirmation = () => {
    if (write.busy || closingConfirmation.current) return;
    const restore = () => {
      flushSync(() => {
        setSelection(current => ({ ...current, reveal: true }));
        setConfirmDelete(false); setAssetDelete(null); setError(''); setBusy(false);
      });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.querySelector<HTMLElement>(`.config-sheet [data-delete-trigger="${CSS.escape(deleteTrigger.current)}"]`)?.focus();
      }));
    };
    const frame = document.querySelector<HTMLElement>('.config-sheet[data-shape="confirm"]');
    const animation = frame ? animateSheetExit(frame, confirmationMotion, reduced) : null;
    if (!animation) { restore(); return; }
    closingConfirmation.current = animation;
    setBusy(true);
    void animation.finished.then(() => {
      closingConfirmation.current = null;
      restore();
      confirmationMotion.cancel(animation);
    }, () => {});
  };
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) closingConfirmation.current?.finish(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      confirmationMotion.cancelAll();
    };
  }, [confirmationMotion]);
  useEffect(() => { if (reduced) closingConfirmation.current?.finish(); }, [reduced]);
  const [scan, setScan] = useState<(AppearanceScanResult & { path: string }) | null>(null);
  const [importPage, setImportPage] = useState(0);
  const [reading, setReading] = useState('');
  const [batchId, setBatchId] = useState<string>();
  const transfer = useImportProgress();
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [stopNotice, setStopNotice] = useState('');
  const [progress, setProgress] = useState('');
  const [merges, setMerges] = useState<Record<string, string>>({});
  const [renames, setRenames] = useState<Record<string, string>>({});
  const [homePicks, setHomePicks] = useState<Record<string, number>>({});
  const [promptReplacements, setPromptReplacements] = useState<Record<string, string>>({});
  const scanSequence = useRef(0);
  /** 按套保存上次导入失败原因；刷新列表后仍保留，重试成功才清除（283 §4 R09）。 */
  const [importFailures, setImportFailures] = useState<Record<string, string>>({});
  /** 本轮已确认上传成功的套；列表刷新失败时仍据此只重试未成功的套（283 §5 R09）。 */
  const [importedIds, setImportedIds] = useState<Record<string, true>>({});
  const spriteInput = useRef<HTMLInputElement>(null);
  const homeInput = useRef<HTMLInputElement>(null);

  // 角色切换令牌：导入或补图晚到的回调不能写进另一个角色的页面状态。
  const roleToken = useRef(0);
  const mounted = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, []);
  const lastRole = useRef(roleId);
  if (lastRole.current !== roleId) {
    lastRole.current = roleId;
    roleToken.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }
  const isStale = (token: number) => !mounted.current || roleToken.current !== token;

  const load = async (token: number = roleToken.current) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    try {
      const result = await api<{ items: Outfit[] }>(
        `/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits`,
        { signal: controller.signal },
      );
      if (isStale(token) || controller.signal.aborted) return;
      setItems(result.items);
      setError('');
      return result.items;
    } catch (e) {
      if (isStale(token) || controller.signal.aborted) return;
      if (e instanceof DOMException && e.name === 'AbortError') return;
      setError(errorMessage(e));
    } finally {
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
      if (!isStale(token) && !controller.signal.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    loadAbortRef.current?.abort();
    loadAbortRef.current = controller;
    setModuleImport(null);
    setItems([]); setWardrobeQuery(''); setError(''); setReadError(''); setLoading(true);
    setScan(null); setMerges({}); setRenames({}); setHomePicks({}); setImportFailures({}); setImportedIds({});
    setExcluded(new Set()); setPromptReplacements({});
    void api<{ items: Outfit[] }>(
      `/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits`,
      { signal: controller.signal },
    ).then(result => {
      if (controller.signal.aborted) return;
      setItems(result.items);
      setLoading(false);
    }).catch(e => {
      if (controller.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
      setReadError(errorMessage(e));
      setLoading(false);
    }).finally(() => {
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
    });
    return () => {
      controller.abort();
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
    };
  }, [roleId, readAttempt]);

  // 衣柜会留在后台，重新进入时角色可能已经自行换装。
  useEffect(() => {
    if (!active) return;
    let live = true;
    setCurrentOutfitId(null);
    void api<RoleStateResponse>(`/v1/roles/${encodeURIComponent(roleId)}/state`).then(result => {
      if (live) setCurrentOutfitId(typeof result.state.outfitId === 'string' ? result.state.outfitId : null);
    }).catch(() => { /* 读不到穿着时省略标记，不影响衣柜。 */ });
    return () => { live = false; };
  }, [active, roleId, readAttempt]);

  const plans = useMemo<AppearanceImportPlan[]>(() => {
    if (scan === null) return [];
    const merged = mergeOutfitEntries(scan.entries, merges);
    const renamed = merged.map(entry => renames[entry.id] === undefined ? entry : { ...entry, name: renames[entry.id]?.trim() || entry.name });
    const planned = planOutfitImport(renamed, { existingNames: items.map(item => item.name) });
    // 本轮已经上传成功的套不再进入可重试集合，即使列表刷新失败拿不到新名称。
    return markImportedPlans(planned, importedIds);
  }, [scan, merges, renames, items, importedIds]);

  const summary = useMemo(() => summarizeOutfitPlan(plans), [plans]);
  const duplicateCount = summary.duplicate - plans.filter(plan => importedIds[plan.id]).length;
  const pages = Math.ceil(plans.length / OUTFITS_PER_PAGE);
  const page = Math.max(0, Math.min(importPage, pages - 1));
  const promptPlans = plans.map(plan => {
    const files = plan.promptFiles ?? [];
    const texts = new Set(files.map(file => file.prompt ?? null));
    const text = texts.size === 1 ? [...texts][0] : null;
    const target = !importedIds[plan.id] && plan.status === 'duplicate' ? items.find(item => item.name === plan.name) : undefined;
    const current = target?.imagePrompt ?? null;
    const selection = target && current && text && current !== text
      ? JSON.stringify([target.outfitId, current, text]) : null;
    const replace = selection !== null && promptReplacements[plan.id] === selection;
    return { plan, target, text, current, selection, replace, invalid: files.length > 0 && !text };
  });
  const promptUpdates = promptPlans.filter(({ plan, target, text, current, replace }) =>
    !importedIds[plan.id] && target && text && (current === null || replace));

  const eligible = [...promptPlans.filter(({ plan }) => plan.status === 'ready'), ...promptUpdates];
  const ready = eligible.filter(({ plan }) => !excluded.has(plan.id));
  const selectable = new Set(eligible.map(({ plan }) => plan.id));
  const homeOwners = useMemo(() => new Map(scan?.entries.flatMap(entry =>
    entry.homeCandidates.map(file => [file.key, entry.id] as const))), [scan]);

  useEffect(() => () => { scanSequence.current++; }, [active]);
  const showWardrobe = (path: string, result: AppearanceScanResult, batch?: OutfitBatch) => {
    const presetNames = new Map(items.flatMap(item =>
      item.isPreset && item.presetKey ? [[item.presetKey, item.name] as const] : []));
    const entries = result.entries.map(entry => entry.presetKey
      ? { ...entry, name: presetNames.get(entry.presetKey) ?? entry.name } : entry);
    setModuleImport(null);
    setScan({ ...result, entries, path }); setMerges(result.suggestedMerges); setRenames({}); setHomePicks({});
    setImportPage(0); setReading(''); setBatchId(batch?.id); setStopNotice('');
    setExcluded(new Set()); setPromptReplacements({}); setImportFailures({}); setImportedIds({});
    setError('');
    if (batch) {
      const restored = restoreBatch(entries, batch);
      setMerges(restored.merges); setRenames(restored.renames); setHomePicks(restored.homePicks);
      setImportedIds(restored.imported); setExcluded(restored.excluded);
      if (restored.missing) setError('上次选中的部分素材已找不到。已取消这些项目，请检查来源。');
    }
  };

  async function chooseOutfitSource(dropped?: File[], report?: (message: string) => void) {
    if (!active || picking.current || importing || write.busy || !canWrite) return;
    const sequence = ++scanSequence.current;
    const token = roleToken.current;
    picking.current = true;
    try {
      const picked = await pickImport('outfits', dropped);
      if (isStale(token) || sequence !== scanSequence.current || !picked) return;
      if (picked.directory) {
        if (scan) cancelScan();
        setModuleImport({ path: picked.directory, sequence });
      }
      else throw new Error('请选择服饰目录或清单。');
    } catch (reason) {
      if (sequence === scanSequence.current && !isStale(token)) {
        if (report) report(errorText(reason));
        else if (scan) setError(errorText(reason));
        else write.reportResult(errorText(reason), 'warning');
      }
    } finally { picking.current = false; }
  }

  const cancelScan = () => {
    scanSequence.current += 1;
    setError('');
    setExcluded(new Set()); setPromptReplacements({});
    setScan(null); setMerges({}); setRenames({}); setHomePicks({});
    setImportFailures({}); setImportedIds({});
  };

  const homeFor = (plan: AppearanceImportPlan): AppearanceFile | null => {
    const picked = homePicks[plan.id];
    if (picked !== undefined) return plan.homeCandidates[picked] ?? plan.home;
    return plan.home;
  };

  const visiblePlans = promptPlans.slice(page * OUTFITS_PER_PAGE, (page + 1) * OUTFITS_PER_PAGE);
  const activePlan = visiblePlans.find(row => row.plan.id === reading)?.plan
    ?? visiblePlans.find(row => !importedIds[row.plan.id])?.plan ?? visiblePlans[0]?.plan;
  const selectedBytes = ready.reduce((sum, { plan, target }) => target ? sum :
    sum + (homeFor(plan)?.size ?? 0) + plan.sprites.reduce((bytes, image) => bytes + image.size, 0), 0);
  const activeHome = activePlan && homeFor(activePlan);
  const choiceFor = (plan: AppearanceImportPlan) => ({
    name: plan.name, mergeIds: plan.mergedFrom ?? [], homeKey: homeFor(plan)?.key,
  });
  const forgetBatch = async () => {
    if (!scan || !batchId || importing) return;
    setImporting(true);
    try {
      await updateBatch(roleId, scan.path, batchId);
      showWardrobe(scan.path, scan);
    } catch (reason) { setError(errorText(reason)); }
    finally { setImporting(false); }
  };

  const mergeInto = (fromId: string, toId: string) => {
    if (toId.length === 0) return;
    setMerges(previous => ({ ...previous, [fromId]: toId }));
  };

  const undoMerge = (toId: string) => {
    setMerges(previous => {
      const next = { ...previous };
      for (const [fromId, target] of Object.entries(next)) {
        if (target === toId) delete next[fromId];
      }
      return next;
    });
  };

  const confirmImport = async () => {
    if (!scan || ready.length === 0 || write.busy || importing || !canWrite) return;
    const token = roleToken.current;
    setError('');
    const imported: string[] = [];
    const updatedPrompts: string[] = [];
    const failed: string[] = [];
    const finishedIds: string[] = [];
    const failureDetails: Record<string, string> = {};
    setBusy(true);
    setImporting(true);
    setStopNotice('');
    transfer.begin();
    try {
      const pending = ready.filter(row => !row.target).map(({ plan }) => ({ id: plan.id, choice: choiceFor(plan) }));
      const batch = pending.length ? await updateBatch(roleId, scan.path, batchId, pending) : batchId;
      if (isStale(token)) return;
      setBatchId(batch);
      for (const [index, { plan, target, text, current }] of ready.entries()) {
        if (isStale(token) || transfer.stopping.current) break;
        setProgress(`正在导入 ${index + 1} / ${ready.length} · ${plan.name}`);
        const result = await write.runWrite({
          errorMessage,
          verb: target ? '导入服饰提示词' : '导入服饰',
          announceSuccess: false,
          commit: async () => {
            const base = `/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits`;
            if (target) {
              await api<Outfit>(`${base}/${encodeURIComponent(target.outfitId)}/image-prompt`, {
                method: 'PUT', body: { prompt: text, expectedPrompt: current },
              });
              return;
            }
            const request = await transfer.request<{ preview: { previewId: string | null } }>('preflight', {
              source: scan.path, roleId, entry: 'outfits', target: { kind: 'existing', roleId },
              selection: [{ module: 'outfits', id: plan.id }],
              options: { wardrobe: choiceFor(plan), batchId: batch },
            });
            if (!request.preview.previewId || isStale(token)) throw new Error('服饰预检已失效，请重新选择。');
            await transfer.request('confirm', { previewId: request.preview.previewId });
          },
        });
        if (result.ok) {
          (target ? updatedPrompts : imported).push(plan.name);
          finishedIds.push(plan.id);
        } else {
          if (transfer.stopping.current) break;
          const reason = result.failure.message;
          failed.push(`「${plan.name}」${reason}`);
          failureDetails[plan.id] = reason;
        }
      }
      // 已经切到别的角色：上传仍归属原角色，但不再改动当前页面。
      if (isStale(token)) return;
      setImportedIds(previous => {
        const next = { ...previous };
        for (const id of finishedIds) next[id] = true;
        return next;
      });
      setImportFailures(previous => {
        const next = { ...previous };
        for (const id of finishedIds) delete next[id];
        for (const [id, reason] of Object.entries(failureDetails)) next[id] = reason;
        return next;
      });
      const duplicates = plans.filter(plan => plan.status === 'duplicate' && !importedIds[plan.id] && !promptUpdates.some(update => update.plan === plan)).map(plan => plan.name);
      const missing = ready.filter(({ plan }) => finishedIds.includes(plan.id) && (plan.missingHome || plan.missingSprites)).map(({ plan }) => plan.name);
      const parts: string[] = [];
      if (imported.length > 0) parts.push(`已导入 ${imported.length} 套：${imported.join('、')}`);
      if (updatedPrompts.length > 0) parts.push(`已补充或更新 ${updatedPrompts.length} 套服饰提示词`);
      if (duplicates.length > 0) parts.push(`跳过重名 ${duplicates.length} 套：${duplicates.join('、')}`);
      if (missing.length > 0) parts.push(`缺项待补：${missing.join('、')}`);
      if (failed.length > 0) parts.push(`失败 ${failed.length} 套`);
      const stopped = transfer.stopping.current && finishedIds.length + failed.length < ready.length;
      if (!stopped && !failed.length) write.reportResult(parts.join('。'), 'success');
      // 部分失败时保留预览：已成功的服饰重读后会显示为重名，
      // 原处再次导入只提交仍未成功的套（283 R09）。
      if (!failed.length && !stopped) {
        if (batch) await updateBatch(roleId, scan.path, batch);
        if (isStale(token)) return;
        cancelScan();
      }
      await load(token);
      if (isStale(token)) return;
      if (stopped) setStopNotice(`已停止，本轮完成 ${finishedIds.length} 套。可在 7 天内重新打开同一目录继续。`);
      else if (failed.length > 0) {
        // load 会清掉通用错误；逐套原因保存在 importFailures 里，这里再给摘要。
        setError(`列表中可查看 ${failed.length} 套服饰的失败原因，再次导入时会重试这些服饰。`);
      }
      onChanged?.();
    } catch (reason) {
      if (!isStale(token)) setError(errorText(reason));
    } finally {
      if (!isStale(token)) { setBusy(false); setImporting(false); setProgress(''); }
    }
  };

  const ownsSheet = active && Boolean(sheet?.id.startsWith('outfit:'));
  const activeOutfit = ownsSheet && sheet
    ? items.find(item => item.outfitId === sheet.id.slice('outfit:'.length)) ?? null
    : null;
  const assets = activeOutfit ? [activeOutfit.home, ...activeOutfit.sprites].filter((asset): asset is OutfitAsset => asset !== null) : [];
  const selectedAsset = assets.find(asset => assetKey(asset) === selection.key);
  const assetNames = activeOutfit && draft ? changedAssetNames(activeOutfit, draft) : {};
  const spritePerformances = activeOutfit && draft ? changedPerformances(activeOutfit, draft) : {};
  const dirtyCount = activeOutfit && draft
    ? Number(draft.name.trim() !== activeOutfit.name) + Number(draft.description.trim() !== (activeOutfit.description ?? '')) + Object.keys(assetNames).length
      + Object.keys(spritePerformances).length
    : 0;
  const issues = activeOutfit && draft ? outfitIssues(draft.name, assetNames) : [];
  const nameError = showErrors ? issues.find(issue => issue.field === 'name')?.message : undefined;
  const assetNameError = showErrors
    ? issues.find(issue => issue.field === 'assetName' && issue.assetId === selectedAsset?.assetId)?.message
    : undefined;
  const revealFirstIssue = () => {
    setShowErrors(true);
    const first = issues[0];
    if (!first) return;
    // 素材显示名的错误可能不在当前选中的素材上：先切到对应素材再聚焦。
    const issueAsset = first.field === 'assetName' && assets.find(asset => asset.assetId === first.assetId);
    selectTarget(issueAsset ? assetKey(issueAsset) : 'outfit', true);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>('.config-sheet [aria-invalid="true"]');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'nearest' });
    }));
  };
  // 修正后即时解除已修正字段；重新变为无效时等下一次提交再显示。
  useEffect(() => { if (issues.length === 0) setShowErrors(false); }, [issues.length]);

  // 草稿改动同步到纸笺状态：关闭时才会出 T9 确认，页脚才会出 T8。
  useEffect(() => {
    if (ownsSheet) { setDirty(dirtyCount > 0, dirtyCount); setBusy(write.busy); }
  }, [ownsSheet, dirtyCount, write.busy, setBusy, setDirty]);

  const openOutfit = (outfit: Outfit, trigger: HTMLElement) => {
    setDraft(draftOf(outfit));
    setSelection({ key: 'outfit' }); setAssetUpload(null);
    setConfirmDelete(false); setAssetDelete(null);
    setShowErrors(false);
    setError('');
    open({ id: `outfit:${outfit.outfitId}`, title: '编辑服饰', shape: 'full', anchor: trigger, focusReturn: trigger });
    onPreview?.(outfit);
  };

  const selectTarget = (key: OutfitSelection['key'], reveal = false) => {
    if (!activeOutfit) return;
    const asset = assets.find(item => assetKey(item) === key);
    setSelection({ key, reveal });
    setAssetUpload(null);
    if (asset) onPreviewAsset?.(asset.assetId);
    else onPreview?.(activeOutfit);
  };

  const errorMessage = (reason: unknown) => reason instanceof ApiError && reason.code === 'LAST_OUTFIT_REQUIRED'
    ? T27
    : reason instanceof ApiError && reason.code === 'ROLE_NOT_STOPPED'
      ? '请先在「角色管理」中停止活动，再试一次。'
      : errorText(reason);

  const saveOutfit = async () => {
    if (!activeOutfit || !draft || write.busy || !canWrite) return;
    if (issues.length > 0) { revealFirstIssue(); return; }
    const name = draft.name.trim();
    const description = draft.description.trim();
    if (dirtyCount === 0) return;
    const token = roleToken.current;
    setBusy(true);
    const result = await write.runWrite({
      errorMessage,
      verb: '保存服饰',
      announceSuccess: false,
      commit: async () => {
        const saved = await api<Outfit>(`/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits/${encodeURIComponent(activeOutfit.outfitId)}`, {
          method: 'PATCH',
          body: {
            name, description: description.length === 0 ? null : description,
            ...(Object.keys(assetNames).length ? { assetNames } : {}),
            ...(Object.keys(spritePerformances).length ? { spritePerformances } : {}),
          },
        });
        if (isStale(token)) return;
        setItems(previous => previous.map(outfit => outfit.outfitId === saved.outfitId
          ? { ...outfit, ...saved }
          : outfit));
        setDraft(draftOf(saved));
      },
    });
    if (!result.ok) { setBusy(false); setError(result.failure.message); return; }
    if (isStale(token)) return;
    // 保存关闭后回到衣柜，左页恢复当前穿着。
    onChanged?.();
    closeNow(undefined, '已保存服饰');
  };

  const deleteOutfit = async () => {
    if (!activeOutfit || write.busy || closingConfirmation.current || !canWrite || items.length <= 1) return;
    setBusy(true);
    const removedName = activeOutfit.name;
    const currentRemoved = activeOutfit.outfitId === currentOutfitId;
    const result = await write.runWrite({
      roleIds: [roleId],
      errorMessage,
      verb: '删除服饰',
      announceSuccess: false,
      commit: async () => {
        await api(`/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits/${encodeURIComponent(activeOutfit.outfitId)}`, { method: 'DELETE' });
      },
    });
    setBusy(false);
    if (!result.ok) { setError(result.failure.message); return; }
    setConfirmDelete(false);
    closeNow(() => {
      const token = roleToken.current;
      const current = currentRemoved ? api<RoleStateResponse>(`/v1/roles/${encodeURIComponent(roleId)}/state`).catch(() => null) : Promise.resolve(null);
      void Promise.all([load(token), current]).then(([wardrobe, state]) => {
        if (isStale(token)) return;
        const next = wardrobe?.find(item => item.outfitId === state?.state.outfitId);
        if (next) setCurrentOutfitId(next.outfitId);
        const text = next ? `已删除「${removedName}」，现在穿着「${next.name}」` : `已删除服饰「${removedName}」`;
        setDeleteNoticeKey(v => v + 1); setDeleteNotice(text); announceLive(text); onChanged?.();
      });
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.config-leaf-body .config-prose:not([hidden]) h2')?.focus({ preventScroll: true }));
    });
  };

  const uploadAsset = async (input: OutfitUpload) => {
    if (!activeOutfit || write.busy || !canWrite || assetUpload?.pending) return;
    const { file, kind, replaceAssetId } = input;
    const outfitId = activeOutfit.outfitId;
    const token = roleToken.current;
    const home = kind === 'home';
    setAssetUpload({ input, pending: true, error: '' });
    setBusy(true); setError('');
    const uploadResult: { asset?: OutfitAsset } = {};
    const result = await write.runWrite({
      errorMessage,
      verb: home ? '更新主页立绘' : replaceAssetId ? '替换表情图' : '上传表情图',
      announceSuccess: false,
      commit: async () => {
        const body = new FormData();
        body.append(kind, file, file.name);
        if (replaceAssetId) body.append('replaceAssetId', replaceAssetId);
        uploadResult.asset = await apiUpload<OutfitAsset>(`/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits/${encodeURIComponent(outfitId)}/${home ? 'home' : 'sprites'}`, body);
      },
    });
    if (isStale(token)) return;
    setBusy(false);
    if (!result.ok) {
      setAssetUpload({ input, pending: false, error: result.failure.message || '上传暂未完成，请再试一次。' });
      return;
    }
    const asset = uploadResult.asset;
    if (asset?.assetId) {
      setItems(previous => previous.map(outfit => outfit.outfitId !== outfitId ? outfit : home
        ? { ...outfit, home: asset }
        : { ...outfit, sprites: replaceAssetId
          ? outfit.sprites.map(sprite => sprite.assetId === replaceAssetId ? asset : sprite)
          : [...outfit.sprites, asset] }));
      const oldId = home ? activeOutfit.home?.assetId : replaceAssetId;
      if (oldId) setDraft(current => current && moveDraftAsset(current, oldId, asset.assetId));
      setSelection({ key: assetKey(asset), reveal: true });
    }
    setAssetUpload(null);
    write.reportResult(home ? '主页立绘已更新，历史句段保留原图。' : `已${replaceAssetId ? '替换' : '添加'}表情图「${file.name.replace(/\.[^.]+$/, '')}」`);
    onChanged?.();
    if (asset) onPreviewAsset?.(asset.assetId);
    await load(token);
  };

  const confirmModuleImport = async <T,>(commit: () => Promise<T>): Promise<T> => {
    if (!canWrite) throw new Error('当前角色暂不可写入。');
    const finish = write.beginWrite();
    if (!finish) throw new Error('有操作正在写入，请稍后再试。');
    try {
      return await commit();
    } finally {
      finish();
    }
  };

  const refreshImportedOutfits = async () => {
    const token = roleToken.current;
    const [, state] = await Promise.all([
      load(token),
      api<{ state: Record<string, unknown> }>(`/v1/roles/${encodeURIComponent(roleId)}/state`).catch(() => null),
    ]);
    if (isStale(token)) return;
    if (state) setCurrentOutfitId(typeof state.state.outfitId === 'string' ? state.state.outfitId : null);
    write.reportResult('已导入服饰');
    onChanged?.();
  };

  const removeAsset = async ({ assetId, displayName, usage }: OutfitAsset) => {
    const label = usage === 'home' ? '主页立绘' : '表情图';
    if (!activeOutfit || write.busy || closingConfirmation.current || !canWrite) return;
    const token = roleToken.current;
    setBusy(true); setError('');
    const result = await write.runWrite({
      roleIds: [roleId],
      errorMessage,
      verb: `删除${label}`,
      announceSuccess: false,
      commit: async () => {
        await api(`/v1/roles/${encodeURIComponent(roleId)}/appearance/outfits/${encodeURIComponent(activeOutfit.outfitId)}/${usage === 'home' ? 'home' : 'sprites'}/${encodeURIComponent(assetId)}`, { method: 'DELETE' });
      },
    });
    if (isStale(token)) return;
    setBusy(false);
    if (!result.ok) { setError(result.failure.message); return; }
    const index = activeOutfit.sprites.findIndex(item => item.assetId === assetId);
    const remaining = activeOutfit.sprites.filter(item => item.assetId !== assetId);
    const updated = { ...activeOutfit, sprites: remaining, home: usage === 'home' ? null : activeOutfit.home };
    const next = usage === 'home' ? remaining[0] : remaining[index] ?? remaining[index - 1];
    setItems(current => current.map(outfit => outfit.outfitId === updated.outfitId ? updated : outfit));
    setDraft(current => current && moveDraftAsset(current, assetId));
    setSelection({ key: next ? assetKey(next) : 'outfit', reveal: true });
    setAssetDelete(null);
    setAssetUpload(null);
    onChanged?.();
    if (next) onPreviewAsset?.(next.assetId);
    else onPreview?.(updated);
    const text = `已删除${label}「${displayName}」，历史引用的素材已保留。`;
    setDeleteNoticeKey(v => v + 1); setDeleteNotice(text); announceLive(text);
    await load(token);
  };

  const filteredOutfits = useMemo(() => {
    const q = wardrobeQuery.trim().toLocaleLowerCase();
    if (!q) return items;
    return items.filter(item =>
      item.name.toLocaleLowerCase().includes(q)
      || (item.description ?? '').toLocaleLowerCase().includes(q),
    );
  }, [items, wardrobeQuery]);

  const skippedSummary = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of scan?.skipped ?? []) {
      counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    }
    return [...counts.entries()].map(([reason, count]) => `${SKIP_REASON_LABELS[reason] ?? reason} ${count}`);
  }, [scan]);

  const confirmationTitle = confirmDelete ? '删除服饰' : assetDelete ? (assetDelete.usage === 'home' ? '删除主页立绘' : '删除表情图') : undefined;
  const sheetFooter = activeOutfit ? (confirmationTitle
    ? <div className="config-sheet-actions">
      {error && <p className="config-sheet-error" role="alert">{error}</p>}
      <span className="config-sheet-spacer" />
      <Button size="sm" variant="ghost" data-sheet-focus disabled={write.busy} onClick={cancelConfirmation}>{T31.cancel}</Button>
      <Button variant="danger" busy={write.busy} disabled={write.busy || (confirmDelete && items.length <= 1)}
        onClick={() => assetDelete ? void removeAsset(assetDelete) : void deleteOutfit()}>
        {write.busy ? write.phase === 'pause' ? T29.pausing : T29.deleting : error ? T29.retry('删除') : pausedWrite ? T31.pauseAndDelete : T31.delete}
      </Button>
    </div>
    : <RoleSaveActions saveLabel="保存资料" count={dirtyCount} pause={false} busy={write.busy} invalid={!canWrite || issues.length > 0} error={error}
        onInvalidSubmit={canWrite ? revealFirstIssue : undefined} onSave={() => void saveOutfit()}/>) : null;

  return <div className="nd-appearance" {...fileDropProps(files => void chooseOutfitSource(files), !active || !canWrite || write.busy || importing)}>
    <ConfigNotice message={deleteNotice} noticeKey={deleteNoticeKey} tone="success" onDismiss={() => setDeleteNotice('')}/>

    <header className="config-sec-head config-wardrobe-head">
      <h2 tabIndex={-1}>衣柜</h2>
      {!loading && !readError && <span>{items.length} 套服饰</span>}
      <Button className="config-outfit-new" icon="upload" size="sm"
        disabled={!canWrite || write.busy || importing || loading || !!readError}
        title="选择或拖入服饰清单、素材文件夹" onClick={() => void chooseOutfitSource()}>导入服饰</Button>
    </header>
    {loading ? <div className="config-outfit-grid" aria-busy="true" aria-label="正在读取衣柜">
      <div className="config-outfit-card config-skel" aria-hidden="true"><div className="config-outfit-thumb"/><div><i/><i className="short"/></div></div>
    </div> : readError ? <MediaStateRow label="衣柜" loading={false} error={readError} onRetry={() => setReadAttempt(value => value + 1)}/> : <>
      {items.length === 0 && scan === null && <p className="config-sheet-note config-wardrobe-empty">{T36.kind('服饰')}</p>}
      {items.length >= 4 && (
        <div className="config-wardrobe-search">
          <SearchInput
            label="筛选服饰"
            placeholder="搜索服饰名称或说明…"
            value={wardrobeQuery}
            onChange={event => setWardrobeQuery(event.target.value)}
            clear={{ label: '清空搜索', onClear: () => setWardrobeQuery('') }}
          />
        </div>
      )}
      {items.length >= 4 && filteredOutfits.length === 0 && (
        <p className="config-sheet-note" role="status">没有匹配「{wardrobeQuery.trim()}」的服饰。</p>
      )}
      <div className="config-outfit-grid">
        {filteredOutfits.map(outfit => {
          const wearing = outfit.outfitId === currentOutfitId;
          const cover = wardrobeCover(outfit);
          return <ControlButton key={outfit.outfitId} className="config-outfit-card"
            data-edit={outfit.outfitId} data-wearing={wearing || undefined}
            title={outfit.name} aria-label={`编辑服饰：${outfit.name}`}
            aria-describedby={`outfit-state-${roleId}-${outfit.outfitId}`}
            onClick={event => openOutfit(outfit, event.currentTarget)}>
            <span className="config-outfit-thumb">
              {cover ? <img src={appearanceAssetUrl(roleId, cover.assetId)} loading="lazy" alt=""/> : T22}
            </span>
            <span className="config-outfit-meta">
              <strong>{outfit.name}</strong>
              <span className="config-outfit-state" id={`outfit-state-${roleId}-${outfit.outfitId}`}>
                {wearing && <b>当前穿着</b>}
                <span>{outfit.sprites.length} 张表情图{outfit.isPreset ? ' · 预置' : ''}</span>
                {!outfit.home && <span>缺少主页立绘</span>}
              </span>
              {outfit.description && <span className="config-outfit-description">{outfit.description}</span>}
              <span className="config-outfit-edit" aria-hidden="true"><Icon name="edit" size={15}/>编辑服饰</span>
            </span>
          </ControlButton>;
        })}
      </div>
    </>}

    {scan !== null && active ? <Modal open title="导入服饰" headerExtra={<strong title={scan.path} className="role-import-source">{scan.root}</strong>}
      className="role-transfer-modal role-transfer-import role-module-import role-import-with-reader nd-import" onClose={cancelScan} closeDisabled={write.busy || importing}>
      <section className="role-transfer-body" aria-label="导入预览" {...fileDropProps(files => void chooseOutfitSource(files), write.busy || importing)}>
      <ImportWorkspace key={page} listTitle="选择服饰" detailKey={activePlan?.id ?? ''} title="服饰详情" list={open => <>
      <div className="nd-import-summary">
        {batchId && !importing && <div>
          <small>已恢复导入记录 · 已完成 {Object.keys(importedIds).length} 套</small>
          <Button size="sm" variant="ghost" onClick={() => void forgetBatch()}>清除进度并重新选择</Button>
        </div>}
        <b>识别到 {summary.total} 套服饰</b>
        <small>可导入 {summary.ready} 套新服饰{promptUpdates.length > 0 ? ` · 更新 ${promptUpdates.length} 套提示词` : ''}
          {duplicateCount > 0 && ` · 重名 ${duplicateCount}`}{summary.missingHome > 0 && ` · 缺主页图 ${summary.missingHome}`}
          {summary.missingSprites > 0 && ` · 缺差分 ${summary.missingSprites}`} · 差分共 {summary.spriteCount} 张</small>
        {skippedSummary.length > 0 ? <small>已跳过：{skippedSummary.join('、')}</small> : null}
        {eligible.length > 1 && <label><Checkbox checked={ready.length === eligible.length}
          ref={node => { if (node) node.indeterminate = ready.length > 0 && ready.length < eligible.length; }}
          disabled={importing || write.busy} onChange={event => setExcluded(event.target.checked ? new Set() : new Set(selectable))} />
          全选{pages > 1 ? '所有页的' : ''}可导入项（已选 {ready.length} / {eligible.length}）</label>}
        {scan.issues.some(issue => issue.code === 'MULTIPLE_ROOTS') ? <small className="nd-import-warn">文件夹中有多个角色，本次只预览第一个角色的服饰。</small> : null}
        {scan.issues.filter(issue => issue.code === 'UNMATCHED_OUTFIT_PROMPT').map(issue =>
          <small key={issue.id} className="nd-import-warn">提示词未找到对应服饰：{issue.id}</small>
        )}
        {scan.issues.filter(issue => issue.code === 'INVALID_OUTFIT_IMPORT_METADATA').map(issue =>
          <small key={issue.id} className="nd-import-warn">服饰导入配置格式错误，已跳过：{issue.id}</small>
        )}
      </div>
      <ul className="nd-import-list">
        {visiblePlans.map(({ plan, target, text, current, invalid, selection, replace }) => {
          const home = homeFor(plan);
          const owner = homeOwners.get(home?.key);
          const bytes = (home?.size ?? 0) + plan.sprites.reduce((total, file) => total + file.size, 0);
          const mergeTargets = plan.home && plan.sprites.length ? [] : plans.filter(other => other.id !== plan.id && !importedIds[other.id] && (
            (plan.home === null && other.home !== null) || (plan.sprites.length === 0 && other.sprites.length > 0)
          ));
          return <li key={plan.id} className={'nd-import-item' + (plan.status === 'duplicate' ? ' duplicate' : '') + (plan.status === 'ready' ? '' : ' blocked')}>
            {home?.key && owner ? <WardrobeThumbnail key={home.key} roleId={roleId} source={scan.path} id={owner}
              name={plan.name} homeKey={home.key} /> : <span className="nd-import-thumb">无主页图</span>}
            <div className="nd-import-meta">
              <div className="role-import-item">
                <Checkbox checked={selectable.has(plan.id) && !excluded.has(plan.id)} aria-label={`导入${plan.name}`}
                  disabled={!selectable.has(plan.id) || importing || write.busy}
                  onChange={event => {
                    const next = new Set(excluded);
                    if (event.target.checked) next.delete(plan.id); else next.add(plan.id);
                    setExcluded(next);
                  }}/>
                <Button size="sm" variant={activePlan === plan ? 'primary' : 'ghost'} disabled={importing}
                  title={`查看立绘与差分 · ${plan.name}`} aria-pressed={activePlan === plan}
                  onClick={event => { setReading(plan.id); open(event.currentTarget); }}>
                  <span className="role-import-item-title">{plan.name}</span>
                </Button>
              </div>
              <small>{importedIds[plan.id] ? '已导入 · ' : target && text && (replace || !current) ? '更新提示词 · ' : ''}{plan.sprites.length} 张差分 · {(bytes / 1048576).toFixed(1)} MiB</small>
              {!importedIds[plan.id] && <Disclosure title="改名与来源">
                <Input maxLength={100} disabled={importing || write.busy}
                  aria-label="服饰名称" value={renames[plan.id] ?? plan.name}
                  onChange={event => setRenames(previous => ({ ...previous, [plan.id]: event.target.value }))}
                />
                {plan.standeeDir && <small>立绘目录 · {plan.standeeDir}</small>}
                {plan.expressionDir && <small>差分目录 · {plan.expressionDir}</small>}
              </Disclosure>}
              {plan.homeCandidates.length > 1 ? <Select aria-label={`选择${plan.name}的主页图`} disabled={importing || write.busy || importedIds[plan.id]}
                value={String(homePicks[plan.id] ?? 0)}
                onChange={event => setHomePicks(previous => ({ ...previous, [plan.id]: Number(event.target.value) }))}
              >
                {plan.homeCandidates.map((file, index) => <option key={file.name + String(index)} value={String(index)}>主页图：{file.name}</option>)}
              </Select> : null}
              {mergeTargets.length > 0 ? <Select aria-label={`将${plan.name}归并到其他服饰`} disabled={importing || write.busy || importedIds[plan.id]} value="" onChange={event => mergeInto(plan.id, event.target.value)}>
                <option value="">归并到…</option>
                {mergeTargets.map(other => <option key={other.id} value={other.id}>{other.name}</option>)}
              </Select> : null}
              {!importedIds[plan.id] && plan.notes.length > 0 ? <small className="nd-import-notes">{plan.notes.join('；')}</small> : null}
              {invalid ? <small className="nd-import-warn">提示词不符合 UTF-8 文本要求、超过 1000 字，或归并的服饰含不同提示词。本次跳过这套提示词。</small> : null}
              {target && text && current !== text ? <Disclosure title="预览服饰提示词">
                <div className="nd-import-prompt">
                  <small>{text}</small>
                  {current ? <div><small>现有提示词：{current}</small></div> : null}
                </div>
              </Disclosure> : null}
              {selection && !importedIds[plan.id] ? <label className="nd-import-prompt-replace">
                <Checkbox checked={replace} disabled={write.busy || importing} onChange={event =>
                  setPromptReplacements(previous => ({ ...previous, [plan.id]: event.target.checked ? selection : '' }))
                } />
                <span>替换这套服饰已有的提示词</span>
              </label> : null}
              {target && text && current === null && !importedIds[plan.id] ? <small>确认后补填提示词</small> : null}
              {importFailures[plan.id] ? <small className="nd-import-error" role="alert">上次导入失败：{importFailures[plan.id]}</small> : null}
              {plan.mergedFrom !== undefined && plan.mergedFrom.length > 0
                ? <Button size="sm" variant="ghost" disabled={importing || write.busy || importedIds[plan.id]} onClick={() => undoMerge(plan.id)}>撤销归并</Button>
                : null}
            </div>
          </li>;
        })}
      </ul>
      </>}>
        {activePlan && <MaterialPreview key={JSON.stringify([activePlan.id, activeHome?.key, activePlan.mergedFrom])}
          source={scan.path} entry="outfits" roleId={roleId} module="outfits" id={activePlan.id}
          homeKey={activeHome?.key} mergeIds={activePlan.mergedFrom ?? []}/>}
      </ImportWorkspace>
      </section>
      {pages > 1 && <nav className="nd-import-pages" aria-label="服饰预览分页">
        <Button size="sm" variant="ghost" disabled={!page} onClick={() => setImportPage(page - 1)}>上一页</Button>
        <small aria-live="polite">第 {page + 1} / {pages} 页 · 已选 {ready.length} 套</small>
        <Button size="sm" variant="ghost" disabled={page + 1 >= pages} onClick={() => setImportPage(page + 1)}>下一页</Button>
      </nav>}
      <footer className="ui-dialog-actions nd-appearance-actions">
        <ImportFeedback error={error} hint={importing ? [progress, transfer.message].filter(Boolean).join(' · ') || '正在准备导入…'
          : stopNotice || `已选 ${ready.length} 套 · 约 ${(selectedBytes / 1048576).toFixed(1)} MiB。点击名称查看差分。`}/>
        <Button variant="ghost" icon="folder" disabled={write.busy || importing} onClick={() => void chooseOutfitSource()}>更换来源</Button>
        {importing ? <Button variant="ghost" disabled={transfer.stopped} onClick={transfer.stop}>停止导入</Button>
          : <Button variant="ghost" disabled={write.busy} onClick={cancelScan}>取消</Button>}
        <Button variant="primary" disabled={write.busy || importing || !canWrite || ready.length === 0} onClick={() => void confirmImport()}>
          {write.busy || importing ? '正在导入…' : `确认导入 ${ready.length} 套`}
        </Button>
      </footer>
    </Modal> : null}

    {error && scan === null && !ownsSheet ? <p className="config-sheet-error" role="alert">{error}</p> : null}

    {moduleImport && active && <RoleModuleImportModal key={moduleImport.sequence} entry="outfits" role={{ roleId, displayName: '' }}
      initialSource={moduleImport.path} onWardrobe={showWardrobe} onClose={() => setModuleImport(null)}
      onChooseSource={chooseOutfitSource}
      confirmWrite={confirmModuleImport} onImported={refreshImportedOutfits}/>}

    <Sheet idPrefix="outfit:" enabled={active} footer={sheetFooter} confirmationTitle={confirmationTitle} onCancelConfirmation={confirmationTitle ? cancelConfirmation : undefined}>
      {activeOutfit && draft ? (confirmationTitle
        ? <div className="config-sheet-groups">
          <div className="config-grp" data-sheet-group>
            <div className="config-grp-label"><b>删除</b></div>
            <div>
              <p className="config-sheet-ask">{assetDelete ? `删除「${assetDelete.displayName}」？历史消息里引用的图仍保留。` : T31.outfit.ask(activeOutfit.name)}</p>
              {confirmDelete && activeOutfit.outfitId === currentOutfitId && <p className="config-sheet-note">{T31.outfit.current}</p>}
            </div>
          </div>
        </div>
        : <div className="config-outfit-editor">
          <OutfitEditor roleId={roleId} outfit={activeOutfit} draft={draft} selection={selection}
            disabled={write.busy || !canWrite || !!assetUpload?.pending} lastOutfit={items.length <= 1}
            nameError={nameError} assetNameError={assetNameError}
            onSelect={key => selectTarget(key)} onChange={setDraft}
            onUpload={(kind, replaceId) => {
              if (kind === 'home') { homeInput.current?.click(); return; }
              replacingSprite.current = replaceId ?? null;
              spriteInput.current?.click();
            }}
            onDelete={asset => {
              deleteTrigger.current = asset?.assetId ?? 'outfit';
              if (asset) setAssetDelete(asset);
              else setConfirmDelete(true);
              setError('');
            }}
            imageMode={imageMode}
            onOpenImageSettings={onOpenImageSettings ? name => {
              setSelection({ key: 'outfit', reveal: true });
              onOpenImageSettings(name);
            } : undefined}/>
          <div className="config-outfit-caption">
            <div hidden>
              <input ref={spriteInput} type="file" accept="image/png,image/jpeg,image/webp" className="nd-visually-hidden" onChange={event => {
                const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
                const replaceAssetId = replacingSprite.current; replacingSprite.current = null;
                if (file) void uploadAsset({ file, kind: 'sprite', replaceAssetId });
              }} />
              <input ref={homeInput} type="file" accept="image/png,image/jpeg,image/webp" className="nd-visually-hidden" onChange={event => {
                const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
                if (file) void uploadAsset({ file, kind: 'home' });
              }} />
            </div>
            <span>立绘与差分图片：上传和删除立即生效；名称、说明、语气动作：需点击保存。</span>
          </div>
          {assetUpload && <div className="config-outfit-upload">
            {assetUpload.pending ? <PhotoDevelopment state="pending" pendingLabel={`正在上传 ${assetUpload.input.file.name}…`} />
              : <PhotoDevelopment state="failed" failureLabel="图片上传失败" reason={assetUpload.error}
                actionLabel="关闭提示" onAction={() => setAssetUpload(null)}
                onRetry={canWrite && !write.busy ? () => void uploadAsset(assetUpload.input) : undefined} />}
          </div>}
        </div>): null}
    </Sheet>
  </div>;
}
