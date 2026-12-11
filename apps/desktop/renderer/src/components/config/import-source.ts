/** 点击与拖放只传用途和系统提供的文件。路径识别、范围限制均在桌面壳执行。 */
export async function pickImport(kind: ImportKind, dropped?: File[]) {
  const picker = window.nowadaysDesk?.importSource;
  if (!picker) throw new Error('当前环境无法打开导入窗口。');
  const result = await picker(kind, dropped);
  if (result?.error) throw new Error(result.error);
  return result;
}

export async function pickImportPath(kind: 'worldbooks' | 'presets' | 'skill', dropped?: File[]) {
  const result = await pickImport(kind, dropped);
  return result?.directory ?? result?.path ?? null;
}
