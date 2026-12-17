const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('tunnelShare', {
  initialFile: () => ipcRenderer.invoke('initial-file'),
  chooseFile: () => ipcRenderer.invoke('choose-file'),
  inspect: (path) => ipcRenderer.invoke('inspect', path),
  pathForFile: (file) => webUtils.getPathForFile(file),
  share: (options) => ipcRenderer.invoke('share', options),
  receive: (options) => ipcRenderer.invoke('receive', options),
  diagnostics: () => ipcRenderer.invoke('diagnostics'),
  stop: () => ipcRenderer.invoke('stop'),
  copy: (text) => ipcRenderer.invoke('copy', text),
  generatePassword: () => ipcRenderer.invoke('generate-password'),
  config: () => ipcRenderer.invoke('config'),
  onEvent: (callback) => ipcRenderer.on('event', (event, payload) => callback(payload)),
  onOpenFile: (callback) => ipcRenderer.on('open-file', (event, file) => callback(file)),
})
