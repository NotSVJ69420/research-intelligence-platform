/**
 * Syncthing REST client (main process only — the API key never reaches the renderer).
 *
 * Reuses the user's existing Syncthing: the URL and API key come from RIE settings or,
 * when empty, from the local Syncthing config.xml. Docs: https://docs.syncthing.net/dev/rest.html
 */

import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';

export const FOLDER_ID = 'rie-library';
const DEFAULT_URL = 'http://127.0.0.1:8384';
const TIMEOUT_MS = 5000;

/** Normalize and validate a Syncthing device ID (56 base32 chars, 8 groups of 7). */
export function normalizeDeviceId(id) {
  const raw = String(id || '').toUpperCase().replace(/[\s-]/g, '');
  if (!/^[A-Z2-7]{56}$/.test(raw)) throw new Error('Invalid Syncthing device ID (expected 8 groups of 7 characters).');
  return raw.match(/.{7}/g).join('-');
}

function configCandidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [path.join(local, 'Syncthing', 'config.xml')];
  }
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'Syncthing', 'config.xml')];
  }
  const state = process.env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [path.join(state, 'syncthing', 'config.xml'), path.join(config, 'syncthing', 'config.xml')];
}

/** Read GUI address + API key from the local Syncthing config.xml, if present. */
export async function detectLocalSyncthing() {
  for (const file of configCandidates()) {
    let xml;
    try { xml = await fs.readFile(file, 'utf-8'); } catch { continue; }
    const gui = xml.match(/<gui\b([^>]*)>([\s\S]*?)<\/gui>/);
    const apiKey = gui?.[2].match(/<apikey>([^<]+)<\/apikey>/)?.[1]?.trim() || null;
    const address = gui?.[2].match(/<address>([^<]+)<\/address>/)?.[1]?.trim();
    const tls = /tls="true"/.test(gui?.[1] || '');
    const url = address ? `${tls ? 'https' : 'http'}://${address.replace(/^0\.0\.0\.0/, '127.0.0.1')}` : null;
    return { configPath: file, apiKey, url };
  }
  return null;
}

