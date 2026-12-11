import { BrandMark, ControlButton } from '../../ui';

/** 书架和工作区共用同一排版。书架上的品牌只作标识，不进入焦点顺序。 */
export function StudioBrand({ onHome }: { onHome?: () => void }) {
  const content = <><BrandMark/><span>Nowadays<small>A NOTE FOR YOUR EVERYDAY.</small></span></>;
  return onHome
    ? <ControlButton className="ui-studio-brand" aria-label="返回主页" onClick={onHome}>{content}</ControlButton>
    : <span className="ui-studio-brand role-entry-brand">{content}</span>;
}
