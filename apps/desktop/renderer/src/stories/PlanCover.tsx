import { useState } from 'react';
import { Field, Select } from '../ui';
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
  const local = { name: '本地艺术封面', url: localArt(plan.motif) };
  const trial = proof && { name: proof.asCover ? '首卷试画 · 已选为封面' : '首卷试画 · 尚未采用', url: studioImage(proof.asset) };
  const cover = trial && proof?.asCover ? trial : local;
  const choices = [local, ...(trial ? [trial] : []), ...(sample ? [{ name: '画风样图', url: sample }] : [])];
  const [manual, select] = useState<{ initial: string; url: string }>();
  const image = choices.find(c => manual?.initial === cover.url && c.url === manual.url) ?? cover;
  return <>
    <StoryImage key={image.url} src={image.url} alt={image.name} cover />
    <Field label="预览画面"><Select value={image.url} onChange={e => select({ initial: cover.url, url: e.target.value })}>
      {choices.map(choice => <option key={choice.url} value={choice.url}>{choice.name}</option>)}
    </Select></Field>
  </>;
}
