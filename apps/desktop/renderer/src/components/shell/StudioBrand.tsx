import { BrandMark, ControlButton, Icon } from '../../ui';

/** 书架和工作区共用同一排版。书架上的品牌只作标识，不进入焦点顺序。 */
export function StudioBrand({ onHome, showBack }: { onHome?: () => void; showBack?: boolean }) {
  const content = <>{showBack && <Icon name="chev-left" size={16}/>}<BrandMark/><span>Nowadays<small>{showBack ? '返回桌面' : 'A NOTE FOR YOUR EVERYDAY.'}</small></span></>;
  return onHome
    ? <ControlButton className="ui-studio-brand" aria-label="返回桌面" title="返回桌面" onClick={onHome}>{content}</ControlButton>
    : <span className="ui-studio-brand role-entry-brand">{content}</span>;
}
