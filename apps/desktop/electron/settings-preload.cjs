"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");
if (process.isMainFrame && location.href === "desk://bundle/index.html") {
  let listener;
  ipcRenderer.on("desk:intent-request", (_event, request) => {
    if (listener) listener(request);
    else ipcRenderer.send("desk:intent-reply", request.id, true); // 封面阶段尚无编辑器。
  });
  contextBridge.exposeInMainWorld("nowadaysDesk", {
    isPackaged: process.argv.includes("--nowadays-packaged=1"),
    setWindowTheme: (preset, color) => ipcRenderer.send("desk:window-theme", preset, color),
    boot: () => ipcRenderer.invoke("desk:boot"),
    openBackendLogs: () => ipcRenderer.invoke("desk:open-backend-logs"),
    onIntent: callback => {
      listener = callback;
      const cancel = (_event, id) => callback({ id, action: "cancel" });
      ipcRenderer.on("desk:intent-cancel", cancel);
      return () => {
        if (listener === callback) listener = undefined;
        ipcRenderer.removeListener("desk:intent-cancel", cancel);
      };
    },
    waiting: id => ipcRenderer.send("desk:intent-waiting", id),
    reply: (id, accepted) => ipcRenderer.send("desk:intent-reply", id, accepted),
    chooseSkillDirectory: () => ipcRenderer.invoke("settings:choose-skill-directory"),
    chooseRoleExportDirectory: () => ipcRenderer.invoke("settings:choose-transfer-export-directory"),
    chooseRoleImportFile: formats => ipcRenderer.invoke("settings:choose-transfer-import-file", formats === "worldbooks" ? formats : formats === true),
    chooseRoleImportDirectory: () => ipcRenderer.invoke("settings:choose-transfer-import-directory"),
    outfitImportDirectory: (file, relativePath) => {
      const relative = typeof relativePath === "string" ? relativePath.split("/") : [];
      if (relative.length !== 2 || !["manifest.json", "outfit.json"].includes(relative[1])) return null;
      const source = webUtils.getPathForFile(file);
      const separator = process.platform === "win32" ? /[\\/]/ : /\//;
      const pathParts = source.split(separator);
      if (pathParts.at(-2) !== relative[0] || pathParts.at(-1) !== relative[1]) return null;
      return source.slice(0, -relative[1].length - 1);
    },
    openRoleWorkspace: roleId => ipcRenderer.invoke("desk:open-role-workspace", roleId)
  });
}
