import { contextBridge, ipcRenderer } from 'electron';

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
