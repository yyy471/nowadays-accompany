import { Switch } from '../../ui/switch';

export function ShellSetting({ allowShell, disabled, save }: {
  allowShell?: boolean; disabled: boolean; save: (patch: { allowShell: boolean }) => void;
}) {
  return <section className="nd-usage-section" aria-label="本机 Shell 权限">
    <Switch label="允许内置执行器使用完整本机 Shell（高风险）" checked={allowShell ?? false} disabled={disabled}
      aria-describedby="engineering-shell-caption" onCheckedChange={value => save({ allowShell: value })}/>
    <p id="engineering-shell-caption" className="nd-usage-caption">仅内置执行器生效，外部 CLI 不开放。开启后可访问和修改本机文件并执行系统命令；关闭时仍可读写草稿并运行受控检查。变更仅影响新任务。</p>
  </section>;
}
