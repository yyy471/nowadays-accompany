import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { wardrobeCover } from '../../outfit-display';
import { playSpriteMotion, spriteMotionLabels } from '../../conversation/sprite-motion';
import { appearanceAssetUrl, type Outfit, type OutfitAsset, type SpriteMotion, type SpritePerformance } from '../../types';
import { Button, ControlButton, createMotionScope, Disclosure, Field, Icon, Input, ListDetailLayout, SearchInput, Select, Textarea, useMotionPolicy } from '../../ui';
import { PhotoImage } from '../../ui/photo-development';
import { BustPicture } from '../BustPortrait';
import { T22, T27 } from '../config/config-texts';

/** 服饰文字、素材名和差分演出一起保存，上传和删除图片即时生效。 */
export type OutfitDraft = {
  name: string;
  description: string;
  assetNames: Record<string, string>;
  performances: Record<string, SpritePerformance>;
};

export type OutfitSelection = {
  key: 'outfit' | 'home' | `sprite:${string}`;
  /** 校验、上传和删除确认返回时，即使清单处于单栏模式也要进入对应详情。 */
  reveal?: boolean;
};

export function assetKey(asset: OutfitAsset): OutfitSelection['key'] {
  return asset.usage === 'home' ? 'home' : `sprite:${asset.assetId}`;
}

type Props = {
  roleId: string;
  outfit: Outfit;
  draft: OutfitDraft;
  selection: OutfitSelection;
  disabled: boolean;
  lastOutfit: boolean;
  nameError?: string;
  assetNameError?: string;
  onSelect: (key: OutfitSelection['key']) => void;
  onChange: (next: OutfitDraft) => void;
  onUpload: (kind: 'home' | 'sprite', replaceId?: string) => void;
  onDelete: (asset?: OutfitAsset) => void;
  imageMode?: 'text2img' | 'img2img';
  onOpenImageSettings?: (name: string) => void;
};

type ChoicesProps = Pick<Props, 'roleId' | 'outfit' | 'draft' | 'selection' | 'disabled' | 'onSelect' | 'onUpload'> & {
  openDetail: (trigger: HTMLElement) => void;
};

function OutfitChoices({ roleId, outfit, draft, selection, disabled, onSelect, onUpload, openDetail }: ChoicesProps) {
  const [query, setQuery] = useState('');
  const active = useRef<HTMLButtonElement>(null);
  const revealed = useRef<OutfitSelection | null>(null);
  const { sprites } = outfit;
  const search = query.trim().toLocaleLowerCase();
  const filtered = sprites.filter(sprite => !search || sprite.displayName.toLocaleLowerCase().includes(search)
    || draft.assetNames[sprite.assetId]?.toLocaleLowerCase().includes(search));
  const searchEnabled = sprites.length > 6 || query !== '';

  useLayoutEffect(() => {
    if (!selection.reveal || revealed.current === selection) return;
    // 先恢复完整清单，再把真实按钮交给窄栏的返回逻辑。
    if (query) { setQuery(''); return; }
    const trigger = active.current;
    if (!trigger) return;
    revealed.current = selection;
    trigger.scrollIntoView({ block: 'nearest' });
    openDetail(trigger);
  }, [selection, query, openDetail]);

  const option = (key: OutfitSelection['key']) => ({
    ref: selection.key === key ? active : undefined,
    'aria-current': selection.key === key ? ('true' as const) : undefined,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      onSelect(key);
      openDetail(event.currentTarget);
    },
  });

  return <div className="config-outfit-choices">
    <ControlButton className="config-outfit-choice" data-outfit-section="outfit" {...option('outfit')}>
      <Icon name="notebook" size={18}/><span>服饰资料</span>
    </ControlButton>
    <ControlButton className="config-outfit-choice" data-outfit-section="home" {...option('home')}>
      <Icon name="image" size={18}/><span>主页立绘</span>{!outfit.home && <small>待上传</small>}
    </ControlButton>
    <div className="config-outfit-sprites-head">
      {sprites.length > 0 && <strong>表情图 <span>{sprites.length}</span></strong>}
      <Button size="sm" icon="plus" disabled={disabled} onClick={() => onUpload('sprite')}>{sprites.length ? '添加表情图' : '添加表情图（可选）'}</Button>
    </div>
    {searchEnabled && <SearchInput label="搜索表情图" placeholder="搜索表情图" value={query}
      onChange={event => setQuery(event.target.value)} clear={{ label: '清空搜索', onClear: () => setQuery('') }}/>}
    {filtered.length === 0 && <p className="config-sheet-note" role="status">{sprites.length ? '没有匹配的表情图' : '对话时，角色可以切换表情。'}</p>}
    {filtered.map(sprite => {
      const name = draft.assetNames[sprite.assetId]?.trim() || sprite.displayName;
      return <ControlButton className="config-outfit-choice config-face" key={sprite.assetId} data-asset-id={sprite.assetId}
        title={name} aria-label={`查看表情图：${name}`} {...option(assetKey(sprite))}>
        <BustPicture className="bust-frame config-outfit-expression" src={appearanceAssetUrl(roleId, sprite.assetId)}/>
        <span>{name}</span>
      </ControlButton>;
    })}
  </div>;
}

