import { useState } from 'react';
import { ControlButton, Field, Modal, Select } from '../ui';
import { localArt } from './art';
import { studioImage, type StoryPlan, type StoryProject } from './story-api';
import './plan.css';

export const planSections = {
  opening: '开篇与分镜', people: '人物与定妆', world: '世界书与场景', sources: '资料与核对', production: '制作与画风',
};

interface Props {
  plan: StoryPlan;
  sample: string | undefined;
  proof: StoryProject['proof'];
}

/** 切换只用于比对画面；采纳与外发仍须从试画弹窗分别确认。 */
export function PlanCover({ plan, proof, sample }: Props) {
  const choices = [
    ...(proof ? [{ name: proof.asCover ? '首卷试画 · 已选为封面' : '首卷试画 · 尚未采用', url: studioImage(proof.asset) }] : []),
    ...(sample ? [{ name: '画风样图', url: sample }] : []),
    { name: '本地艺术封面', url: localArt(plan.motif) },
  ];
  const [manual, select] = useState<{ asset: string | undefined; url: string }>();
  const [failed, fail] = useState<string>();
  const [large, show] = useState(false);
  const image = choices.find(c => manual?.asset === proof?.asset && manual?.url === c.url) ?? choices[0];
  return <>
    {failed === image.url ? <div className="story-cover-failure" role="status">这张图未能加载，请切换预览。</div> :
      <ControlButton className="story-cover-preview" aria-label={'放大' + image.name} onClick={() => show(true)}>
        <img src={image.url} alt={image.name} onError={() => fail(image.url)} />
      </ControlButton>}
    <Field label="预览画面"><Select value={image.url} onChange={e => { fail(undefined); select({ asset: proof?.asset, url: e.target.value }); }}>
      {choices.map(choice => <option key={choice.url} value={choice.url}>{choice.name}</option>)}
    </Select></Field>
    <Modal open={large} title={image.name} className="story-style-large" onClose={() => show(false)}>
      <div className="ui-modal-content"><img src={image.url} alt={image.name} /></div>
    </Modal>
  </>;
}
