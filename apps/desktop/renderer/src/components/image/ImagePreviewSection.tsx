import { Button, Field, Input, Select } from '../../ui';
import { PhotoDevelopment } from '../../ui/photo-development';
import type { ImageForm, ImagePreview } from '../../image-config';
import type { Outfit } from '../../types';

type Props = {
  form: ImageForm;
  outfits: Outfit[];
  previewBusy: boolean;
  previewError: string;
  previewElapsed: number;
  previewSequence: number | undefined;
  activePreview: ImagePreview | null;
  previewPrompt: string;
  previewOutfitId: string;
  busy: boolean;
  onPromptChange: (value: string) => void;
  onOutfitChange: (value: string) => void;
  onRun: () => void;
  onCancel: () => void;
};

/** 试生图视图：显影、失败重试、取消与参考服饰选择均保持原有行为。 */
export function ImagePreviewSection({
  form,
  outfits,
  previewBusy,
  previewError,
  previewElapsed,
  previewSequence,
  activePreview,
  previewPrompt,
  previewOutfitId,
  busy,
  onPromptChange,
  onOutfitChange,
  onRun,
  onCancel,
}: Props) {
  return <div className="nd-image-preview">
    {previewBusy || previewError || activePreview ? <figure className="nd-image-figure">
      {previewBusy ? <PhotoDevelopment state="pending" pendingLabel={`相纸显影中（${previewElapsed}s）…`} />
        : previewError ? <PhotoDevelopment state="failed" failureLabel="样图没有生成" reason={previewError} onRetry={onRun} />
          : activePreview ? <>
            <div className="photo-preview-frame">
              <img src={`data:${activePreview.mediaType};base64,${activePreview.dataBase64}`} alt="测试生图结果" />
              <PhotoDevelopment key={previewSequence} state="developed" />
            </div>
            <figcaption title={activePreview.prompt}>{activePreview.prompt}</figcaption>
          </> : null}
    </figure> : null}
    <div className="nd-image-preview-controls">
      <Field label="测试画面描述">
        <Input
          value={previewPrompt}
          maxLength={2000}
          onChange={event => onPromptChange(event.target.value)}
        />
      </Field>
      <Field label="试生图参考服饰">
        <Select
          value={previewOutfitId}
          onChange={event => onOutfitChange(event.target.value)}
        >
          <option value="">{form.modelType === 'img2img' ? '请选择已上传参考图的服饰' : '不带服饰提示词'}</option>
          {outfits.map(outfit => <option key={outfit.outfitId} value={outfit.outfitId}>{outfit.name}</option>)}
        </Select>
      </Field>
      <div className="nd-image-actions"><Button variant="ghost" busy={previewBusy} disabled={busy} onClick={onRun}>
        {previewBusy ? `正在出图（${previewElapsed}s）…` : '测试生图'}
      </Button>
      {previewBusy && <Button variant="ghost" onClick={onCancel}>取消</Button>}</div>
    </div>
  </div>;
}
