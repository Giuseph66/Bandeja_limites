const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bandeja", {
  onState(callback) {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("usage:state", listener);
    return () => ipcRenderer.removeListener("usage:state", listener);
  },
  refresh: () => ipcRenderer.invoke("usage:refresh"),
  openApi: () => ipcRenderer.invoke("api:open"),
  hide: () => ipcRenderer.send("popover:hide"),
  resize: (height, width) => ipcRenderer.send("popover:resize", height, width),
  onMotion: (callback) => ipcRenderer.on("popover:motion", (_event, direction) => callback(direction)),
  quit: () => ipcRenderer.send("app:quit"),
  accounts: {
    list: () => ipcRenderer.invoke("accounts:list"),
    switch: (id, options) => ipcRenderer.invoke("accounts:switch", id, options),
    dismissTakeover: () => ipcRenderer.invoke("accounts:dismiss-takeover"),
    add: () => ipcRenderer.invoke("accounts:add"),
    remove: (id) => ipcRenderer.invoke("accounts:remove", id),
    rename: (id, label) => ipcRenderer.invoke("accounts:rename", id, label),
    capture: () => ipcRenderer.invoke("accounts:capture"),
  },
});
