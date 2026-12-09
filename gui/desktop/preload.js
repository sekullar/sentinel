// Ana pencere: arayüze yalnız dar bir API açılır (arayüz uzak içerik gibi davranır, Node'a erişmez).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sentinelDesktop", {
  platform: process.platform,
  openPanel: () => ipcRenderer.send("panel:open"),
  // yalnız yükleme ekranı kullanır
  onLoadingStatus: (cb) => ipcRenderer.on("loading:status", (_e, list) => cb(list)),
  // global uyandırma kısayolu ve durum senkronizasyonu
  getWakeShortcut: () => ipcRenderer.invoke("wake:get-shortcut"),
  setWakeShortcut: (accelerator) =>
    ipcRenderer.invoke("wake:set-shortcut", typeof accelerator === "string" ? accelerator : ""),
  onWakeToggle: (cb) => {
    if (typeof cb !== "function") return () => {};
    const listener = () => cb();
    ipcRenderer.on("wake:toggle", listener);
    return () => ipcRenderer.removeListener("wake:toggle", listener);
  },
  reportWakeState: (on) => ipcRenderer.send("wake:state", Boolean(on)),
});
