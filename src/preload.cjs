'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('streamBridge', {
  appVersion: () => ipcRenderer.invoke('streambridge:app-version'),
  openVpsRecommendations: () => ipcRenderer.invoke('streambridge:open-vps-recommendations'),
  preferences: value => ipcRenderer.invoke('streambridge:preferences', value),
  resetLocalData: () => ipcRenderer.invoke('streambridge:reset-local-data', true),
  closePreference: value => ipcRenderer.invoke('streambridge:close-preference', value),
  chooseClose: value => ipcRenderer.invoke('streambridge:close-choice', value),
  onCloseOptions(callback) {
    ipcRenderer.on('streambridge:close-options', (_event, options) => callback(options));
  },
  checkUpdate: () => ipcRenderer.invoke('streambridge:check-update'),
  openUpdateReleases: () => ipcRenderer.invoke('streambridge:open-update-releases'),
  downloadUpdate: tag => ipcRenderer.invoke('streambridge:download-update', tag),
  installUpdate: tag => ipcRenderer.invoke('streambridge:install-update', tag),
  onUpdateProgress(callback) {
    ipcRenderer.on('streambridge:update-progress', (_event, progress) => callback(progress));
  },
  savedVps: () => ipcRenderer.invoke('streambridge:saved-vps'),
  restoreLogin: id => ipcRenderer.invoke('streambridge:restore-login', id),
  forgetLogin: id => ipcRenderer.invoke('streambridge:forget-login', id),
  pickVideo: () => ipcRenderer.invoke('streambridge:pick-video'),
  upload: () => ipcRenderer.invoke('streambridge:upload'),
  addTask: input => ipcRenderer.invoke('streambridge:add-task', input),
  addTarget: input => ipcRenderer.invoke('streambridge:add-target', input),
  deleteMedia: input => ipcRenderer.invoke('streambridge:delete-media', input),
  control: input => ipcRenderer.invoke('streambridge:control', input),
  onProgress(callback) {
    ipcRenderer.on('streambridge:progress', (_event, percent) => callback(percent));
  },
  clientLogs: () => ipcRenderer.invoke('streambridge:client-logs'),
  onClientLogChanged(callback) {
    ipcRenderer.on('streambridge:client-log-changed', () => callback());
  },
  chooseKey: () => ipcRenderer.invoke('streambridge:choose-key'),
  connect: input => ipcRenderer.invoke('streambridge:connect', input),
  trust: input => ipcRenderer.invoke('streambridge:trust', input),
  cancelTrust: () => ipcRenderer.invoke('streambridge:cancel-trust'),
  login: input => ipcRenderer.invoke('streambridge:login', input),
  health: () => ipcRenderer.invoke('streambridge:health'),
  deployment: input => ipcRenderer.invoke('streambridge:deployment', input),
  rehearse: () => ipcRenderer.invoke('streambridge:rehearse', {}),
  account: input => ipcRenderer.invoke('streambridge:account', input),
  snapshot: filter => ipcRenderer.invoke('streambridge:snapshot', filter),
  disconnect: () => ipcRenderer.invoke('streambridge:disconnect'),
  onClosed(callback) {
    ipcRenderer.on('streambridge:closed', (_event, detail) => callback(detail));
  }
});
