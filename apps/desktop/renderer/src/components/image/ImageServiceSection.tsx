import { MediaServiceStart } from '../config/MediaSheet';
import { ModelDirectory } from '../config/ModelDirectory';
import { WorkflowPicker } from './WorkflowPicker';
import { Button, Field, Input, Select, Switch } from '../../ui';
import type { ImageForm } from '../../image-config';
import { T25, T33, T34 } from '../config/config-texts';
import type { ProbeNotice } from '../model/model-picker';
import { ImageModelPicker } from './ImageModelPicker';

export interface ServiceItem {
  serviceId: string;
  name: string;
  enabled: boolean;
  updatedAt?: string;
  choices?: Array<{ modelName: string; referenceLimit: number }>;
  config: {
    protocol?: 'comfyui' | 'openai-images';
    baseUrl: string;
    modelName?: string;
    credentialRef?: string;
    timeoutMs?: number;
  };
  credential: {
    status: string;
    reference?: string | null;
    resolvable?: boolean;
  };
}

type Props = {
  form: ImageForm;
  services: ServiceItem[];
  busy: boolean;
  fieldError: (field: string) => string | undefined;
  missingSelectedService: boolean;
  disabledSelectedService: boolean;
  hasAvailableService: boolean;
  selectedService: ServiceItem | undefined;
  onOpenImageSettings?: (target?: { serviceId?: string; createNew?: boolean }) => void;
  onSelectService: (serviceId: string) => void;
  onPatch: (next: Partial<ImageForm>) => void;
  onWorkflowFile: (file: File) => void;
  models: readonly string[];
  listBusy: boolean;
  testBusy: boolean;
  notice: ProbeNotice | null | undefined;
  onRefreshModels: () => void;
  onTestModel: () => void;
  probeDisabled: boolean;
};

/** 服务纸笺分组：服务选择、生成方式、工作流与模型探测字段保持原有行为。 */
export function ImageServiceSection({
  form,
  services,
  busy,
  fieldError,
  missingSelectedService,
  disabledSelectedService,
  hasAvailableService,
  selectedService,
  onOpenImageSettings,
  onSelectService,
  onPatch,
  onWorkflowFile,
  models,
  listBusy,
  testBusy,
  notice,
  onRefreshModels,
  onTestModel,
  probeDisabled,
}: Props) {
  const saved = selectedService?.choices;
  // 本地工作流的 model_path 也可能是服务端目录。保留读取、探测与路径输入，能力仍在全局按完整路径设置。
  const cloud = selectedService?.config.protocol === 'openai-images';
  const names = saved?.map(row => row.modelName) ?? [];
  const capacity = saved?.find(row => row.modelName === form.modelPath)?.referenceLimit ?? 0;
  if (!hasAvailableService) return <MediaServiceStart kind="生图" services={services} missing={missingSelectedService} onOpen={onOpenImageSettings}/>;
  return <>
    <Field label="生图服务" hint={cloud ? "在生图服务的「默认模型」中管理可选型号。" : "选择服务后可读取工作流或使用内置模板。"} error={fieldError('serviceId')}>
      <div className="nd-image-service-row">
        <Select truncateLabel value={form.serviceId} disabled={busy} onChange={event => onSelectService(event.target.value)}>
          {services.length === 0 && <option value="">还没有生图服务</option>}
          {services.length > 0 && form.serviceId === '' && <option value="">请选择生图服务</option>}
          {missingSelectedService && <option value={form.serviceId} disabled>{T34.option}</option>}
          {services.map(service => <option key={service.serviceId} value={service.serviceId} disabled={!service.enabled}>
            {service.name}{service.enabled ? '' : T33.optionSuffix}
          </option>)}
        </Select>
        {onOpenImageSettings && <Button
          variant="ghost"
          size="sm"
          onClick={() => onOpenImageSettings(selectedService ? { serviceId: selectedService.serviceId } : undefined)}
        >
          {disabledSelectedService && selectedService ? `去启用「${selectedService.name}」` : T25.manage}
        </Button>}
      </div>
      {missingSelectedService && <p role="alert" className="nd-appearance-hint nd-image-warn">当前所选生图服务已不存在，请重新选择或前往设置新建。</p>}
      {disabledSelectedService && <p role="alert" className="nd-appearance-hint nd-image-warn">{T33.selectedNote}</p>}
    </Field>

    <Switch label="使用共用画面导演" disabled={busy} checked={!!form.useVisualDirector}
      onCheckedChange={value => onPatch({ useVisualDirector: value })}/>
    {form.useVisualDirector && <ModelDirectory target="companion" disabled={busy} />}
    {selectedService?.enabled && selectedService.config.protocol !== 'openai-images' && <>
    <Field label="生成方式"><Select value={form.modelType} disabled={busy} onChange={e => onPatch({ modelType: e.target.value as ImageForm['modelType'] })}>
      <option value="text2img">文生图</option><option value="img2img">图生图</option>
    </Select></Field>
    {form.modelType === 'img2img' && !capacity &&
      <p role="status" className="nd-appearance-hint">此型号未开启参考图。请在生图服务的「默认模型 → 管理可选型号」中设置，否则只使用可用的文生图工作流。</p>}
    {selectedService && <WorkflowPicker key={JSON.stringify([form.serviceId, selectedService.config.baseUrl, selectedService.updatedAt])} form={form} busy={busy || !selectedService.enabled} onPatch={onPatch} error={fieldError('workflow')}/>}
    {!form.workflows && form.workflow && <>
    <Field label="ComfyUI 工作流" error={fieldError('workflow')} hint={form.workflow ? '可以另选一个 API 格式的 JSON 文件来替换当前工作流。' :
      form.modelType === 'img2img' ? '请导入 API 格式的 JSON 文件，并让选定的图片输出连接到一个 LoadImage 参考图节点。' : '当前使用内置的 MOSS-Image 工作流。'}>
      <Input type="file" accept=".json,application/json" disabled={busy} onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (file) onWorkflowFile(file);
      }}/>
    </Field>
    {form.workflow && <><Field label="输出节点 ID" hint="留空使用首个 SaveImage。">
      <Input value={form.outputNodeId ?? ''} disabled={busy} onChange={e => onPatch({ outputNodeId: e.target.value.trim() || null })}/></Field>
      <Button size="sm" disabled={busy} onClick={() => onPatch({ workflow: null, outputNodeId: null })}>清除工作流</Button></>}
    </>}
    </>}
    {selectedService?.enabled && <ImageModelPicker
      workflowOnly={!!form.workflows && !Object.values(form.workflows).some(slot => slot?.mapping.modelPath)}
      label={selectedService?.config.protocol === "openai-images" ? "云端生图型号" : "模型名称或目录"}
      testAnnouncedExternally
      hint={capacity ? '最多参考 ' + capacity + ' 张已授权图片，工作流可能进一步限制。' : '仅文生图。可在生图服务的「默认模型 → 管理可选型号」中更改。'}
      value={form.modelPath}
      onChange={value => onPatch({ modelPath: value })}
      savedOnly={cloud}
      models={cloud ? names : [...new Set([...models, ...names.filter(name => name !== selectedService?.config.modelName)])]}
      listBusy={listBusy}
      testBusy={testBusy}
      notice={notice}
      onRefresh={onRefreshModels}
      onTest={onTestModel}
      probeDisabled={probeDisabled}
      disabled={busy}
      error={fieldError('modelPath')}
    />}
  </>;
}
