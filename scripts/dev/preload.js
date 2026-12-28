const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('devResult', (json) => ipcRenderer.send('dev-result', json));
