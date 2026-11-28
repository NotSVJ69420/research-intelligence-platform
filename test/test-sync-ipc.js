/**
 * IPC-layer sync test, run under real Electron:
 *
 *   npx electron test/test-sync-ipc.js
 *   SYNCTHING_EXE=C:\path\syncthing.exe npx electron test/test-sync-ipc.js
 *
 * Calls the registered sync:* handlers (main/ipc/sync-ipc.js) against one real, isolated Syncthing
 * instance and a throw-away database (rie_live_ipc). userData and the workspace are temp dirs.
 * Your settings.json, research_engine DB and default Syncthing config are not modified.
 */

import { app, ipcMain } from 'electron';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import { spawn, execFileSync } from 'child_process';
import pg from 'pg';

const EXE = process.env.SYNCTHING_EXE || 'C:\\Games\\Utilities\\syncthing\\syncthing.exe';
const DB = 'rie_live_ipc';
const GUI = 18386;
const LISTEN = 22003;
const KEY = `rie-ipc-test-${Math.random().toString(36).slice(2, 10)}`;

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rie-ipc-'));
app.setPath('userData', path.join(base, 'userData'));
await fs.mkdir(app.getPath('userData'), { recursive: true });
process.env.DB_NAME = DB;
delete process.env.WORKSPACE_ROOT;

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(label, fn, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(500); }
  throw new Error(`timeout waiting for: ${label}`);
}
async function rejects(promise) {
  try { await promise; return null; } catch (e) { return e.message; }
}

