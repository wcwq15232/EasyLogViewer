const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  getInfo: () => ipcRenderer.invoke('app:get-info'),
  openUlogDialog: () => ipcRenderer.invoke('dialog:open-ulog'),
  openDataDir: () => ipcRenderer.invoke('app:open-data-dir'),
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  onMaximized: (cb) => ipcRenderer.on('window:maximized', (_, val) => cb(val)),
  getPathForFile: (file) => (webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : file.path),
});
