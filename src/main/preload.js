'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  pickVideos: () => ipcRenderer.invoke('pick-videos'),
  pickMusic: () => ipcRenderer.invoke('pick-music'),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  defaultOutDir: () => ipcRenderer.invoke('default-out-dir'),
  isVideo: (file) => ipcRenderer.invoke('is-video', file),
  prepareVideo: (args) => ipcRenderer.invoke('prepare-video', args),
  loadMusic: (file) => ipcRenderer.invoke('load-music', file),
  exportJob: (job) => ipcRenderer.invoke('export', job),
  cancelExport: (jobId) => ipcRenderer.invoke('cancel-export', jobId),
  showInFolder: (file) => ipcRenderer.invoke('show-in-folder', file),
  openFolder: (dir) => ipcRenderer.invoke('open-folder', dir),
  pathForFile: (file) => webUtils.getPathForFile(file),
  mediaUrl: (file) => 'app://app/__media/' + encodeURIComponent(file),
  onProgress: (fn) => ipcRenderer.on('progress', (_e, payload) => fn(payload)),
});
