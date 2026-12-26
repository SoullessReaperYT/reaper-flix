const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('reaperFlix', {
  installFfmpeg: () => ipcRenderer.invoke('installFfmpeg'),
  state: () => ipcRenderer.invoke('state'),
  segmentConcurrency: (value) => ipcRenderer.invoke('segmentConcurrency', value),
  fastSave: (value) => ipcRenderer.invoke('fastSave', value),
  scan: (url) => ipcRenderer.invoke('scan', url),
  folder: () => ipcRenderer.invoke('folder'),
  download: (url) => ipcRenderer.invoke('download', url),
  search: (query, category, requestId) => ipcRenderer.invoke('search', query, category, requestId),
  searchUpdates: (callback) => ipcRenderer.on('search-results', (_event, requestId, items) => callback(requestId, items)),
  seasons: (id) => ipcRenderer.invoke('seasons', id),
  episodes: (id, season) => ipcRenderer.invoke('episodes', id, season),
  saveTitle: (id, season, episode) => ipcRenderer.invoke('saveTitle', id, season, episode),
  saveEpisodes: (id, selections) => ipcRenderer.invoke('saveEpisodes', id, selections),
  transfer: (id, action) => ipcRenderer.invoke('transfer', id, action),
  previewFragment: (id, key, offset) => ipcRenderer.invoke('previewFragment', id, key, offset),
  library: () => ipcRenderer.invoke('library'),
  remember: (id, position, duration) => ipcRenderer.invoke('remember', id, position, duration),
  flushPlayback: (id, position, duration) => ipcRenderer.sendSync('flush-playback', id, position, duration),
  titleDetails: (id, season, episode) => ipcRenderer.invoke('titleDetails', id, season, episode),
  subscribe: (callback) => ipcRenderer.on('snapshot', (_event, state) => callback(state)),
});
