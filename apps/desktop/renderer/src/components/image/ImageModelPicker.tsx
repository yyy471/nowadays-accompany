import { useMemo, type ReactNode } from 'react';
import { Button, EditableCombobox, Field, Select } from '../../ui';
import { ProbeFeedback } from '../config/ProbeFeedback';
import { filterModelNames, visibleProbeNotice, type ProbeNotice } from '../model/model-picker';

export interface ImageModelPickerProps {
  value: string;
  settings?: boolean;
  savedOnly?: boolean;
  workflowOnly?: boolean;
  testAnnouncedExternally?: boolean;
  onChange: (value: string) => void;
  models: readonly string[];
  listBusy: boolean;
  onRefresh: () => void;
  onTest: () => void;
  testBusy: boolean;
  notice?: ProbeNotice | null;
  disabled?: boolean;
  probeDisabled?: boolean;
  label?: string;
  hint?: string;
  placeholder?: string;
  /** DL-205：显式提交后由调用方给出的字段原因，显示在本控件输入项内。 */
  error?: ReactNode;
}

/**
 * 生图模型选择控件：交互、候选下拉与单条点击日志行为与文本模型 ModelNamePicker 保持一致。
 * 测试连接不强依赖预先填入模型名，未选模型时也能验证服务可达性与默认工作流节点。
 */
export function ImageModelPicker({
  value,
  settings = false,
  savedOnly = false,
  workflowOnly = false,
  testAnnouncedExternally = false,
  onChange,
  models,
  listBusy,
  onRefresh,
  onTest,
  testBusy,
  notice,
  disabled = false,
  probeDisabled = false,
  label = '默认生图模型',
  hint = '可以选择或手动输入，其他型号可在生图服务的「默认模型 → 管理可选型号」中保存。',
  placeholder = 'moss_image_sft_int8_convrot.safetensors',
  error,
}: ImageModelPickerProps) {
  const activeNotice = useMemo(
    () => visibleProbeNotice(notice ?? null, value),
    [notice, value],
  );

  return (
    <Field label={workflowOnly ? '工作流检查' : label} hint={settings || workflowOnly ? undefined : hint} error={error}>
      {!workflowOnly && savedOnly && <Select aria-label={label} value={value} disabled={disabled} truncateLabel
        onChange={e => onChange(e.target.value)}>
        <option value="" disabled>请选择已保存的型号</option>
        {value && !models.includes(value) && <option value={value} disabled>{value} · 旧配置</option>}
        {models.map(name => <option key={name} value={name}>{name}</option>)}
      </Select>}
      {!workflowOnly && !savedOnly && <EditableCombobox
        className="nd-model-picker"
        value={value}
        onChange={onChange}
        disabled={disabled}
        filterOptions={filterModelNames}
        listLabel="生图模型候选"
        options={models}
        maxLength={2000}
        placeholder={placeholder}
      />}
      <div className="config-actions">
        {!workflowOnly && !savedOnly && <Button size="sm" disabled={disabled || probeDisabled || listBusy || (settings && testBusy)} onClick={onRefresh}>
          {listBusy ? '正在读取…' : '读取模型列表'}
        </Button>}
        <Button size="sm" busy={testBusy} disabled={disabled || probeDisabled || (settings && listBusy)} onClick={onTest}>
          {testBusy ? '正在测试…' : '测试连接'}
        </Button>
      </div>
      <ProbeFeedback busy={testBusy} notice={activeNotice} testAnnouncedExternally={testAnnouncedExternally}/>
    </Field>
  );
}
