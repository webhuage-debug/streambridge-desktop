'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('streamBridge', {
  chooseKey: () => ipcRenderer.invoke('streambridge:choose-key'),
  connect: input => ipcRenderer.invoke('streambridge:connect', input),
  trust: challenge => ipcRenderer.invoke('streambridge:trust', challenge),
  cancelTrust: () => ipcRenderer.invoke('streambridge:cancel-trust'),
  login: input => ipcRenderer.invoke('streambridge:login', input),
  snapshot: () => ipcRenderer.invoke('streambridge:snapshot'),
  disconnect: () => ipcRenderer.invoke('streambridge:disconnect'),
  onClosed(callback) {
    ipcRenderer.on('streambridge:closed', () => callback());
  }
});
