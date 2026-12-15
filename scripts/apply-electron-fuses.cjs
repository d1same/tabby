'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

/**
 * electron-builder afterPack hook that hardens packaged Electron binaries with security fuses:
 * - Disables ELECTRON_RUN_AS_NODE, NODE_OPTIONS, and --inspect CLI debugging
 * - Enables OS-backed cookie encryption
 * - Enforces loading application code strictly from app.asar
 */
module.exports = async function applyElectronFuses(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const executableName = packager.appInfo.productFilename;
  let electronBinaryPath;

  if (electronPlatformName === 'darwin') {
    electronBinaryPath = path.join(appOutDir, `${executableName}.app`, 'Contents', 'MacOS', executableName);
  } else if (electronPlatformName === 'win32') {
    electronBinaryPath = path.join(appOutDir, `${executableName}.exe`);
  } else {
    electronBinaryPath = path.join(appOutDir, executableName);
  }

  if (!fs.existsSync(electronBinaryPath)) {
    throw new Error(`[fuses] Electron binary not found at expected path: ${electronBinaryPath}`);
  }

  await flipFuses(electronBinaryPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: electronPlatformName === 'darwin',
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });

  console.log(`[fuses] Hardened Electron fuses applied to ${path.basename(electronBinaryPath)}`);
};
