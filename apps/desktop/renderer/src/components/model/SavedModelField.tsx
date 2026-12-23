import { Button, EditableCombobox, Field } from '../../ui';
import { useModelProbe } from './use-model-probe';
import { textCandidates } from './model-catalog';

/** 只在用户主动读取时访问已保存的服务，失败后保留手填值。 */
export function SavedModelField({ resourceId, saved, value, onChange, disabled, error, id, maxLength = 200, label = '模型名' }: {
  saved?: readonly string[];
  resourceId: string; value: string; onChange: (name: string) => void; disabled?: boolean;
  error?: string; id?: string; maxLength?: number; label?: string;
}) {
  const catalog = useModelProbe(resourceId);
  const hint = catalog.listError || (catalog.listLoaded
    ? catalog.textModels.length ? '已读取 ' + catalog.textModels.length + ' 个候选，可选择或手填。' : '未找到文本模型，可手动填写。'
    : '');
  return <Field label={label} id={id} error={error} hint={hint}>
    <EditableCombobox value={value} onChange={onChange} disabled={disabled} maxLength={maxLength}
      options={textCandidates(saved, catalog.textModels, catalog.capabilities).filter(name => name.length <= maxLength)}
      listLabel={label + '候选'} placeholder="输入或选择模型名称" />
    <Button size="sm" disabled={!resourceId || disabled} busy={catalog.listBusy}
      onClick={() => void catalog.refresh({ kind: 'saved', resourceId })}>读取模型列表</Button>
  </Field>;
}
