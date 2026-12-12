import { Switch } from '../../ui/switch';

export function ShellSetting({ allowShell, disabled, save }: {
  allowShell?: boolean; disabled: boolean; save: (patch: { allowShell: boolean }) => void;
}) {
  return <section className="nd-usage-section" aria-label="本机 Shell 权限">
    <Switch label="允许后台工程使用完整本机 Shell（高风险）" title="Pi 工程代理" checked={allowShell ?? false} disabled={disabled}
      aria-describedby="engineering-shell-caption" onCheckedChange={value => save({ allowShell: value })}/>
    <p id="engineering-shell-caption" className="nd-usage-caption" title="Pi 工程代理">此开关仅适用于内置执行器。外部 CLI 不开放原生 Shell。关闭时仍可读写草稿目录并运行受控的 draft_test。开启后，内置执行器获得当前账户权限的本机 Shell，可访问个人文件、修改文件与运行系统命令。变更仅影响新工程。</p>
  </section>;
}
