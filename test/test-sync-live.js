/**
 * Live sync test: two real Syncthing instances on this machine + two throw-away PostgreSQL databases.
 *
 *   node test/test-sync-live.js
 *   SYNCTHING_EXE=C:\path\syncthing.exe node test/test-sync-live.js
 *
 * Isolation: each instance has its own --home, GUI port, listen port and folder under a temp dir.
 * Discovery, relays, NAT and usage reporting are off. The default Syncthing config is never read or
 * written. Databases rie_live_a / rie_live_b are created and dropped. Your research_engine DB and
 * workspace are never touched. Only processes and directories this script created are removed.
 * Each "device" DB runs in a child process (db.js is a per-process singleton).
 */

import 'dotenv/config';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import { existsSync, createWriteStream } from 'fs';
import { spawn, execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import pg from 'pg';

const SELF = fileURLToPath(import.meta.url);
const EXE = process.env.SYNCTHING_EXE || 'C:\\Games\\Utilities\\syncthing\\syncthing.exe';

// ─── Worker mode: one RIE device (own DB), runs a command list ────────
if (process.argv[2] === '--worker') {
  const [, , , root, deviceId, cmdsJson] = process.argv;
  const { initializeDatabase } = await import('../services/schema.js');
  const { query } = await import('../services/db.js');
  const paperService = await import('../services/paper-service.js');
  const sync = await import('../services/sync-service.js');
  const out = [];
  for (const c of JSON.parse(cmdsJson)) {
    if (c.op === 'init') await initializeDatabase();
    if (c.op === 'insert') {
      const p = c.paper;
      await query(
        `INSERT INTO papers (id, source, source_id, title, authors, year, doi, local_pdf_path, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [p.id, p.source, p.source_id, p.title, JSON.stringify(p.authors || []), p.year || null, p.doi || null, p.local_pdf_path || null, p.updated_at || new Date().toISOString()]
      );
    }
    if (c.op === 'setTitle') await query('UPDATE papers SET title=$1, updated_at=$2 WHERE id=$3', [c.title, c.at || new Date().toISOString(), c.id]);
    if (c.op === 'delete') await paperService.deletePaper(c.id);
    if (c.op === 'reconcile') out.push(await sync.reconcile({ root, deviceId, deviceName: deviceId }));
    if (c.op === 'dump') out.push((await query('SELECT id, source, source_id, title, doi, local_pdf_path FROM papers ORDER BY source_id')).rows);
  }
  process.stdout.write(`\n${JSON.stringify(out)}`);
  process.exit(0);
}

// ─── Harness ──────────────────────────────────────────────────────────
const st = await import('../services/syncthing.js');
const sync = await import('../services/sync-service.js');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(label, fn, timeoutMs = 90_000, everyMs = 1000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    await sleep(everyMs);
  }
  throw new Error(`timeout waiting for: ${label} (last: ${JSON.stringify(last)})`);
}

const DBS = { A: 'rie_live_a', B: 'rie_live_b' };
const adminClient = () => new pg.Client({
  host: process.env.DB_HOST || 'localhost', port: +(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', database: 'postgres',
});

function runWorker(inst, cmds) {
  const stdout = execFileSync(process.execPath, [SELF, '--worker', inst.folder, `dev-${inst.name.toLowerCase()}`, JSON.stringify(cmds)], {
    env: { ...process.env, DB_NAME: DBS[inst.name] }, encoding: 'utf-8',
  });
  return JSON.parse(stdout.trim().split('\n').pop());
}
const reconcile = inst => runWorker(inst, [{ op: 'reconcile' }])[0];
const dump = inst => runWorker(inst, [{ op: 'dump' }])[0];

const exists = f => fs.access(f).then(() => true, () => false);
const read = f => fs.readFile(f, 'utf-8').catch(() => null);

// ─── Syncthing instances ──────────────────────────────────────────────

function makeInstance(name, base, guiPort, listenPort) {
  return {
    name, guiPort, listenPort, proc: null, id: null,
    home: path.join(base, `st-${name}`),
    folder: path.join(base, `rie-${name}`),
    apiKey: `rie-test-key-${name}-${Math.random().toString(36).slice(2, 10)}`,
    url: `http://127.0.0.1:${guiPort}`,
    log: path.join(base, `st-${name}.log`),
  };
}

function generate(inst) {
  execFileSync(EXE, ['generate', '--home', inst.home], { stdio: 'pipe', env: { ...process.env, STNODEFAULTFOLDER: '1' } });
  const cfgPath = path.join(inst.home, 'config.xml');
  return fs.readFile(cfgPath, 'utf-8').then(async (xml) => {
    // Loopback-only, private: explicit listen port, no discovery, relays, NAT or telemetry.
    xml = xml
      .replace(/<listenAddress>[^<]*<\/listenAddress>/g, '')
      .replace(/(<options>)/, `$1<listenAddress>tcp://127.0.0.1:${inst.listenPort}</listenAddress>`)
      .replace(/<globalAnnounceEnabled>[^<]*<\/globalAnnounceEnabled>/, '<globalAnnounceEnabled>false</globalAnnounceEnabled>')
      .replace(/<localAnnounceEnabled>[^<]*<\/localAnnounceEnabled>/, '<localAnnounceEnabled>false</localAnnounceEnabled>')
      .replace(/<relaysEnabled>[^<]*<\/relaysEnabled>/, '<relaysEnabled>false</relaysEnabled>')
      .replace(/<natEnabled>[^<]*<\/natEnabled>/, '<natEnabled>false</natEnabled>')
      .replace(/<urAccepted>[^<]*<\/urAccepted>/, '<urAccepted>-1</urAccepted>')
      .replace(/<startBrowser>[^<]*<\/startBrowser>/, '<startBrowser>false</startBrowser>')
      .replace(/<autoUpgradeIntervalH>[^<]*<\/autoUpgradeIntervalH>/, '<autoUpgradeIntervalH>0</autoUpgradeIntervalH>');
    await fs.writeFile(cfgPath, xml, 'utf-8');
  });
}

function start(inst) {
  const out = createWriteStream(inst.log, { flags: 'a' });
  inst.proc = spawn(EXE, [
    'serve', '--home', inst.home, '--no-browser', '--no-upgrade',
    `--gui-address=127.0.0.1:${inst.guiPort}`, `--gui-apikey=${inst.apiKey}`,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, STNORESTART: '1', STNOUPGRADE: '1', STNODEFAULTFOLDER: '1' } });
  inst.proc.stdout.pipe(out);
  inst.proc.stderr.pipe(out);
  inst.api = st.createClient({ url: inst.url, apiKey: inst.apiKey });
  return waitFor(`${inst.name} API up`, async () => {
    const s = await inst.api('GET', '/rest/system/status');
    inst.id = s.myID;
    return true;
  }, 60_000);
}

async function stop(inst) {
  const p = inst.proc;
  if (!p || p.exitCode !== null) return;
  const exited = new Promise(r => p.once('exit', r));
  // /T also ends child processes; /PID limits this to the process this script spawned.
  try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { p.kill(); }
  await Promise.race([exited, sleep(5000)]);
  inst.proc = null;
}

/** Point instance `inst` at `peer` over loopback and share the RIE folder both ways. */
async function pair(inst, peer) {
  await st.addDevice(inst.api, peer.id, `peer-${peer.name}`);
  await inst.api('PATCH', `/rest/config/devices/${peer.id}`, { addresses: [`tcp://127.0.0.1:${peer.listenPort}`] });
}

const connected = async (inst, peer) => (await st.getStatus(inst.api)).peers.find(p => p.deviceID === peer.id)?.connected;
async function synced(inst) {
  await st.rescan(inst.api).catch(() => {});
  const s = await st.getStatus(inst.api);
  return s.folderState?.state === 'idle' && s.folderState.needFiles === 0 ? s : null;
}
/** Wait until every file written so far has crossed to the other side (rescan both, wait idle). */
async function settle(a, b) {
  await sleep(1500);
  await waitFor('A idle', () => synced(a));
  await waitFor('B idle', () => synced(b));
  await sleep(1500);
  await waitFor('A idle (2)', () => synced(a));
  await waitFor('B idle (2)', () => synced(b));
}

async function main() {
  if (!existsSync(EXE)) throw new Error(`Syncthing not found at ${EXE}. Set SYNCTHING_EXE.`);
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rie-live-'));
  const adm = adminClient();
  await adm.connect();
  const A = makeInstance('A', base, 18384, 22001);
  const B = makeInstance('B', base, 18385, 22002);
  console.log(`Syncthing: ${EXE}\nTest dir:  ${base}`);

  try {
    for (const db of Object.values(DBS)) {
      await adm.query(`DROP DATABASE IF EXISTS ${db}`);
      await adm.query(`CREATE DATABASE ${db}`);
    }
    runWorker(A, [{ op: 'init' }]);
    runWorker(B, [{ op: 'init' }]);

    // ── 1. Setup through RIE's own code ───────────────────────────────
    console.log('\n[1. setup via RIE services]');
    await generate(A); await generate(B);
    await start(A); await start(B);
    check('two Syncthing instances running with distinct device IDs', A.id && B.id && A.id !== B.id, { a: A.id, b: B.id });

    for (const i of [A, B]) {
      await sync.prepareWorkspace(i.folder, null);
      await st.ensureFolder(i.api, i.folder);
    }
    const fA = await A.api('GET', `/rest/config/folders/${st.FOLDER_ID}`);
    check('ensureFolder created sendreceive folder with versioning', fA.type === 'sendreceive' && fA.versioning.type === 'simple', fA.versioning);
    // Pairing as a user does it: B adds A first. A sees B as a pending device and accepts it.
    await pair(B, A);
    const pend = await waitFor('A lists B as pending', async () => (await st.getStatus(A.api)).pendingDevices.find(p => p.deviceID === B.id), 60_000);
    check('unknown connecting device shows up as pending on A', pend.deviceID === B.id, pend);
    await st.addDevice(A.api, pend.deviceID, 'accepted-B'); // what the UI Accept button calls
    await A.api('PATCH', `/rest/config/devices/${B.id}`, { addresses: [`tcp://127.0.0.1:${B.listenPort}`] });
    await waitFor('A and B connected', async () => (await connected(A, B)) && (await connected(B, A)), 60_000);
    check('devices connected over loopback after Accept', true);
    check('pending entry cleared after accept', !(await st.getStatus(A.api)).pendingDevices.some(p => p.deviceID === B.id));
    await settle(A, B);
    const sA = await st.getStatus(A.api);
    check('getStatus: peer online, folder shared, 100% complete', sA.peers[0].connected && sA.peers[0].shared && sA.peers[0].completion === 100, sA.peers);
    check('.stignore reached the peer', await exists(path.join(B.folder, '.stignore')));

    // ── 2. Bidirectional file transfer ────────────────────────────────
    console.log('\n[2. bidirectional file transfer]');
    const pdfA = '%PDF-1.4\nfrom A ' + 'x'.repeat(200_000);
    const pdfB = '%PDF-1.4\nfrom B ' + 'y'.repeat(50_000);
    await fs.writeFile(path.join(A.folder, 'raw_papers', 'Alpha--aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf'), pdfA);
    await fs.writeFile(path.join(B.folder, 'raw_papers', 'Beta--bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf'), pdfB);
    await fs.writeFile(path.join(A.folder, 'analysis', 'notes.md'), '# analysis from A\n');
    await fs.writeFile(path.join(B.folder, 'documents', 'draft.tex'), '\\section{B}\n');
    await settle(A, B);
    check('PDF A→B identical', await read(path.join(B.folder, 'raw_papers', 'Alpha--aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf')) === pdfA);
    check('PDF B→A identical', await read(path.join(A.folder, 'raw_papers', 'Beta--bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf')) === pdfB);
    check('analysis A→B', await read(path.join(B.folder, 'analysis', 'notes.md')) === '# analysis from A\n');
    check('document (LaTeX) B→A', await read(path.join(A.folder, 'documents', 'draft.tex')) === '\\section{B}\n');

    // ── 3. Manifest propagation + DB reconciliation ───────────────────
    console.log('\n[3. manifest propagation and database reconciliation]');
    const P = {
      alpha: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', source: 'openalex', source_id: 'W-alpha', title: 'Alpha', doi: '10.9/alpha', local_pdf_path: 'raw_papers/Alpha--aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pdf' },
      beta: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', source: 'arxiv', source_id: 'X-beta', title: 'Beta', local_pdf_path: 'raw_papers/Beta--bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pdf' },
    };
    runWorker(A, [{ op: 'insert', paper: P.alpha }, { op: 'reconcile' }]);
    runWorker(B, [{ op: 'insert', paper: P.beta }, { op: 'reconcile' }]);
    await settle(A, B);
    check('manifest of A reached B', await exists(path.join(B.folder, '.rie', 'devices', 'dev-a.json')));
    check('manifest of B reached A', await exists(path.join(A.folder, '.rie', 'devices', 'dev-b.json')));
    const rB = reconcile(B); const rA = reconcile(A);
    check('B received Alpha, A received Beta', dump(B).some(r => r.id === P.alpha.id) && dump(A).some(r => r.id === P.beta.id), { b: dump(B), a: dump(A) });
    check('received rows point at files that exist locally',
      await exists(path.join(B.folder, dump(B).find(r => r.id === P.alpha.id).local_pdf_path)) &&
      await exists(path.join(A.folder, dump(A).find(r => r.id === P.beta.id).local_pdf_path)));
    check('reconcile reports peers', rB.peers[0]?.deviceId === 'dev-a' && rA.peers[0]?.deviceId === 'dev-b', { rB: rB.peers, rA: rA.peers });
    await settle(A, B);
    const again = [reconcile(A), reconcile(B)];
    check('converged: second pass applies nothing', again.every(r => r.applied.inserted + r.applied.updated + r.applied.deleted === 0), again.map(r => r.applied));

    // ── 4. Offline device and reconnection ────────────────────────────
    console.log('\n[4. offline and reconnection]');
    await stop(B);
    await waitFor('A sees B offline', async () => !(await connected(A, B)), 60_000);
    check('A reports B offline', true);
    const gamma = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', source: 'pubmed', source_id: 'M-gamma', title: 'Gamma (made while B offline)', local_pdf_path: null };
    await fs.writeFile(path.join(A.folder, 'raw_papers', 'offline.pdf'), '%PDF-1.4\noffline');
    runWorker(A, [{ op: 'insert', paper: gamma }, { op: 'setTitle', id: P.alpha.id, title: 'Alpha v2' }, { op: 'reconcile' }]);
    runWorker(B, [{ op: 'insert', paper: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', source: 'manual', source_id: 'delta', title: 'Delta (made on B offline)' } }, { op: 'reconcile' }]);
    await sleep(2000);
    check('nothing leaked to B while offline', !(await exists(path.join(B.folder, 'raw_papers', 'offline.pdf'))));
    await start(B);
    await waitFor('reconnected', async () => (await connected(A, B)) && (await connected(B, A)), 60_000);
    await settle(A, B);
    check('file made offline arrived after restart', await exists(path.join(B.folder, 'raw_papers', 'offline.pdf')));
    reconcile(B); reconcile(A);
    const bRows = dump(B); const aRows = dump(A);
    check('B has Gamma and Alpha v2', bRows.some(r => r.id === gamma.id) && bRows.find(r => r.id === P.alpha.id)?.title === 'Alpha v2', bRows);
    check('A has Delta made on B while offline', aRows.some(r => r.source_id === 'delta'), aRows);
    check('both databases hold the same papers', JSON.stringify(bRows.map(r => r.id).sort()) === JSON.stringify(aRows.map(r => r.id).sort()));

    // ── 5. Conflicting modifications ──────────────────────────────────
    console.log('\n[5. conflicting modifications]');
    await stop(B);
    await waitFor('A sees B offline', async () => !(await connected(A, B)), 60_000);
    runWorker(A, [{ op: 'setTitle', id: P.beta.id, title: 'Beta edited on A', at: '2030-01-01T00:00:00Z' }, { op: 'reconcile' }]);
    runWorker(B, [{ op: 'setTitle', id: P.beta.id, title: 'Beta edited on B', at: '2030-01-02T00:00:00Z' }, { op: 'reconcile' }]);
    await fs.writeFile(path.join(A.folder, 'analysis', 'notes.md'), '# edited on A\n');
    await sleep(1500);
    await fs.writeFile(path.join(B.folder, 'analysis', 'notes.md'), '# edited on B\n');
    await start(B);
    await waitFor('reconnected', async () => (await connected(A, B)) && (await connected(B, A)), 60_000);
    await settle(A, B);
    reconcile(A); reconcile(B); await settle(A, B); reconcile(A); reconcile(B);
    const ta = dump(A).find(r => r.id === P.beta.id)?.title;
    const tb = dump(B).find(r => r.id === P.beta.id)?.title;
    check('metadata conflict: newest edit wins on both devices', ta === 'Beta edited on B' && tb === 'Beta edited on B', { ta, tb });
    const confA = await sync.listConflicts(A.folder); const confB = await sync.listConflicts(B.folder);
    const all = [...confA.map(c => path.join(A.folder, c)), ...confB.map(c => path.join(B.folder, c))];
    check('file conflict: Syncthing kept a conflict copy, RIE lists it', all.length >= 1 && all.some(c => /notes\.sync-conflict-/.test(c)), { confA, confB });
    const contents = new Set([await read(path.join(A.folder, 'analysis', 'notes.md')), await read(path.join(B.folder, 'analysis', 'notes.md')), ...(await Promise.all(all.map(read)))]);
    check('file conflict: both versions survive (no data lost)', contents.has('# edited on A\n') && contents.has('# edited on B\n'), [...contents]);

    // ── 6. Deletion handling ──────────────────────────────────────────
    console.log('\n[6. deletion handling]');
    runWorker(A, [{ op: 'delete', id: gamma.id }, { op: 'reconcile' }]);
    await settle(A, B);
    const rDel = reconcile(B);
    check('paper deletion propagated to B as tombstone', !dump(B).some(r => r.id === gamma.id) && rDel.applied.deleted === 1, rDel.applied);
    check('deleting a paper never deletes its files', await exists(path.join(B.folder, 'raw_papers', 'offline.pdf')));
    reconcile(A);
    check('deleted paper does not reappear on A', !dump(A).some(r => r.id === gamma.id));
    await fs.unlink(path.join(A.folder, 'raw_papers', 'offline.pdf'));
    await settle(A, B);
    check('file deletion propagated to B', !(await exists(path.join(B.folder, 'raw_papers', 'offline.pdf'))));
    const versions = await fs.readdir(path.join(B.folder, '.stversions'), { recursive: true }).catch(() => []);
    check('Syncthing versioning kept the deleted file on B', versions.some(v => /offline.*\.pdf$/.test(String(v))), versions);

    // ── 7. Status reporting ───────────────────────────────────────────
    console.log('\n[7. status and error reporting]');
    const final = await st.getStatus(B.api);
    check('getStatus: version, folder, peer', /^v\d/.test(final.version) && final.folder?.path && final.peers.length === 1, { v: final.version });
    await stop(A);
    let unreach = null;
    try { await st.getStatus(A.api); } catch (e) { unreach = e; }
    check('stopped instance reported UNREACHABLE', unreach?.code === 'UNREACHABLE', unreach?.message);
    await waitFor('B sees A offline', async () => !(await connected(B, A)), 60_000);
    check('peer shown offline while its Syncthing is down', true);
  } finally {
    await stop(A); await stop(B);
    for (const db of Object.values(DBS)) await adm.query(`DROP DATABASE IF EXISTS ${db}`).catch(() => {});
    await adm.end();
    if (failed === 0 && !process.env.KEEP_TEST_DIR) await fs.rm(base, { recursive: true, force: true });
    else console.log(`\nTest dir kept for inspection: ${base}`);
  }
}

try {
  await main();
} catch (err) {
  failed++;
  console.log(`\nFATAL: ${err.stack || err.message}`);
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
