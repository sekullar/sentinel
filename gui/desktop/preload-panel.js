// Bağlantılar paneli: servis durumu, günlük, başlat/durdur ve bağlantı (QR) kartları.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("panelApi", {
  services: () => ipcRenderer.invoke("services:list"),
  logs: (id) => ipcRenderer.invoke("services:logs", id),
  action: (id, action) => ipcRenderer.invoke("services:action", id, action),
  connectors: () => ipcRenderer.invoke("connectors:list"),
  onUpdate: (cb) => ipcRenderer.on("services:update", (_e, snap) => cb(snap)),
  onLog: (cb) => ipcRenderer.on("services:log", (_e, entry) => cb(entry)),
});
