import { modelOption } from '../../../../backend/src/domain/model-directory';
import { readVisualFile } from '../components/image/VisualEditor';
import { useEffect, useRef, useState } from 'react';
import { Button, ControlButton, Field, Icon, Modal, Select, Switch, Textarea, useConfirm } from '../ui';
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
  return <small>试画共请求 {costs.requests} 次。
    {costs.actualUsd !== null && '服务回报 $' + costs.actualUsd.toFixed(4) + '。'}
    {costs.estimatedUsd !== null && '估算 $' + costs.estimatedUsd.toFixed(4) + '。'}
    {costs.unknown > 0 && costs.unknown + ' 次费用未知。'}以服务商账单为准。</small>;
}

export function StoryArtStyle({ options, change, models, disabled, live, studio }: Props) {
  const [open, show] = useState(false);
  const [issue, report] = useState('');
  const [working, wait] = useState<'check' | 'proof' | 'file'>();
  const [compare, example] = useState(false);
  const [trialMode, test] = useState(false);
  const [trial, result] = useState<TrialResult>();
  const [drawing, setDrawing] = useState(false);
  const [large, enlarge] = useState(false);
  const [custom, editCustom] = useState<string>();
  const picker = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLDivElement>(null);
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
  const testing = trialMode || (!studio && !live);
  const viewing = !testing && proof && (!compare || !sample);
  const showingTrial = testing && trial && !compare;
  const brush = showingTrial ? trial.brush : storyBrush(artStyle ?? { preset });
  const image = showingTrial ? trial.data : viewing ? studioImage(proof.asset) : sample;
  const alt = showingTrial ? '描述试画结果' : viewing ? '首卷试画' : name + '画风示例';
  const label = studio ? '作品画风与试画' : '作品画风';
  const subtitle = recommended ? (artStyle ? '搭档推荐' : '默认') : (live ? '本部' : '已选');
  function select(id: string) {
    if (id === 'custom') {
      editCustom(preset === 'custom' ? artStyle?.detail ?? '' : '');
      return;
    }
    example(true);
    change({ ...options, artStyle: id === 'suggest' ? undefined : { preset: id as StoryPreset } });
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
    <ControlButton className="story-model-link story-style-link" aria-label={label} disabled={disabled}
      onClick={() => { example(false); test(false); report(''); show(true); }}>
      {sample || proof ? <img src={proof ? studioImage(proof.asset) : sample} alt="" /> : <Icon name="palette" size={24} />}
      <span><strong>{label}</strong><small>{subtitle !== '默认' && subtitle + ' · '}{name}</small></span>
      <Icon name="chev-right" />
    </ControlButton>
    <Modal open={open} title={label} closeDisabled={!!working || drawing} onClose={() => show(false)}
      onExited={() => result(undefined)} className="story-style-dialog">
      <div className="ui-modal-content story-style-grid">
        <div className="story-stack story-style-preview" ref={preview}>
          {image && <>
            <img src={image} alt={alt} data-example={image === sample || undefined} />
            <div className="story-row story-wrap">
              <small>{showingTrial ? '上次试画 · ' + trial.label : viewing ? '首卷试画' : name + ' · 场景示例'}</small>
              <Button size="sm" onClick={() => enlarge(true)}>查看大图</Button>
              {(testing ? trial : proof) && sample && <Button size="sm" onClick={() => example(!compare)}>
                {viewing || showingTrial ? '对照样图' : '查看试画'}
              </Button>}
            </div>
          </>}
          {showingTrial ? <Pricing costs={trial.costs} /> : viewing && studio ? <>
            <Switch label="用作首卷封面" checked={proof.asCover} disabled={!!working} onCheckedChange={studio.cover} />
            {canAttach && (activeStyleImage(options) === proof.asset
              ? <small>已用这张试画作为画风参考。</small>
              : <Button disabled={!!working} onClick={() => authorize(proof.asset)}>用作画风参考</Button>)}
          </> : null}
          {!testing && studio && <Pricing costs={studio.costs} />}
          <div className="story-style-prompt">
            <strong>{showingTrial ? '本次试画的画风提示词' : '画风提示词'}</strong>
            <p>{brush || (preset === 'custom' && !showingTrial ? '尚未设置自定义画风。' : '跟随模型，不添加画风提示词。')}</p>
          </div>
        </div>
        <div className="story-stack story-style-form">
          <div className="story-stack" inert={!!working || drawing}>
            <Field label="画风" hint={live ? '只影响之后的画面。历史分镜沿用当时的画法。' :
              recommended ? '搭档可随共创调整建议，手选后固定。' : '已固定，后续共创与换卷都会保留。'}>
              <Select value={recommended ? 'suggest' : preset} onChange={e => select(e.target.value)}>
                {!live && <option value="suggest">搭档推荐{recommended ? ' · ' + name : ''}</option>}
                {legacy && !recommended && <option value={preset}>{name}（旧版）</option>}
                {storyPresets.map(id => <option key={id} value={id}>{storyPresetNames[id]}</option>)}
              </Select>
            </Field>
            {preset === 'custom' && <Button onClick={() => select('custom')}>编辑自定义画风</Button>}
            {!testing && (studio || live) && <Button onClick={() => { test(true); example(false); report(''); }}>
              用自己的描述试画
            </Button>}
            {!testing && studio && <ModelFields slot="painter" label="绘影" models={models} options={options}
              change={next => change(!painter && next.painter ? { ...next, drawing: 'manual' } : next)} />}
            {!testing && (studio || live) && <>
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
            </>}
          </div>
          {testing && <StoryStyleTrial options={options} models={models} style={artStyle ?? { preset }}
            busy={drawing} working={setDrawing} received={value => { result(value); example(false); }}
            back={trialMode ? <Button onClick={() => { test(false); example(false); }}>返回作品画风</Button>
              : <Button onClick={() => show(false)}>返回共创</Button>} />}
          {issue && <p role="alert">{issue}</p>}
          {working ? <div className="story-row" role="status">
            <Elapsed label={working === 'file' ? '保存参考图' : working === 'check' ? '核对参考图' : '首卷试画中'} />
            {working === 'proof' && <Button onClick={() => job.current?.abort()}>停止试画</Button>}
          </div> : !testing && studio ? <>
            {painter && <small>{options.drawing !== 'manual' && options.imageLimit !== 0
              ? '开演后会自动绘影，可在故事设置中调整。' : '试画单独计费，开演后不会自动绘影。'}</small>}
            <div className="story-row story-wrap">
              <Button onClick={() => show(false)}>返回企划</Button>
              <Button variant="primary" disabled={!enabled || !studio.ready} onClick={() => run()}>{proof ? '重新试画' : '试画一张'}</Button>
            </div>
          </> : !testing && <Button onClick={() => show(false)}>返回阅读设置后保存</Button>}
        </div>
      </div>
    </Modal>
    <Modal open={large} title={alt} className="story-style-large" onClose={() => enlarge(false)}>
      <div className="ui-modal-content"><img src={image} alt={alt} /></div>
    </Modal>
    <Modal open={custom !== undefined} title="自定义画风" onClose={() => editCustom(undefined)}>
      <div className="ui-modal-content story-stack">
        <Field label="画风提示词" hint="这段画法随作品保存。人物和场景写在画面描述里。">
          <Textarea data-autofocus rows={5} maxLength={600} value={custom ?? ''}
            placeholder="例如，淡墨细线，保留纸张纹理和水彩晕染的边缘。" onChange={e => editCustom(e.target.value)} />
        </Field>
      </div>
      <footer className="ui-dialog-actions">
        <Button onClick={() => editCustom(undefined)}>取消</Button>
        <Button variant="primary" disabled={!custom?.trim()} onClick={() => {
          change({ ...options, artStyle: { preset: 'custom', detail: custom?.trim() } });
          example(true);
          editCustom(undefined);
        }}>使用此画风</Button>
      </footer>
    </Modal>
  </>;
}
