// Minimal Electron mock for Jest tests running in jsdom.
module.exports = {
  app: { whenReady: () => Promise.resolve(), on: () => {}, quit: () => {} },
  BrowserWindow: class {
    loadFile() {}
    loadURL() {}
    on() {}
    webContents = { openDevTools: () => {} };
    static getAllWindows() { return []; }
  },
  ipcMain: { on: () => {} },
  ipcRenderer: {
    sendSync: () => null,
    invoke: () => Promise.resolve(),
    on: () => {},
    removeListener: () => {},
  },
  contextBridge: { exposeInMainWorld: () => {} },
};
