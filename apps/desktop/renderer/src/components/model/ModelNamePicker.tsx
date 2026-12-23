import { useMemo, type ReactNode } from 'react';
import { Button, EditableCombobox, Field } from '../../ui';
import { ProbeFeedback } from '../config/ProbeFeedback';
import { filterModelNames, visibleProbeNotice, type ProbeNotice } from './model-picker';
import { textCandidates, type Capabilities } from './model-catalog';

export interface ModelNamePickerProps {
  value: string;
  settings?: boolean;
  roleLayout?: 'service' | 'memory';
  onChange: (value: string) => void;
  models: readonly string[];
  saved?: readonly string[];
  capabilities?: Capabilities;
  presets?: readonly string[];
  listBusy: boolean;
  listError: string;
  listLoaded: boolean;
  onRefresh: () => void;
  onTest: () => void;
  testBusy: boolean;
  /** 调用方按当前模型名过滤后的测试结果。 */
  testNote: string;
  /** 读取列表与测试连接共享的互斥点击日志（存在时优先于分散字段）。 */
  notice?: ProbeNotice | null;
  disabled?: boolean;
  testDisabled?: boolean;
  label?: string;
  hint?: string;
  /** DL-205：显式提交后由调用方给出的字段原因，显示在本控件输入项内。 */
  error?: ReactNode;
}

/**
 * 「选择或输入模型名称」控件：候选来自服务返回的列表，手填始终可用。
 *
 * 已选值与搜索词分开：重新聚焦或点击字段时打开完整候选；打字时按输入筛选；
 * 方向键移动、Enter 选中、Esc 关闭。列表与测试由按钮主动触发。
 */
export function ModelNamePicker({
  value,
  settings = false,
  roleLayout,
  onChange,
  models,
  saved,
  capabilities,
  presets,
  listBusy,
  listError,
  listLoaded,
  onRefresh,
  onTest,
  testBusy,
  testNote,
  notice,
  disabled = false,
  testDisabled = false,
  label = '模型名称',
  hint,
  error,
}: ModelNamePickerProps) {
  const activeNotice = useMemo<ProbeNotice | null>(() => {
    if (notice !== undefined) {
      return visibleProbeNotice(notice, value);
    }
    if (listError) {
      return {
        source: 'list',
        role: 'alert',
        text: `读取失败：${listError}。可手填模型名后测试连接。`,
      };
    }
    if (testNote) {
      return { source: 'test', role: 'status', text: testNote };
    }
    if (listLoaded && models.length === 0) {
      return {
        source: 'list',
        role: 'status',
        text: '服务没有提供模型列表，可以手动输入模型名称。',
      };
    }
    return null;
  }, [notice, value, listError, testNote, listLoaded, models.length]);

  return <Field label={label} error={error} hint={settings || roleLayout ? undefined : hint ?? '没有候选时，也可以手动输入模型名称后测试和保存。'}>
    <div className={roleLayout ? 'config-role-model-picker' : settings ? 'config-service-model-picker' : undefined}>
      <EditableCombobox
        className="nd-model-picker"
        value={value}
        onChange={onChange}
        disabled={disabled}
        filterOptions={filterModelNames}
        listLabel="模型候选"
        options={textCandidates(saved, presets ?? models, capabilities)}
        placeholder={presets ? '选择预置或手填' : '选择或手填型号'}
      />
      <div className="config-actions">
        {presets ? <span className="config-muted">预置模型</span> :
          <Button size="sm" disabled={disabled || listBusy || testBusy} onClick={onRefresh}>{listBusy ? '正在读取…' : settings || roleLayout ? '获取可用型号' : '读取模型列表'}</Button>}
        {roleLayout !== 'service' && <Button size="sm" busy={testBusy} disabled={disabled || testDisabled || listBusy} onClick={onTest}>{testBusy ? '正在测试…' : roleLayout ? '测试' : '测试连接'}</Button>}
      </div>
    </div>
    <ProbeFeedback busy={roleLayout !== 'service' && testBusy} notice={activeNotice} className="config-role-model-note"
      reserveSpace={!!roleLayout} testAnnouncedExternally={!!roleLayout}/>
  </Field>;
}