export function OutfitEditor({ roleId, outfit, draft, selection, disabled, lastOutfit, nameError, assetNameError,
  onSelect, onChange, onUpload, onDelete, imageMode, onOpenImageSettings }: Props) {
  const profile = selection.key === 'outfit';
  const home = selection.key === 'home';
  const asset = home ? outfit.home : outfit.sprites.find(sprite => assetKey(sprite) === selection.key);
  const previewAsset = profile ? wardrobeCover(outfit) : asset;
  const src = previewAsset ? appearanceAssetUrl(roleId, previewAsset.assetId) : '';
  const image = useRef<HTMLImageElement>(null);
  const { reduced } = useMotionPolicy();
  const [preview] = useState(createMotionScope);
  const value = asset && !home ? draft.performances[asset.assetId] ?? asset.performance ?? {} : {};
  useEffect(() => () => preview.cancelAll(), [preview, reduced, src, value.motion]);
  const updatePerformance = (next: SpritePerformance) => {
    if (asset) onChange({ ...draft, performances: { ...draft.performances, [asset.assetId]: next } });
  };

  const fields = profile ? <>
    <Field label="服饰名称" error={nameError}>
      <Input data-sheet-focus value={draft.name} maxLength={200} disabled={disabled}
        onChange={event => onChange({ ...draft, name: event.target.value })}/>
    </Field>
    <Field label="服饰说明">
      <Textarea rows={4} maxLength={500} value={draft.description} disabled={disabled}
        placeholder="写下这套服饰的款式与特点" onChange={event => onChange({ ...draft, description: event.target.value })}/>
    </Field>
  </> : asset ? <>
    <Field label="素材显示名" error={assetNameError}>
      <Input aria-label="素材显示名" maxLength={100} disabled={disabled} value={draft.assetNames[asset.assetId] ?? asset.displayName}
        onChange={event => onChange({ ...draft, assetNames: { ...draft.assetNames, [asset.assetId]: event.target.value } })}/>
    </Field>
    {home ? <p className="config-sheet-note">这套服饰在主页展示的全身立绘。</p> : <>
      <Field label="表情语气">
        <Input aria-label="表情语气" disabled={disabled} value={value.voice ?? ''} maxLength={100}
          placeholder="留空时沿用台词语气" onChange={event => updatePerformance({ ...value, voice: event.target.value })}/>
      </Field>
      <Field label="立绘微动作">
        <Select aria-label="立绘微动作" disabled={disabled} value={value.motion ?? ''}
          onChange={event => updatePerformance({ ...value, motion: (event.target.value || undefined) as SpriteMotion | undefined })}>
          <option value="">无动作</option>
          {Object.entries(spriteMotionLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </Select>
      </Field>
      {value.motion && <div>
        <Button size="sm" icon="play" disabled={reduced} onClick={() => {
          if (image.current && value.motion) playSpriteMotion(preview, image.current, value.motion);
        }}>{reduced ? '已减少动效' : '预览动作'}</Button>
      </div>}
    </>}
  </> : <p className="config-sheet-note">上传一张全身立绘，用于在主页展示这套服饰。</p>;

  const name = Array.from(draft.name.trim() || outfit.name);
  return <ListDetailLayout className="config-outfit-layout" listTitle={name.length > 10 ? name.slice(0, 9).join('') + '…' : name.join('')}
    list={openDetail => <OutfitChoices {...{ roleId, outfit, draft, selection, disabled, onSelect, onUpload, openDetail }}/>}
    detail={{
      key: selection.key,
      title: profile ? '服饰资料' : home ? '主页立绘' : '表情图',
      description: profile ? '仅预览，不改变当前穿着。名称和说明需点击保存。' : '立绘/差分图片上传与删除立即生效，名称/语气动作需点击保存。',
      headerActions: !profile && <Button size="sm" icon="upload" disabled={disabled}
        onClick={() => home ? onUpload('home') : onUpload('sprite', asset?.assetId)}>
        {home ? asset ? '替换主页立绘' : '补传主页立绘' : '替换表情图'}
      </Button>,
      content: <>
        <div className="config-outfit-hero">
          {!previewAsset ? <div className="config-outfit-hero-thumb">{T22}</div>
            : !home && !profile
              ? <div className="config-outfit-hero-thumb"><img key={src} ref={image} src={src} alt={value.motion ? `${asset?.displayName || outfit.name}（动作预览）` : (asset?.displayName || outfit.name)}/></div>
              : <PhotoImage key={src} className="config-outfit-hero-thumb" src={src} alt={previewAsset.displayName || outfit.name}/>}
          <div className="config-grp-fields">{fields}</div>
        </div>
        {profile && onOpenImageSettings && <Disclosure title="用于对话过场图（可选）" defaultOpen={selection.reveal}>
          <Button size="sm" variant="ghost" icon={imageMode === 'img2img' ? 'upload' : 'edit'}
            disabled={disabled} data-sheet-focus={selection.reveal || undefined} onClick={() => onOpenImageSettings(draft.name.trim() || outfit.name)}>
            {imageMode === 'img2img' ? `上传${draft.name || outfit.name}参考图` : `编辑${draft.name || outfit.name}的画面描述`}
          </Button>
        </Disclosure>}
        {profile ? <div className="config-outfit-tools">
          <div className="config-outfit-remove">
            {lastOutfit && <span className="config-sheet-note" id="outfit-last">{T27}</span>}
            <Button size="sm" variant="ghost" icon="trash" data-delete-trigger="outfit" disabled={disabled || lastOutfit}
              aria-describedby={lastOutfit ? 'outfit-last' : undefined} onClick={() => onDelete()}>删除服饰…</Button>
          </div>
        </div> : asset && <div className="config-outfit-tools">
          <Button className="config-outfit-remove" size="sm" variant="ghost" icon="trash" data-delete-trigger={asset.assetId}
            disabled={disabled} onClick={() => onDelete(asset)}>{home ? '删除主页立绘' : '删除表情图'}</Button>
        </div>}
      </>,
    }}/>
}
