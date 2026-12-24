'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const calls = ['ready', 'classify', 'pick-files', 'pick-folder', 'suggest-dest', 'suggest-output', 'free-space', 'list', 'analyze', 'extract', 'test', 'compress', 'report', 'save-report', 'reveal', 'open-folder', 'check-update', 'download-update', 'install-update', 'open-releases'];
const api = {};
for (const c of calls) {
  api[c.replace(/-(\w)/g, (_, x) => x.toUpperCase())] = async (...args) => {
    const r = await ipcRenderer.invoke(c, ...args);
    if (r.ok) return r.value;
    // 코드(CANCELLED 등)는 메시지로만 넘길 수 있어 접두어로 전달
    throw new Error(r.code === 'CANCELLED' ? 'CANCELLED' : r.error);
  };
}
for (const ev of ['progress', 'ask-password', 'open-files']) {
  api['on' + ev.replace(/(^|-)(\w)/g, (_, _d, x) => x.toUpperCase())] = (fn) => ipcRenderer.on(ev, (_e, v) => fn(v));
}
api.cancel = () => ipcRenderer.send('cancel');
api.password = (v) => ipcRenderer.send('password', v);
api.pathOf = (file) => webUtils.getPathForFile(file);
contextBridge.exposeInMainWorld('dalcoms', api);
