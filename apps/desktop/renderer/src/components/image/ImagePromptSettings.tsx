import { appearanceAssetUrl, type Outfit } from '../../types';
import { illustrationPresets, presetNames } from '../../../../../backend/src/domain/illustration-style';
import { Button, Field, Input, Select, Textarea } from '../../ui';
import { withOutfitPrompt, type ImageForm } from '../../image-config';
import { OutfitReferences } from './OutfitReferences';

type GuardWrite = <T>(action: () => Promise<T>, verb?: string, announceSuccess?: boolean) => Promise<T>;
type GuardDelete = <T>(action: () => Promise<T>, verb?: string) => Promise<T>;

type Props = {
  roleId: string;
  form: ImageForm;
  defaultNegativePrompt: string;
  outfits: Outfit[];
  busy: boolean;
  anchorBusyKey: string;
  anchorNotes: Record<string, string>;
  fieldError: (field: string) => string | undefined;
  guardWrite: GuardWrite;
  guardDelete?: GuardDelete;
  onPatch: (next: Partial<ImageForm>) => void;
  onUpdateForm: (updater: (previous: ImageForm) => ImageForm) => void;
  onGenerateAnchor: (target: 'base' | 'outfit' | 'style', outfitId?: string) => void;
  onUploadPrompt: (target: 'base' | 'outfit' | 'style', outfitId?: string) => void;
  onOutfitsChanged: () => void;
};

