type DeskShareTarget = { roleId: string; windowId: string; messageId: string; channel: 'phone' | 'scene' };
type DeskIntent = { id: number; action: 'hide' | 'quit' | 'cancel' };
type ImportKind = 'role' | 'worldbooks' | 'presets' | 'outfits' | 'skill';
type ImportSourceResult = { directory?: string; path?: string; files?: { name: string; relative?: string; data: Uint8Array<ArrayBuffer> }[]; error?: string };
interface Window {
  nowadaysDesk?: {
    isPackaged: boolean;
    setWindowTheme(preset: 'daylight' | 'nightwave', color: string): void;
    boot(): Promise<{ ok: true; skipRolePicker: boolean; isPackaged?: boolean } | { ok: false; reason: string; canOpenLogs: boolean }>;
    desktopInfo(): Promise<{ version: string; canOpenLogs: boolean }>;
    openBackendLogs(): Promise<{ ok: true } | { ok: false; message: string }>;
    setShareNotifications(enabled: boolean): void;
    notifyShare(share: DeskShareTarget & { source: 'autonomy_share'; displayName?: string }): void;
    onOpenShare(callback: (target: DeskShareTarget) => void): () => void;
    onIntent(callback: (request: DeskIntent) => void): () => void;
    waiting(id: number): void;
    reply(id: number, accepted: boolean): void;
    importSource?: (kind: ImportKind, dropped?: File[]) => Promise<ImportSourceResult | null>;
    chooseEngineeringProgram?: () => Promise<string | null>;
    chooseRoleExportDirectory?: () => Promise<string | null>;
    openRoleWorkspace?: (roleId: string) => Promise<{ ok: true } | { ok: false; message: string }> };
}
