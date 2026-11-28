/**
 * sync-ipc.js
 * IPC handlers for cross-device sync (sync:* channels) and the background reconcile loop.
 * Settings I/O is passed in from electron-main.js. The Syncthing API key stays in the main process.
 */

import { ipcMain, app, shell } from 'electron';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import crypto from 'crypto';
import { getWorkspaceConfig } from '../../services/paper-service.js';
import * as syncService from '../../services/sync-service.js';
import * as syncthing from '../../services/syncthing.js';

const LOOP_MS = 30_000;

let settingsIO = null;
let lastReconcile = null;
let running = null; // in-flight reconcile promise (one at a time)

async function connection() {
  const s = await settingsIO.read();
  const detected = await syncthing.detectLocalSyncthing().catch(() => null);
  const url = s.syncthingUrl || detected?.url || 'http://127.0.0.1:8384';
  const apiKey = s.syncthingApiKey || detected?.apiKey || '';
  return { settings: s, url, apiKey, detected, api: syncthing.createClient({ url, apiKey }) };
}

async function deviceIdentity() {
  const s = await settingsIO.read();
  if (!s.rieDeviceId) {
    s.rieDeviceId = crypto.randomUUID();
    await settingsIO.write(s);
  }
  return { deviceId: s.rieDeviceId, deviceName: s.syncDeviceName || os.hostname() };
}

/** Run one reconcile pass. Concurrent callers share the same pass. */
async function runReconcile() {
  const s = await settingsIO.read();
  if (!s.syncFolder) return null;
  if (!running) {
    running = (async () => {
      try {
        const { deviceId, deviceName } = await deviceIdentity();
        lastReconcile = await syncService.reconcile({ root: s.syncFolder, deviceId, deviceName });
      } catch (err) {
        // DB down or folder missing: report, keep previous data untouched, retry next tick.
        lastReconcile = { at: new Date().toISOString(), applied: null, peers: [], errors: [{ file: '-', error: err.message }] };
      } finally {
        running = null;
      }
      return lastReconcile;
    })();
  }
  return running;
}

function validateFolder(folder) {
  if (typeof folder !== 'string' || !folder.trim()) throw new Error('Choose a sync folder.');
  const resolved = path.resolve(folder.trim());
  if (!path.isAbsolute(folder.trim())) throw new Error('The sync folder must be an absolute path.');
  if (path.parse(resolved).root === resolved) throw new Error('Do not use a drive root as the sync folder.');
  const appDir = path.resolve(app.getAppPath());
  const rel = path.relative(resolved, appDir);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error('The sync folder must not contain the RIE application files. Choose a separate folder.');
  }
  return resolved;
}

async function getStatus() {
  const { settings, url, apiKey, detected, api } = await connection();
  const { deviceId, deviceName } = await deviceIdentity();
  const result = {
    configured: !!settings.syncFolder,
    folder: settings.syncFolder || '',
    workspaceRoot: getWorkspaceConfig().workspaceRoot,
    deviceName,
    rieDeviceId: deviceId,
    syncthingUrl: url,
    hasApiKey: !!apiKey,
    apiKeySource: settings.syncthingApiKey ? 'settings' : (detected?.apiKey ? 'detected' : 'none'),
    syncthing: { reachable: false, error: null },
    lastReconcile,
    conflicts: settings.syncFolder ? await syncService.listConflicts(settings.syncFolder) : [],
  };
  if (!apiKey) {
    result.syncthing.error = 'No Syncthing API key found. Install and start Syncthing, or paste the key from the Syncthing web UI (Actions > Settings > GUI).';
    return result;
  }
  try {
    result.syncthing = { reachable: true, error: null, ...(await syncthing.getStatus(api)) };
  } catch (err) {
    result.syncthing = { reachable: false, running: err.code !== 'UNREACHABLE', error: err.message };
  }
  return result;
}

export function registerSyncIpcHandlers({ readSettings, writeSettings }) {
  settingsIO = { read: readSettings, write: writeSettings };

  ipcMain.handle('sync:getStatus', () => getStatus());

  ipcMain.handle('sync:configure', async (_e, payload = {}) => {
    const folder = validateFolder(payload.folder);
    const oldRoot = getWorkspaceConfig().workspaceRoot;
    await fs.mkdir(folder, { recursive: true });
    const { copied } = await syncService.prepareWorkspace(folder, oldRoot);

    const s = await readSettings();
    s.syncFolder = folder;
    if (typeof payload.syncthingUrl === 'string') {
      const u = payload.syncthingUrl.trim();
      if (u && !/^https?:\/\/[^\s]+$/i.test(u)) throw new Error('Syncthing URL must start with http:// or https://');
      s.syncthingUrl = u;
    }
    if (typeof payload.syncthingApiKey === 'string' && payload.syncthingApiKey.trim()) {
      s.syncthingApiKey = payload.syncthingApiKey.trim(); // empty input keeps the stored key
    }
    if (typeof payload.deviceName === 'string') s.syncDeviceName = payload.deviceName.trim().slice(0, 100);
    await writeSettings(s);
    process.env.WORKSPACE_ROOT = folder;

    let syncthingError = null;
    try {
      const { api } = await connection();
      await syncthing.ensureFolder(api, folder);
    } catch (err) {
      syncthingError = err.message; // local workspace still works; status view shows the problem
    }
    await runReconcile();
    return { copied: copied.length, syncthingError, status: await getStatus() };
  });

  ipcMain.handle('sync:addDevice', async (_e, payload = {}) => {
    const { api } = await connection();
    const id = await syncthing.addDevice(api, payload.deviceId, payload.name);
    return { deviceID: id };
  });

  ipcMain.handle('sync:now', async () => {
    const { api } = await connection();
    const scanError = await syncthing.rescan(api).then(() => null, err => err.message);
    const result = await runReconcile();
    return { scanError, reconcile: result };
  });

  ipcMain.handle('sync:startSyncthing', async () => {
    const s = await readSettings();
    const exe = await syncthing.startSyncthing(s.syncthingPath || null);
    return { started: exe };
  });

  ipcMain.handle('sync:openWebUI', async () => {
    const { url } = await connection();
    if (!/^https?:\/\//i.test(url)) throw new Error('Invalid Syncthing URL');
    await shell.openExternal(url);
  });

  // Background loop: pick up peer manifests and publish local changes.
  runReconcile();
  setInterval(() => { runReconcile(); }, LOOP_MS).unref();
}
