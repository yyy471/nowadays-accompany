export type ExportModule = { key: string; label: string; defaultSelected: boolean };

export type ModuleExportPreview = { previewId: string; paths: string[]; emptyModules: string[]; notices?: string[] };

export function exportDirectoryTree(paths: string[]) {
  const root: ExportDirectory = new Map();
  for (const path of paths) {
    const parts = path.split('/');
    const file = parts.pop()!;
    let directory = root;
    for (const name of parts) {
      let child = directory.get(name);
      if (!child) {
        child = new Map();
        directory.set(name, child);
      }
      directory = child;
    }
    directory.set(file, null);
  }
  return root;
}

export type ExportDirectory = Map<string, ExportDirectory | null>;