let proc = null;
const adm = new pg.Client({
  host: process.env.DB_HOST || 'localhost', port: +(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', database: 'postgres',
});

async function run() {
  if (!existsSync(EXE)) throw new Error(`Syncthing not found at ${EXE}. Set SYNCTHING_EXE.`);
  await adm.connect();
  await adm.query(`DROP DATABASE IF EXISTS ${DB}`);
  await adm.query(`CREATE DATABASE ${DB}`);
  const { initializeDatabase } = await import('../services/schema.js');
  const { query } = await import('../services/db.js');
  await initializeDatabase();

  // One isolated Syncthing instance.
  const home = path.join(base, 'st');
  execFileSync(EXE, ['generate', '--home', home], { stdio: 'pipe', env: { ...process.env, STNODEFAULTFOLDER: '1' } });
  const cfg = path.join(home, 'config.xml');
  let xml = await fs.readFile(cfg, 'utf-8');
  xml = xml.replace(/<listenAddress>[^<]*<\/listenAddress>/g, '')
    .replace(/(<options>)/, `$1<listenAddress>tcp://127.0.0.1:${LISTEN}</listenAddress>`)
    .replace(/<(globalAnnounceEnabled|localAnnounceEnabled|relaysEnabled|natEnabled)>[^<]*</g, '<$1>false<')
    .replace(/<urAccepted>[^<]*</, '<urAccepted>-1<');
  await fs.writeFile(cfg, xml);

  const settingsFile = path.join(app.getPath('userData'), 'settings.json');
  const readSettings = async () => { try { return JSON.parse(await fs.readFile(settingsFile, 'utf-8')); } catch { return {}; } };
  const writeSettings = s => fs.writeFile(settingsFile, JSON.stringify(s, null, 2), 'utf-8');

  const { registerSyncIpcHandlers } = await import('../main/ipc/sync-ipc.js');
  registerSyncIpcHandlers({ readSettings, writeSettings });
  // Electron's internal handler table: lets us call exactly what the renderer would reach via ipcRenderer.invoke.
  const call = (channel, payload) => {
    const h = ipcMain._invokeHandlers.get(channel);
    if (!h) throw new Error(`no handler for ${channel}`);
    return h({ sender: null }, payload);
  };

  console.log('\n[IPC: before Syncthing is configured]');
  const s0 = await call('sync:getStatus');
  check('unconfigured status', s0.configured === false && s0.folder === '', s0);
  check('device identity created and persisted', /^[0-9a-f-]{36}$/.test(s0.rieDeviceId) && (await readSettings()).rieDeviceId === s0.rieDeviceId);

  console.log('\n[IPC: folder validation]');
  check('relative path refused', /absolute/.test(await rejects(call('sync:configure', { folder: 'relative/dir' })) || ''));
  check('empty path refused', /Choose a sync folder/.test(await rejects(call('sync:configure', { folder: '  ' })) || ''));
  check('drive root refused', /drive root/.test(await rejects(call('sync:configure', { folder: path.parse(os.tmpdir()).root })) || ''));
  check('application folder refused', /must not contain/.test(await rejects(call('sync:configure', { folder: path.dirname(app.getAppPath()) })) || ''));
  check('bad Syncthing URL refused', /http/.test(await rejects(call('sync:configure', { folder: path.join(base, 'ws'), syncthingUrl: 'ftp://x' })) || ''));
  check('refused configs saved nothing', !(await readSettings()).syncFolder);

  // Start Syncthing.
  proc = spawn(EXE, ['serve', '--home', home, '--no-browser', '--no-upgrade', `--gui-address=127.0.0.1:${GUI}`, `--gui-apikey=${KEY}`],
    { stdio: 'ignore', windowsHide: true, env: { ...process.env, STNORESTART: '1', STNOUPGRADE: '1', STNODEFAULTFOLDER: '1' } });
  await waitFor('Syncthing API', async () => (await fetch(`http://127.0.0.1:${GUI}/rest/system/status`, { headers: { 'X-API-Key': KEY } })).ok);

  console.log('\n[IPC: wrong API key]');
  const wrong = await call('sync:configure', { folder: path.join(base, 'ws-wrong'), syncthingUrl: `http://127.0.0.1:${GUI}`, syncthingApiKey: 'wrong-key' });
  check('configure keeps workspace but reports Syncthing error', /API key/.test(wrong.syncthingError || ''), wrong.syncthingError);
  check('status shows unreachable-with-reason', wrong.status.syncthing.reachable === false && /API key/.test(wrong.status.syncthing.error || ''), wrong.status.syncthing);

  console.log('\n[IPC: configure with correct key]');
  // Existing workspace content must be copied in, not moved.
  const oldWs = path.join(base, 'old-ws');
  await fs.mkdir(path.join(oldWs, 'raw_papers'), { recursive: true });
  await fs.writeFile(path.join(oldWs, 'raw_papers', 'existing.pdf'), '%PDF-1.4\nexisting');
  process.env.WORKSPACE_ROOT = oldWs;
  const ws = path.join(base, 'ws');
  const res = await call('sync:configure', { folder: ws, deviceName: 'ipc-test', syncthingUrl: `http://127.0.0.1:${GUI}`, syncthingApiKey: KEY });
  check('no Syncthing error', res.syncthingError === null, res.syncthingError);
  check('existing PDF copied into sync folder, original kept',
    (await fs.readFile(path.join(ws, 'raw_papers', 'existing.pdf'), 'utf-8')).includes('existing') && existsSync(path.join(oldWs, 'raw_papers', 'existing.pdf')) && res.copied === 1, res.copied);
  check('WORKSPACE_ROOT now points at the sync folder', process.env.WORKSPACE_ROOT === ws);
  const st = res.status.syncthing;
  check('status: reachable, folder configured at sync path', st.reachable && st.folder?.path?.toLowerCase() === ws.toLowerCase(), st.folder);
  check('status: API key and URL reported without leaking the key', res.status.hasApiKey && !JSON.stringify(res.status).includes(KEY));
  check('device name stored', res.status.deviceName === 'ipc-test');
  check('reconcile ran and wrote this device manifest', existsSync(path.join(ws, '.rie', 'devices', `${res.status.rieDeviceId}.json`)));
  const blank = await call('sync:configure', { folder: ws, syncthingApiKey: '' });
  check('empty key input keeps the stored key', blank.syncthingError === null && (await readSettings()).syncthingApiKey === KEY);

  console.log('\n[IPC: devices, sync now, manifest]');
  const badId = await rejects(call('sync:addDevice', { deviceId: 'NOT-VALID', name: 'x' }));
  check('invalid device ID rejected', /Invalid Syncthing device ID/.test(badId || ''), badId);
  const peerId = 'MFZWI3D-BONSGYC-YLTMRWG-C43ENR5-QXGZDMM-FZWI3DP-BONSGYY-LTMRWAD';
  const added = await call('sync:addDevice', { deviceId: peerId, name: 'Laptop' });
  check('valid device added', added.deviceID === peerId, added);
  await call('sync:addDevice', { deviceId: peerId, name: 'Laptop' });
  const s2 = await call('sync:getStatus');
  check('peer listed once, shared, offline', s2.syncthing.peers.length === 1 && s2.syncthing.peers[0].shared && !s2.syncthing.peers[0].connected, s2.syncthing.peers);

  await query(`INSERT INTO papers (id, source, source_id, title, doi, updated_at) VALUES ('99999999-9999-4999-8999-999999999999','arxiv','Z1','IPC paper','10.1/ipc', NOW())`);
  const now = await call('sync:now');
  check('sync:now rescans and reconciles', now.scanError === null && now.reconcile?.manifestWritten === true, now);
  const manifest = JSON.parse(await fs.readFile(path.join(ws, '.rie', 'devices', `${res.status.rieDeviceId}.json`), 'utf-8'));
  check('new paper published in manifest', manifest.papers.some(p => p.key === 'doi:10.1/ipc'), manifest.papers.map(p => p.key));
  check('no API key or credentials in manifest', !JSON.stringify(manifest).includes(KEY));

  console.log('\n[IPC: Syncthing down]');
  execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  proc = null;
  await sleep(1000);
  const down = await call('sync:getStatus');
  check('status explains Syncthing is unreachable', down.syncthing.reachable === false && /not reachable/.test(down.syncthing.error || ''), down.syncthing.error);
  const nowDown = await call('sync:now');
  check('sync:now reports the rescan failure but still reconciles locally',
    /not reachable/.test(nowDown.scanError || '') && Array.isArray(nowDown.reconcile?.errors) && nowDown.reconcile.errors.length === 0, nowDown);
  const workspaceStill = await call('sync:getStatus');
  check('workspace and settings survive Syncthing outage', workspaceStill.configured && workspaceStill.folder === ws);
}

// Not top-level await: Electron holds 'ready' until the ESM entry module finishes loading.
app.whenReady().then(main);

async function main() {
let code = 0;
try {
  await run();
} catch (err) {
  failed++;
  console.log(`\nFATAL: ${err.stack || err.message}`);
} finally {
  if (proc) { try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ } }
  await adm.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`).catch(e => console.log(`cleanup warning: ${e.message}`));
  await adm.end().catch(() => {});
  if (failed === 0) await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  else console.log(`\nTest dir kept for inspection: ${base}`);
  console.log(`\n${passed} passed, ${failed} failed`);
  code = failed ? 1 : 0;
}
app.exit(code);
}
