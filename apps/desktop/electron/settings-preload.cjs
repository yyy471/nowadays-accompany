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
    desktopInfo: () => ipcRenderer.invoke("desk:desktop-info"),
    openBackendLogs: () => ipcRenderer.invoke("desk:open-backend-logs"),
    setShareNotifications: enabled => ipcRenderer.send("desk:share-enabled", enabled === true),
    notifyShare: ({ source, roleId, windowId, messageId, channel, displayName }) =>
      ipcRenderer.send("desk:share", { source, roleId, windowId, messageId, channel, displayName }),
    onOpenShare: callback => {
      const open = (_event, target) => callback(target);
      ipcRenderer.on("desk:open-share", open);
      return () => ipcRenderer.removeListener("desk:open-share", open);
    },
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
    chooseEngineeringProgram: () => ipcRenderer.invoke("settings:choose-engineering-program"),
    chooseRoleExportDirectory: () => ipcRenderer.invoke("settings:choose-transfer-export-directory"),
    // 拖放只接受操作系统提供的 File。永远不从文本、URI 或可伪造的相对路径取本机路径。
    importSource: (kind, dropped) => {
      if (dropped === undefined) return ipcRenderer.invoke("settings:import-source", kind);
      if (!Array.isArray(dropped) || !dropped.length) return Promise.resolve(null);
      const paths = dropped.map(file => {
        const source = webUtils.getPathForFile(file);
        const name = source.split(process.platform === "win32" ? /[\\/]/ : /\//).at(-1);
        return source && name && name === file.name ? source : null;
      });
      if (paths.includes(null)) return Promise.resolve({ error: "请从本机拖入文件或文件夹。" });
      return ipcRenderer.invoke("settings:import-source", kind, paths);
    },
    openRoleWorkspace: roleId => ipcRenderer.invoke("desk:open-role-workspace", roleId),
    pcAssistant: (roleId, action, revision) => ipcRenderer.invoke("desk:pc-assistant", roleId, action, revision)
  });
}