/** 提示词纸笺分组：基础/服饰锚点提示词生成、上传与负向提示词字段保持原有行为。 */
export function ImagePromptSettings({
  roleId,
  form,
  defaultNegativePrompt,
  outfits,
  busy,
  anchorBusyKey,
  anchorNotes,
  fieldError,
  guardWrite,
  guardDelete,
  onPatch,
  onUpdateForm,
  onGenerateAnchor,
  onUploadPrompt,
  onOutfitsChanged,
}: Props) {
  const style = form.artStyle;
  const pending = busy || anchorBusyKey !== '';
  return <>
    <section className="nd-image-section" aria-label="角色画风">
      <Field label="画风" hint={style?.preset === 'portrait' ? '保存提取的文字，换装或更换服务后继续沿用。未提取时保留原画法。'
        : style?.preset === 'model' ? '保留工作流自己的画法，手动直出仍使用原文。' : '只用于这个角色，人物和背景采用同一种画法。'}>
        <Select value={style?.preset ?? ''} disabled={pending} onChange={event => {
          const preset = event.target.value as NonNullable<ImageForm['artStyle']>['preset'];
          onPatch({ artStyle: preset ? { preset } : null });
        }}>
          <option value="">沿用原画法</option>
          <option value="portrait">从立绘或样图提取</option>
          {illustrationPresets.map(value => <option key={value} value={value}>{presetNames[value]}</option>)}
        </Select>
      </Field>
      {style?.preset === 'portrait' && <div className="nd-image-inline-actions">
        <Button size="sm" disabled={pending} onClick={() => onGenerateAnchor('style')}>
          {anchorBusyKey === 'style' ? '正在提取…' : '从代表立绘提取'}</Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => onUploadPrompt('style')}>选择画风样图</Button>
      </div>}
      {style && style.preset !== 'model' && <Field label={style.preset === 'custom' ? '画风描述' : '画法细节（选填）'}>
        <Textarea rows={2} maxLength={600} disabled={pending} value={style.detail ?? ''} placeholder="如透明水彩，保留纸张颗粒"
          onChange={e => onPatch({ artStyle: { ...style, detail: e.target.value } })} />
      </Field>}
      {style?.preset === 'portrait' && anchorNotes.style && <p className="nd-image-source-note">{anchorNotes.style}</p>}
    </section>
    <section className="nd-image-section" aria-label="基础锚点提示词">
      <div className="nd-image-section-head">
        <div className="nd-image-section-title">
          <h3>角色外貌</h3>
          <p className="nd-appearance-hint">记录脸型、瞳色和发型等默认特征。
            {style?.preset === 'portrait' && !style.detail?.trim() && '生成外貌时可一并提取画风。'}</p>
        </div>
        <div className="nd-image-inline-actions">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || anchorBusyKey !== ''}
            aria-label="用对话模型生成基础锚点提示词"
            onClick={() => void onGenerateAnchor('base')}
          >
            {anchorBusyKey === 'base'
              ? '正在生成…'
              : form.basePrompt.trim()
                ? '对话模型重新生成'
                : '用对话模型生成'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || anchorBusyKey !== ''}
            aria-label="上传参考图生成基础锚点提示词"
            onClick={() => onUploadPrompt('base')}
          >
            传参考图生成
          </Button>
        </div>
      </div>
      <Textarea
        rows={3}
        aria-label="基础锚点提示词"
        aria-invalid={fieldError('basePrompt') ? true : undefined}
        value={form.basePrompt}
        maxLength={2000}
        placeholder="填写默认外貌，或从角色立绘提取"
        onChange={event => onPatch({ basePrompt: event.target.value })}
      />
      {fieldError('basePrompt') && <p role="alert" className="nd-appearance-error">{fieldError('basePrompt')}</p>}
      {anchorNotes.base && <p className="nd-image-source-note">{anchorNotes.base}</p>}
    </section>

    {form.modelType === 'img2img' ? <OutfitReferences key={roleId} roleId={roleId} outfits={outfits} guardWrite={guardWrite} guardDelete={guardDelete ?? guardWrite}
      onChanged={onOutfitsChanged} /> : <section className="nd-image-section" aria-label="服饰锚点提示词">
      <div className="nd-image-section-title">
        <h3>服饰描述</h3>
        <p className="nd-appearance-hint">填写这套衣服的默认款式与配色。聊天中按出镜人物分别取当时的穿着；动作、表情、构图和光照随镜头变化。</p>
      </div>
      {outfits.length === 0 ? (
        <p className="nd-appearance-hint">可以先到「外观」添加服饰，再回来为它写提示词。</p>
      ) : (
        <div className="nd-image-outfits">
          {outfits.map(outfit => {
            const anchorAsset = outfit.home ?? outfit.sprites[0] ?? null;
            const currentPrompt = form.outfitPrompts[outfit.outfitId] ?? '';
            const generating = anchorBusyKey === outfit.outfitId;
            return <div className="nd-image-outfit-card" key={outfit.outfitId} data-image-outfit={outfit.outfitId}>
              <div className="nd-image-outfit-thumb">
                {anchorAsset
                  ? <img src={appearanceAssetUrl(roleId, anchorAsset.assetId)} alt={outfit.name} />
                  : <span>无立绘</span>}
              </div>
              <div className="nd-image-outfit-body">
                <div className="nd-image-outfit-head">
                  <div className="nd-image-outfit-meta">
                    <strong>{outfit.name}</strong>
                    <small>
                      {outfit.home
                        ? '使用主页立绘'
                        : anchorAsset
                          ? '使用差分立绘'
                          : '还没有立绘，可以上传参考图'}
                    </small>
                  </div>
                  <div className="nd-image-inline-actions">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || anchorBusyKey !== ''}
                      aria-label={`用对话模型生成「${outfit.name}」服饰提示词`}
                      onClick={() => void onGenerateAnchor('outfit', outfit.outfitId)}
                    >
                      {generating
                        ? '正在生成…'
                        : currentPrompt.trim()
                          ? '对话模型重新生成'
                          : '用对话模型生成'}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || anchorBusyKey !== ''}
                      aria-label={`上传参考图生成「${outfit.name}」服饰提示词`}
                      onClick={() => onUploadPrompt('outfit', outfit.outfitId)}
                    >
                      传参考图生成
                    </Button>
                  </div>
                </div>
                <Input
                  aria-label={`${outfit.name}提示词`}
                  value={currentPrompt}
                  maxLength={1000}
                  placeholder="例如：米色风衣，深色长裤"
                  onChange={event => onUpdateForm(previous => withOutfitPrompt(previous, outfit.outfitId, event.target.value))}
                />
                {anchorNotes[outfit.outfitId] && (
                  <p className="nd-image-source-note">{anchorNotes[outfit.outfitId]}</p>
                )}
              </div>
            </div>;
          })}
        </div>
      )}
    </section>}

    <Field label="负向提示词" error={fieldError('negativePrompt')} hint="用于此角色的生图。清空后可按空值保存。">
      <Textarea
        value={form.negativePrompt}
        rows={3}
        maxLength={2000}
        onChange={event => onPatch({ negativePrompt: event.target.value })}
      />
    </Field>
    {defaultNegativePrompt && form.negativePrompt !== defaultNegativePrompt && <Button
      size="sm" variant="ghost" disabled={busy}
      onClick={() => onPatch({ negativePrompt: defaultNegativePrompt })}>恢复默认负向提示词</Button>}
  </>;
}
