"use strict";

const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const name = document.getElementById("name");
  const action = document.getElementById("action");
  const hint = document.getElementById("hint");
  ipcRenderer.on("pc:activity", (_event, state) => {
    name.textContent = state.name;
    action.textContent = state.action;
    hint.textContent = state.shortcut ? "Ctrl + Alt + F12" : "快捷键不可用";
  });
  document.getElementById("stop").addEventListener("click", () => ipcRenderer.send("pc:stop"));
});
