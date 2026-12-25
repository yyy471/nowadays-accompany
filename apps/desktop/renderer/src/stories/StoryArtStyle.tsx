import { modelOption } from '../../../../backend/src/domain/model-directory';
import { readVisualFile } from '../components/image/VisualEditor';
import { useEffect, useRef, useState } from 'react';
import { Button, ControlButton, Disclosure, Field, Icon, Modal, Switch, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { activeStyleImage, allowsStyleImage, defaultStoryPreset, storyBrush, storyPresets, storyPresetNames,
  type StoryPreset } from '../../../../backend/src/domain/illustration-style';
import luminous from '../assets/illustration/story-c1.webp';
import painterly from '../assets/illustration/story-a1.webp';
import animationCel from '../assets/illustration/story-a2.webp';
import { artPath, studioImage, type LibraryData, type ProofPreview, type StoryModel, type StoryOptions, type StoryProject } from './story-api';
import { Elapsed, ModelFields } from './StorySettings';
import { StoryStyleTrial, type TrialResult } from './StoryStyleTrial';
import './art-style.css';

const examples: Partial<Record<StoryPreset, string>> = { luminous, painterly, animationCel };

export function styleExample(options: StoryOptions) {
  return examples[options.artStyle?.preset ?? defaultStoryPreset];
}
type Proof = StoryProject['proof'];
export interface ArtStudio {
  proof: Proof;
  costs: LibraryData['project']['proofCosts'];
  ready: boolean;
  cover: (value: boolean) => void;
  sample: (signal: AbortSignal, data?: string, approve?: (preview: ProofPreview) => Promise<boolean>) => Promise<void>;
}
interface Props {
  options: StoryOptions;
  models: LibraryData['models'];
  change: (next: StoryOptions) => void;
  disabled?: boolean;
  hidePreview?: boolean;
  studio?: ArtStudio;
  live?: { id: string; data: string; upload: (value: string) => void };
}

function serviceName(models: Props['models'], painter: StoryModel) {
  return (models.find(m => m.resourceId === painter.resourceId)?.name ?? '未启用的服务') + ' · ' + painter.modelName;
}

export function referenceConsent(models: Props['models'], painter: StoryModel) {
  return { title: '用这张图作为画风参考？', confirmLabel: '允许并设为参考',
    description: '之后绘影时可将这张图发送给 ' + serviceName(models, painter) +
      '，用于参考画法。请确认图片可以分享。新图会替换原参考，可在作品画风中移除。' };
}

function Pricing({ costs }: Pick<ArtStudio, 'costs'>) {
  if (!costs?.requests) return null;
  const parts = ['试画 ' + costs.requests + ' 次'];
  if (costs.actualUsd !== null) parts.push('回报 $' + costs.actualUsd.toFixed(4));
  if (costs.estimatedUsd !== null) parts.push('估算 $' + costs.estimatedUsd.toFixed(4));
  if (costs.unknown > 0) parts.push(costs.unknown + ' 次费用未知');
  return <small className="story-style-pricing">{parts.join(' · ')}（以账单为准）</small>;
}

export function StoryArtStyle({ options, change, models, disabled, hidePreview, live, studio }: Props) {
  const [open, show] = useState(false);
  const [tab, setTab] = useState<'preset' | 'trial'>('preset');
  const [issue, report] = useState('');
  const [working, wait] = useState<'check' | 'proof' | 'file'>();
  const [compare, example] = useState(false);
  const [trial, result] = useState<TrialResult>();
  const [trialDescription, setTrialDescription] = useState('');
  const [drawing, setDrawing] = useState(false);
  const [large, enlarge] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [customDraft, setCustomDraft] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const customInput = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const panel = preview.current;
    if (!trial || !panel) return;
    const reveal = () => panel.scrollIntoView({ block: 'center' });
    // 本机绘影可能比确认框退场更快。等弹窗恢复交互后再把结果带回窄窗视野。
    const isolated = panel.closest('[inert]');
    if (!isolated) return reveal();
    const observer = new MutationObserver(() => {
      if (isolated.hasAttribute('inert')) return;
      observer.disconnect();
      reveal();
    });
    observer.observe(isolated, { attributes: true, attributeFilter: ['inert'] });
    return () => observer.disconnect();
  }, [trial]);
  useEffect(() => {
    if (customOpen) customInput.current?.focus({ preventScroll: true });
  }, [customOpen]);
  useEffect(() => () => job.current?.abort(), []);
  const job = useRef<AbortController | null>(null);
  const confirm = useConfirm();
  const { painter, artReference, artStyle } = options;
  const preset = artStyle?.preset ?? (live ? 'cinematic' : defaultStoryPreset);
  const recommended = !live && (!artStyle || artStyle.suggested);
  const name = storyPresetNames[preset];
  const legacy = !storyPresets.some(id => id === preset);
  const sample = examples[preset];
  const source = artReference && (live ? artPath(live.id, artReference.asset) : studioImage(artReference.asset));
  const enabled = modelOption(models, 'image', painter);
  const canAttach = allowsStyleImage(enabled);
  const active = canAttach && (!!live?.data || !!activeStyleImage(options));
  const reference = live?.data || source;
  const proof = studio?.proof;
  const testing = tab === 'trial';
  const viewing = !testing && proof && (!compare || !sample);
  const showingTrial = testing && trial && !compare;
  const brush = showingTrial ? trial.brush : storyBrush(artStyle ?? { preset });
  const image = showingTrial ? trial.data : viewing ? studioImage(proof.asset) : sample;
  const alt = showingTrial ? '描述试画结果' : viewing ? '首卷试画' : name + '画风示例';
  const label = studio ? '作品画风与试画' : '作品画风';
  const subtitle = recommended ? (artStyle ? '搭档推荐' : '默认') : (live ? '本部' : '已选');
  const isBusy = !!working || drawing;

  function openCustomEditor() {
    setCustomDraft(preset === 'custom' ? artStyle?.detail ?? '' : customDraft);
    setCustomOpen(true);
  }
  function selectCard(id: string) {
    if (id === 'custom') {
      openCustomEditor();
      return;
    }
    setCustomOpen(false);
    example(true);
    change({ ...options, artStyle: id === 'suggest' ? undefined : { preset: id as StoryPreset } });
  }
  function saveCustom() {
    const trimmed = customDraft.trim();
    if (!trimmed) return;
    change({ ...options, artStyle: { preset: 'custom', detail: trimmed } });
    example(true);
    setCustomOpen(false);
  }
  function remove() {
    live?.upload('');
    change({ ...options, artReference: undefined });
  }
  async function authorize(asset: string) {
    if (!painter || !canAttach || !await confirm(referenceConsent(models, painter))) return;
    change({ ...options, artReference: { asset, painter } });
  }
  async function run(file?: File) {
    if (!painter || !enabled || job.current) return;
    report('');
    if (file && (!canAttach || !await confirm(referenceConsent(models, painter)))) return;
    const controller = job.current = new AbortController();
    wait(file ? 'file' : 'check');
    let accepted = false;
    try {
      const data = file ? await readVisualFile(file) : undefined;
      if (live && data) live.upload(data);
      else await studio?.sample(controller.signal, data, async ({ width, height, quality, attachments }) => {
        const grade = { high: '高画质', medium: '常规画质', workflow: 'ComfyUI 工作流' }[quality];
        const refs = attachments.length ? '本次附送 ' + attachments.length + ' 张已授权图片（' +
          attachments.map(a => a.label).join('、') + '）。' : '本次不附参考图。';
        accepted = await confirm({
          title: proof ? '再试画一张？' : '试画一张首卷封面？', confirmLabel: '确认试画',
          description: serviceName(models, painter) + ' 将收到开篇设定、人物和画风说明。' + refs +
            '请求 1 张 ' + width + ' × ' + height + '，' + grade + '。不占自动绘影次数。' +
            (quality === 'workflow' ? '' : '金额暂未知，按服务商账单计费。') +
            (proof ? '成功后替换上张试画，需重新选择是否用作封面。' : ''),
        });
        if (accepted) wait('proof');
        return accepted;
      });
      if (!file && accepted) {
        example(false);
        preview.current?.scrollIntoView({ block: 'nearest' });
      }
      if (controller.signal.aborted) report('已停止等待。已发出的请求可能计费，请查看试画记录。');
    } catch (error) {
      report(controller.signal.aborted ? '已停止等待。已发出的请求可能计费。' : errorText(error));
    } finally { job.current = null; wait(undefined); }
  }

  return <>
    <ControlButton
      className={hidePreview ? 'story-model-link story-style-link is-text-only' : 'story-model-link story-style-link'}
      aria-label={label}
      disabled={disabled}
      onClick={() => { example(false); setTab('preset'); setCustomOpen(false); report(''); show(true); }}>
      {!hidePreview && (sample || proof ? <img src={proof ? studioImage(proof.asset) : sample} alt="" /> : <Icon name="palette" size={24} />)}
      <span><strong>{label}</strong><small>{subtitle !== '默认' && subtitle + ' · '}{name}</small></span>
      <Icon name="chev-right" />
    </ControlButton>
    <Modal open={open} title={label} closeDisabled={isBusy} onClose={() => show(false)}
      onExited={() => { result(undefined); setCustomOpen(false); }} className="story-style-dialog">
      <div className="ui-modal-content story-style-shell">
        <div className="story-style-tabs" role="group" aria-label="画风与试画模式">
          <ControlButton className="story-style-tab" aria-pressed={tab === 'preset'} disabled={isBusy}
            onClick={() => { setTab('preset'); example(false); report(''); }}>预设画风</ControlButton>
          <ControlButton className="story-style-tab" aria-pressed={tab === 'trial'} disabled={isBusy}
            onClick={() => { setTab('trial'); example(false); report(''); }}>描述试画</ControlButton>
        </div>
        <div className="story-style-grid">
          <div className="story-stack story-style-preview" ref={preview}>
            {image ? <>
              <ControlButton className="story-style-preview-frame" aria-label={'放大' + alt} onClick={() => enlarge(true)}>
                <img src={image} alt={alt} data-example={image === sample || undefined} />
              </ControlButton>
              <div className="story-row story-wrap story-style-caption">
                <small>{showingTrial ? '上次试画 · ' + trial.label : viewing ? '首卷试画' : name + ' · 场景示例'}</small>
                <div className="story-row story-wrap">
                  {(testing ? trial : proof) && sample && <Button size="sm" onClick={() => example(!compare)}>
                    {viewing || showingTrial ? '对照样图' : '查看试画'}
                  </Button>}
                  <Button size="sm" onClick={() => enlarge(true)}>查看大图</Button>
                </div>
              </div>
            </> : <div className="story-style-empty">
              <Icon name={preset === 'custom' ? 'pen' : 'palette'} size={36} />
              <strong>{preset === 'custom' ? (artStyle?.detail?.trim() ? '已配置自定义画风' : '自定义画风') : name}</strong>
              <small>{preset === 'custom' ? '当前画风暂无示例图，可在「描述试画」生成预览。' : '跟随所选绘影模型，不添加额外画风提示词。'}</small>
            </div>}
            {showingTrial ? <Pricing costs={trial.costs} /> : viewing && studio ? <div className="story-row story-wrap story-style-proof-bar">
              <Switch label="用作首卷封面" checked={proof.asCover} disabled={!!working} onCheckedChange={studio.cover} />
              {canAttach && (activeStyleImage(options) === proof.asset
                ? <small>已设为画风参考</small>
                : <Button size="sm" disabled={!!working} onClick={() => authorize(proof.asset)}>用作画风参考</Button>)}
            </div> : null}
            {!testing && studio && <Pricing costs={studio.costs} />}
            <Disclosure title={showingTrial ? '本次试画的画风提示词' : '画风提示词'} defaultOpen={false}>
              <p className="story-style-prompt-text">
                {brush || (preset === 'custom' && !showingTrial ? '尚未设置自定义画风。' : '跟随模型，不添加画风提示词。')}
              </p>
            </Disclosure>
          </div>
          <div className="story-stack story-style-form">
            {!testing ? <>
              <div className="story-stack" inert={isBusy}>
                <div className="story-style-section-head">
                  <strong>选择画风</strong>
                  <small>{live ? '仅影响之后的画面' : recommended ? '搭档可随共创调整建议' : '已固定，换卷保留'}</small>
                </div>
                <div className="story-style-cards" role="group" aria-label="画风预设">
                  {!live && <ControlButton className="story-style-card" aria-pressed={recommended}
                    onClick={() => selectCard('suggest')}>
                    <span className="story-style-card-media">
                      {recommended && sample ? <img src={sample} alt="" /> : <Icon name="spark" size={22} />}
                    </span>
                    <span className="story-style-card-label">
                      <strong>搭档推荐</strong>
                      <small>{recommended ? name : '随共创调整'}</small>
                    </span>
                  </ControlButton>}
                  {legacy && !recommended && <ControlButton className="story-style-card" aria-pressed
                    onClick={() => selectCard(preset)}>
                    <span className="story-style-card-media">
                      {sample ? <img src={sample} alt="" /> : <Icon name="history" size={22} />}
                    </span>
                    <span className="story-style-card-label">
                      <strong>{name}</strong>
                      <small>旧版预设</small>
                    </span>
                  </ControlButton>}
                  {storyPresets.map(id => {
                    const thumb = examples[id];
                    const selected = !recommended && preset === id;
                    return <ControlButton key={id} className="story-style-card" aria-pressed={selected}
                      onClick={() => selectCard(id)}>
                      <span className="story-style-card-media">
                        {thumb ? <img src={thumb} alt="" /> : <Icon name={id === 'custom' ? 'pen' : 'image'} size={22} />}
                      </span>
                      <span className="story-style-card-label">
                        <strong>{storyPresetNames[id]}</strong>
                        <small>{id === 'custom' ? (artStyle?.detail?.trim() && preset === 'custom' ? '已填写' : '手写画法')
                          : id === 'model' ? '不加提示词' : '预设画风'}</small>
                      </span>
                    </ControlButton>;
                  })}
                </div>
                {customOpen ? <div className="story-style-custom-panel story-stack">
                  <Field label="自定义画风提示词" hint="这段画法随作品保存。人物和场景写在画面描述里。">
                    <Textarea ref={customInput} rows={4} maxLength={600} value={customDraft}
                      placeholder="例如，淡墨细线，保留纸张纹理和水彩晕染的边缘。"
                      onChange={e => setCustomDraft(e.target.value)} />
                  </Field>
                  <div className="story-row story-style-actions">
                    <Button size="sm" onClick={() => setCustomOpen(false)}>取消</Button>
                    <Button size="sm" variant="primary" disabled={!customDraft.trim()} onClick={saveCustom}>使用此画风</Button>
                  </div>
                </div> : preset === 'custom' && !recommended && (
                  <div className="story-style-custom-summary">
                    <small>{artStyle?.detail?.trim() ? '当前：' + artStyle.detail.trim() : '尚未填写自定义画风。'}</small>
                    <Button size="sm" variant="ghost" onClick={openCustomEditor}>编辑</Button>
                  </div>
                )}
                {studio && <ModelFields slot="painter" label="绘影" models={models} options={options}
                  change={next => change(!painter && next.painter ? { ...next, drawing: 'manual' } : next)} />}
                {(studio || live) && <div className="story-stack story-style-ref-block">
                  {reference && <div className="story-style-reference">
                    <img src={reference} alt="作品画风参考" />
                    <small>{active ? '随支持的绘影发送' : '当前型号未授权或仅文生图，暂不发送'}</small>
                    <Button size="sm" variant="ghost" onClick={remove}>移除</Button>
                  </div>}
                  {canAttach ? <div className="story-row story-wrap">
                    <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={e => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) void run(file);
                    }} />
                    <Button size="sm" icon="image" onClick={() => picker.current?.click()}>{reference ? '更换参考图' : '上传画风参考'}</Button>
                    {artReference && !active && <Button size="sm" onClick={() => authorize(artReference.asset)}>授权当前型号</Button>}
                  </div> : <small>{!painter ? '未选择绘影服务，仍可保存画风。' : '当前型号仅使用文字画风。'}</small>}
                </div>}
              </div>
              {issue && <p role="alert">{issue}</p>}
              {working ? <div className="story-row" role="status">
                <Elapsed label={working === 'file' ? '保存参考图' : working === 'check' ? '核对参考图' : '首卷试画中'} />
                {working === 'proof' && <Button onClick={() => job.current?.abort()}>停止试画</Button>}
              </div> : studio ? <div className="story-row story-wrap story-style-actions">
                <Button onClick={() => show(false)}>返回企划</Button>
                <Button variant="primary" disabled={!enabled || !studio.ready} onClick={() => run()}>{proof ? '重新试画' : '试画一张'}</Button>
              </div> : <div className="story-row story-style-actions">
                <Button variant="primary" onClick={() => show(false)}>{live ? '返回阅读设置' : '完成'}</Button>
              </div>}
            </> : <>
              <div className="story-style-section-head">
                <strong>当前试画画风 · {name}</strong>
                <Button size="sm" variant="ghost" disabled={drawing} onClick={() => { setTab('preset'); example(false); }}>切换预设</Button>
              </div>
              <StoryStyleTrial options={options} models={models} style={artStyle ?? { preset }}
                description={trialDescription} onDescriptionChange={setTrialDescription}
                busy={drawing} working={setDrawing} received={value => { result(value); example(false); }}
                back={<Button onClick={() => show(false)}>{studio ? '返回企划' : live ? '返回阅读设置' : '返回共创'}</Button>} />
            </>}
          </div>
        </div>
      </div>
    </Modal>
    <Modal open={large} title={alt} className="story-style-large" onClose={() => enlarge(false)}>
      <div className="ui-modal-content"><img src={image} alt={alt} /></div>
    </Modal>
  </>;
}
