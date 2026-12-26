import { inspectSamplingCompatibility } from '../../../../../backend/src/domain/model-sampling';
import type { ModelProtocol } from '../../../../../backend/src/domain/model';
import {
  explicitEffort, reasoningLevels, reasoningProfile,
  type ReasoningLevel, type ReasoningModel, type SavedEffort,
} from '../../../../../backend/src/domain/reasoning';
import type { DialogueSampling } from '../../conversation/api-types';
import { Field, Select } from '../../ui';

const labels: Record<ReasoningLevel, string> = {
  off: '关闭', on: '开启', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高',
};
export function effortLabel(value?: SavedEffort) {
  const level = explicitEffort(value);
  return level ? labels[level] : '未选择';
}

interface Props {
  label: string;
  model?: ReasoningModel;
  template?: boolean;
  value?: SavedEffort;
  disabled?: boolean;
  onChange: (level: ReasoningLevel) => void;
  hint?: string;
  sampling?: DialogueSampling;
}

const samplingNames: Record<string, string> = {
  temperature: '温度', topP: 'Top P', frequencyPenalty: '频率惩罚', presencePenalty: '存在惩罚',
};

function samplingNote(model: ReasoningModel, sampling: DialogueSampling) {
  const { omitted, adjusted } = inspectSamplingCompatibility(model.protocol as ModelProtocol, {
    modelName: model.modelName, sampling, ...(model.declaredLevels && { declaredLevels: model.declaredLevels }),
    ...(model.maxOutputTokens !== undefined && { maxOutputTokens: model.maxOutputTokens }),
  }, model.provider);
  const ignored = omitted.map(item => samplingNames[item.field]).filter(Boolean);
  return [
    ignored.length > 0 && ignored.join('、') + '不会发送。',
    ...adjusted.filter(item => samplingNames[item.field]).map(item => samplingNames[item.field] + '将按 ' + item.to + ' 发送。'),
  ].filter(Boolean).join('');
}

/** 只读提示不进入可选项，切换模型也不回写或替换原偏好。 */
export function ReasoningField({ label, model, template, value, disabled, onChange, hint, sampling }: Props) {
  const profile = model && reasoningProfile(model);
  const levels = template ? reasoningLevels : profile?.levels ?? [];
  const selected = explicitEffort(value);
  const mismatch = selected && !levels.includes(selected);
  const empty = !template && !model ? '请先选择模型' : !profile && !template ? '暂无可用档位'
    : !levels.length ? '输出上限过低' : '请选择档位';
  const notes = [
    !template && model && !profile && '暂无法确认此型号的可用档位。',
    mismatch && '已保留原设置“' + effortLabel(selected) + '”，当前不发送该档位。' + (levels.length ? '请重新选择。' : ''),
    model && sampling && samplingNote(model, sampling),
    hint,
  ].filter(Boolean).join('');
  return <Field label={label} hint={notes} className="reasoning-field">
    <Select value={mismatch ? '' : selected ?? ''} disabled={disabled || !levels.length}
      onChange={event => onChange(event.target.value as ReasoningLevel)}>
      {(!selected || mismatch) && <option hidden disabled value="">{empty}</option>}
      {levels.map(level => <option key={level} value={level}>
        {labels[level]}{profile?.budgets?.[level] ? ' · ' + profile.budgets[level] + ' tokens' : ''}
      </option>)}
    </Select>
  </Field>;
}
