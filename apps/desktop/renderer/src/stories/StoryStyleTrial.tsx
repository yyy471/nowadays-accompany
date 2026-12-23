import { useEffect, useRef, useState, type ReactNode } from 'react';
import { modelOption } from '../../../../backend/src/domain/model-directory';
import { storyBrush, storyPresetNames } from '../../../../backend/src/domain/illustration-style';
import { Button, Field, Textarea, useConfirm } from '../ui';
import { errorText } from '../lib/error-text';
import { stories, type LibraryData, type StoryOptions } from './story-api';
import { Elapsed, ModelFields } from './StorySettings';

export type TrialResult = Awaited<ReturnType<typeof stories.styleTrial>> & { label: string; brush: string };
interface Props {
  models: LibraryData['models'];
  options: StoryOptions;
  style: NonNullable<StoryOptions['artStyle']>;
  busy: boolean;
  working: (busy: boolean) => void;
  received: (result: TrialResult) => void;
  back?: ReactNode;
  description?: string;
  onDescriptionChange?: (value: string) => void;
}

/** 试画选择只存在于弹窗，不改作品绑定的服务、自动绘影频率或参考资料。 */
export function StoryStyleTrial({
  models, options, style, busy, working, received, back, description: controlled, onDescriptionChange,
}: Props) {
  const first = models.find(m => m.kind === 'image' && m.enabled);
  const [painter, select] = useState(options.painter ?? first ?? null);
  const [localDescription, setLocalDescription] = useState('');
  const description = controlled ?? localDescription;
  const describe = onDescriptionChange ?? setLocalDescription;
  const [issue, report] = useState('');
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  const confirm = useConfirm();
  const choice = modelOption(models, 'image', painter);
  const missing = style.preset === 'custom' && !style.detail?.trim();

  async function draw() {
    if (!choice || !description.trim() || missing || job.current) return;
    const { name, resourceId, modelName, endpoint } = choice;
    const label = storyPresetNames[style.preset] + ' · ' + name + ' · ' + modelName;
    const controller = job.current = new AbortController();
    try {
      if (!await confirm({ title: '按描述试画一张？', confirmLabel: '确认试画', signal: controller.signal,
        description: label + '。仅发送本次描述和文字画法，不附作品资料或图片。不占自动绘影次数。' +
          (choice.protocol === 'comfyui' ? '使用已配置的工作流。' : '费用暂未知，按服务商账单计费。') })) return;
      report('');
      working(true);
      const result = await stories.styleTrial({ description: description.trim(), artStyle: style,
        painter: { resourceId, modelName, endpoint } }, controller.signal);
      if (!controller.signal.aborted) received({ ...result, label, brush: storyBrush(style) });
    } catch (error) {
      report(controller.signal.aborted ? '已停止等待。已发出的请求可能计费。' : errorText(error));
    } finally {
      job.current = null;
      working(false);
    }
  }

  return <>
    <div className="story-stack" inert={busy}>
      <Field label="画面描述" hint="可以只写场景，也可以描述人物、动作和环境。切换画风会保留这段文字。">
        <Textarea rows={5} maxLength={1200} value={description} onChange={e => describe(e.target.value)}
          placeholder="雨后，江面薄雾还没散。她在渡口的石阶上停下，回头等我，轻轻伸出手。" />
      </Field>
      {first ? <ModelFields trial slot="painter" label="试画" models={models} options={{ ...options, painter }}
        change={next => select(next.painter)} /> : <small>请先在模型设置中添加并启用绘影型号。</small>}
      {missing && <small>请先回到「预设画风」填写自定义画风。</small>}
    </div>
    {issue && <p role="alert">{issue}</p>}
    {busy ? <div className="story-row" role="status">
      <Elapsed label="按描述试画中" />
      <Button onClick={() => job.current?.abort()}>停止试画</Button>
    </div> : <div className="story-row story-wrap story-style-actions">
      {back}
      <Button variant="primary" disabled={!choice || !description.trim() || missing} onClick={draw}>按描述试画</Button>
    </div>}
  </>;
}
