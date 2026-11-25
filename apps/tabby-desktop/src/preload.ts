import { contextBridge, ipcRenderer } from 'electron';

// Restrict desktop setup bridge strictly to packaged local file:// setup page (never exposed to remote web origins)
if (window.location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('tabbyDesktop', {
    getConfig: () => ipcRenderer.invoke('desktop:get-config'),
    saveAndConnect: (cfg: {
      remoteUrl: string;
      lanUrl?: string;
      minimizeToTray: boolean;
      startOnLogin: boolean;
    }) => ipcRenderer.invoke('desktop:save-connect', cfg),
    testUrl: (url: string) => ipcRenderer.invoke('desktop:test-url', url),
  });
}