/** Build an API caller. Throws Error with .status (HTTP) or .code = 'UNREACHABLE'. */
export function createClient({ url, apiKey }) {
  const base = (url || DEFAULT_URL).replace(/\/+$/, '');
  return async function api(method, pathname, body) {
    let res;
    try {
      res = await fetch(base + pathname, {
        method,
        headers: { 'X-API-Key': apiKey || '', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const e = new Error(`Syncthing is not reachable at ${base} (${err.cause?.code || err.name}).`);
      e.code = 'UNREACHABLE';
      throw e;
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).trim();
      const e = new Error(res.status === 403 || res.status === 401
        ? 'Syncthing rejected the API key (HTTP 403). Check the key in Sync settings.'
        : `Syncthing HTTP ${res.status}: ${text || res.statusText}`);
      e.status = res.status;
      throw e;
    }
    const type = res.headers.get('content-type') || '';
    return type.includes('json') ? res.json() : res.text();
  };
}

async function getFolder(api) {
  try {
    return await api('GET', `/rest/config/folders/${FOLDER_ID}`);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

function samePath(a, b) {
  const norm = p => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** Create the shared RIE folder in Syncthing, or confirm the existing one points at folderPath. */
export async function ensureFolder(api, folderPath) {
  const { myID } = await api('GET', '/rest/system/status');
  const existing = await getFolder(api);
  if (existing) {
    if (!samePath(existing.path.replace(/^~/, os.homedir()), folderPath)) {
      throw new Error(`Syncthing folder "${FOLDER_ID}" already uses ${existing.path}. Choose that path as the RIE sync folder, or change it in the Syncthing web UI.`);
    }
    return existing;
  }
  const defaults = await api('GET', '/rest/config/defaults/folder');
  const folder = {
    ...defaults,
    id: FOLDER_ID,
    label: 'RIE Library',
    path: folderPath,
    type: 'sendreceive',
    devices: [{ deviceID: myID }],
    fsWatcherEnabled: true,
    // Keep replaced/deleted files from peers, so no sync action silently destroys data.
    versioning: { ...(defaults.versioning || {}), type: 'simple', params: { keep: '10' } },
  };
  await api('POST', '/rest/config/folders', folder);
  return folder;
}

/** Add (or accept) a peer device and share the RIE folder with it. */
export async function addDevice(api, deviceId, name) {
  const id = normalizeDeviceId(deviceId);
  const devices = await api('GET', '/rest/config/devices');
  if (!devices.some(d => d.deviceID === id)) {
    const defaults = await api('GET', '/rest/config/defaults/device');
    await api('POST', '/rest/config/devices', {
      ...defaults,
      deviceID: id,
      name: String(name || '').trim().slice(0, 100) || id.slice(0, 7),
      addresses: ['dynamic'],
    });
  }
  const folder = await getFolder(api);
  if (!folder) throw new Error('The RIE folder is not configured in Syncthing yet. Save the sync settings first.');
  if (!folder.devices.some(d => d.deviceID === id)) {
    await api('PATCH', `/rest/config/folders/${FOLDER_ID}`, { devices: [...folder.devices, { deviceID: id }] });
  }
  return id;
}

export async function rescan(api) {
  await api('POST', `/rest/db/scan?folder=${FOLDER_ID}`);
}

/** Collect everything the Sync view shows. Partial failures leave fields null. */
export async function getStatus(api) {
  const [system, version, devices, connections, folder, pending] = await Promise.all([
    api('GET', '/rest/system/status'),
    api('GET', '/rest/system/version').catch(() => null),
    api('GET', '/rest/config/devices'),
    api('GET', '/rest/system/connections').catch(() => ({ connections: {} })),
    getFolder(api),
    api('GET', '/rest/cluster/pending/devices').catch(() => ({})),
  ]);
  const myID = system.myID;
  let folderStatus = null;
  let folderErrors = [];
  let peers = [];
  if (folder) {
    [folderStatus, folderErrors] = await Promise.all([
      api('GET', `/rest/db/status?folder=${FOLDER_ID}`).catch(() => null),
      api('GET', `/rest/folder/errors?folder=${FOLDER_ID}`).then(r => r.errors || []).catch(() => []),
    ]);
    const shared = new Set(folder.devices.map(d => d.deviceID));
    peers = await Promise.all(devices.filter(d => d.deviceID !== myID).map(async d => ({
      deviceID: d.deviceID,
      name: d.name,
      connected: !!connections.connections?.[d.deviceID]?.connected,
      shared: shared.has(d.deviceID),
      completion: shared.has(d.deviceID)
        ? await api('GET', `/rest/db/completion?folder=${FOLDER_ID}&device=${d.deviceID}`).then(r => r.completion).catch(() => null)
        : null,
    })));
  }
  return {
    myID,
    version: version?.version || null,
    folder: folder ? { path: folder.path, paused: folder.paused } : null,
    folderState: folderStatus && {
      state: folderStatus.state,
      needFiles: folderStatus.needFiles,
      needBytes: folderStatus.needBytes,
      globalFiles: folderStatus.globalFiles,
      errors: folderStatus.errors,
      pullErrors: folderStatus.pullErrors,
    },
    folderErrors: folderErrors.slice(0, 50),
    peers,
    pendingDevices: Object.entries(pending || {}).map(([deviceID, p]) => ({ deviceID, name: p.name, address: p.address })),
  };
}

/** Start an installed Syncthing in the background. Resolves when the process spawned. */
export function startSyncthing(exePath) {
  const candidates = [exePath, 'syncthing'];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(local, 'Programs', 'Syncthing', 'syncthing.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Syncthing', 'syncthing.exe'),
    );
  }
  const tryNext = (list) => new Promise((resolve, reject) => {
    const exe = list.find(Boolean);
    if (!exe) return reject(new Error('Syncthing is not installed. Install it from https://syncthing.net/downloads/ or set its path.'));
    const child = spawn(exe, ['serve', '--no-browser'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', () => tryNext(list.slice(list.indexOf(exe) + 1)).then(resolve, reject));
    child.once('spawn', () => { child.unref(); resolve(exe); });
  });
  return tryNext(candidates);
}
