import { appearanceAssetUrl, type Outfit } from '../../types';
import { Button, Field, Input, Textarea } from '../../ui';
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
  onGenerateAnchor: (target: 'base' | 'outfit', outfitId?: string) => void;
  onUploadPrompt: (target: 'base' | 'outfit', outfitId?: string) => void;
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
  return <>
    <section className="nd-image-section" aria-label="基础锚点提示词">
      <div className="nd-image-section-head">
        <div className="nd-image-section-title">
          <h3>基础锚点提示词</h3>
          <p className="nd-appearance-hint">{form.modelType === 'text2img'
            ? '文生图统一使用细线、柔和渐层的日系动画插画画风。这里填写角色的默认外貌，如脸型、瞳色和发型。剧情中剪发、扎发等变化会体现在当时的画面里。'
            : '记下角色在不同画面里都保留的特征，如脸型、发色、瞳色和画风。'}</p>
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
        placeholder={form.modelType === 'text2img' ? '填写默认外貌，或从角色立绘提取' : '可填写外貌与画风，或用对话模型参考立绘生成'}
        onChange={event => onPatch({ basePrompt: event.target.value })}
      />
      {fieldError('basePrompt') && <p role="alert" className="nd-appearance-error">{fieldError('basePrompt')}</p>}
      {anchorNotes.base && <p className="nd-image-source-note">{anchorNotes.base}</p>}
    </section>

    {form.modelType === 'img2img' ? <OutfitReferences key={roleId} roleId={roleId} outfits={outfits} guardWrite={guardWrite} guardDelete={guardDelete ?? guardWrite}
      onChanged={onOutfitsChanged} /> : <section className="nd-image-section" aria-label="服饰锚点提示词">
      <div className="nd-image-section-title">
        <h3>服饰锚点提示词</h3>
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
            return <div className="nd-image-outfit-card" key={outfit.outfitId}>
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
