import { useState } from 'react';
import { ControlButton } from '../ui';
import { StoryImage } from './StoryImage';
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
  const local = { id: 'local', label: '艺术封面', name: '本地艺术封面', url: localArt(plan.motif) };
  const trial = proof && {
    id: 'proof',
    label: '首卷试画',
    name: proof.asCover ? '首卷试画 · 已选为封面' : '首卷试画 · 尚未采用',
    url: studioImage(proof.asset),
  };
  const styleSample = sample && { id: 'sample', label: '画风样图', name: '画风样图', url: sample };
  const cover = trial && proof?.asCover ? trial : local;
  const choices = [local, ...(trial ? [trial] : []), ...(styleSample ? [styleSample] : [])];
  const [manual, select] = useState<{ initial: string; url: string }>();
  const image = choices.find(c => manual?.initial === cover.url && c.url === manual.url) ?? cover;
  return <>
    <StoryImage key={image.url} src={image.url} alt={image.name} cover />
    {choices.length > 1 && (
      <div className="story-cover-switcher" role="group" aria-label="切换预览画面">
        {choices.map(choice => (
          <ControlButton key={choice.id} className="story-cover-option" aria-pressed={image.url === choice.url}
            onClick={() => select({ initial: cover.url, url: choice.url })}>
            {choice.label}
          </ControlButton>
        ))}
      </div>
    )}
  </>;
}
