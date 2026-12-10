type DeskIntent = { id: number; action: 'hide' | 'quit' | 'cancel' };
interface Window {
  nowadaysDesk?: {
    isPackaged: boolean;
    setWindowTheme(preset: 'daylight' | 'nightwave', color: string): void;
    boot(): Promise<{ ok: true; skipRolePicker: boolean; isPackaged?: boolean } | { ok: false; reason: string; canOpenLogs: boolean }>;
    openBackendLogs(): Promise<{ ok: true } | { ok: false; message: string }>;
    onIntent(callback: (request: DeskIntent) => void): () => void;
    waiting(id: number): void;
    reply(id: number, accepted: boolean): void;
    chooseSkillDirectory: () => Promise<string | null>;
    chooseRoleExportDirectory?: () => Promise<string | null>;
    chooseRoleImportFile?: (formats?: boolean | "worldbooks") => Promise<string | null>;
    chooseRoleImportDirectory?: () => Promise<string | null>;
    outfitImportDirectory?: (file: File, relativePath: string) => string | null;
    openRoleWorkspace?: (roleId: string) => Promise<{ ok: true } | { ok: false; message: string }> };
}
