/**
 * Sync tests: reconciliation between two simulated devices + Syncthing REST client.
 *
 *   node test/test-sync.js
 *
 * Needs PostgreSQL (credentials from .env). Creates two throw-away databases
 * (rie_sync_test_a, rie_sync_test_b) and a temp shared folder, and drops them at the end.
 * Your real research_engine database and workspace are never touched.
 * Each "device" runs in its own child process (db.js is a per-process singleton).
 * The Syncthing client is tested against a local mock HTTP server, not a real Syncthing.
 */

import 'dotenv/config';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import http from 'http';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import pg from 'pg';

const SELF = fileURLToPath(import.meta.url);

// ─── Worker mode: one device, one command list ────────────────────────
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
        [p.id, p.source, p.source_id, p.title, JSON.stringify(p.authors || []), p.year || null, p.doi || null, p.local_pdf_path || null, p.updated_at]
      );
    }
    if (c.op === 'setTitle') await query('UPDATE papers SET title=$1, updated_at=$2 WHERE id=$3', [c.title, c.at, c.id]);
    if (c.op === 'delete') await paperService.deletePaper(c.id);
    if (c.op === 'reconcile') out.push(await sync.reconcile({ root, deviceId, deviceName: deviceId }));
    if (c.op === 'dump') out.push((await query('SELECT id, source, source_id, title, doi, local_pdf_path FROM papers ORDER BY source_id')).rows);
  }
  process.stdout.write(`\n${JSON.stringify(out)}`); // last line = result; service logs come before it
  process.exit(0);
}

// ─── Harness ──────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? `\n        ${JSON.stringify(detail)}` : ''}`); }
}

const DBS = { 'dev-a': 'rie_sync_test_a', 'dev-b': 'rie_sync_test_b' };
const admin = () => new pg.Client({
  host: process.env.DB_HOST || 'localhost', port: +(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', database: 'postgres',
});

function device(dev, root, cmds) {
  const stdout = execFileSync(process.execPath, [SELF, '--worker', root, dev, JSON.stringify(cmds)], {
    env: { ...process.env, DB_NAME: DBS[dev] }, encoding: 'utf-8',
  });
  return JSON.parse(stdout.trim().split('\n').pop());
}
const A = (root, cmds) => device('dev-a', root, cmds);
const B = (root, cmds) => device('dev-b', root, cmds);
const dump = (fn, root) => fn(root, [{ op: 'dump' }])[0];
const sum = r => r.applied.inserted + r.applied.updated + r.applied.deleted;

const ID = {
  a1: '11111111-1111-4111-8111-111111111111',
  b1: '22222222-2222-4222-8222-222222222222',
  b2: '33333333-3333-4333-8333-333333333333',
  d1: '44444444-4444-4444-8444-444444444444',
};

async function testReconciliation() {
  console.log('\n[reconciliation: two devices, one shared folder]');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rie-sync-test-'));
  const c = admin();
  await c.connect();
  try {
    for (const db of Object.values(DBS)) {
      await c.query(`DROP DATABASE IF EXISTS ${db}`);
      await c.query(`CREATE DATABASE ${db}`);
    }

    // 1. A has P1. B fetched the same publication from another provider (same DOI), plus P2.
    A(root, [{ op: 'init' }, { op: 'insert', paper: { id: ID.a1, source: 'openalex', source_id: 'W1', title: 'Attention', doi: '10.1/x', updated_at: '2026-01-01T00:00:02Z' } }, { op: 'reconcile' }]);
    const rb = B(root, [
      { op: 'init' },
      { op: 'insert', paper: { id: ID.b1, source: 'semantic_scholar', source_id: 'S1', title: 'Attention (old)', doi: '10.1/x', updated_at: '2026-01-01T00:00:01Z' } },
      { op: 'insert', paper: { id: ID.b2, source: 'arxiv', source_id: 'X2', title: 'Paper Two', local_pdf_path: 'raw_papers/Paper_Two--33333333-3333-4333-8333-333333333333.pdf', updated_at: '2026-01-01T00:00:03Z' } },
      { op: 'reconcile' },
    ])[0];
    const bRows = dump(B, root);
    check('duplicate publication merged into existing row (no new row)', bRows.length === 2 && bRows.some(r => r.id === ID.b1), bRows);
    check('newer remote metadata wins on duplicate', bRows.find(r => r.id === ID.b1)?.title === 'Attention', bRows);
    check('local identity kept (source/source_id unchanged)', bRows.find(r => r.id === ID.b1)?.source === 'semantic_scholar');
    check('B reports A as a peer', rb.peers.length === 1 && rb.peers[0].deviceId === 'dev-a', rb.peers);

    // 2. A receives P2 with its portable PDF path.
    A(root, [{ op: 'reconcile' }]);
    const aRows = dump(A, root);
    const p2 = aRows.find(r => r.source_id === 'X2');
    check('A receives P2 with same id', p2?.id === ID.b2, aRows);
    check('A receives relative PDF path', p2?.local_pdf_path === 'raw_papers/Paper_Two--33333333-3333-4333-8333-333333333333.pdf', p2);

    // 3. Convergence and idempotency.
    for (let i = 0; i < 2; i++) { A(root, [{ op: 'reconcile' }]); B(root, [{ op: 'reconcile' }]); }
    const ra = A(root, [{ op: 'reconcile' }])[0];
    const rb2 = B(root, [{ op: 'reconcile' }])[0];
    check('idempotent: no changes once converged', sum(ra) === 0 && sum(rb2) === 0, { a: ra.applied, b: rb2.applied });
    check('manifest not rewritten when unchanged', !ra.manifestWritten && !rb2.manifestWritten);

    // 4. Concurrent independent edits: newest timestamp wins on both devices.
    A(root, [{ op: 'setTitle', id: ID.b2, title: 'Edited on A', at: '2026-02-01T00:00:00Z' }, { op: 'reconcile' }]);
    B(root, [{ op: 'setTitle', id: ID.b2, title: 'Edited on B', at: '2026-02-02T00:00:00Z' }, { op: 'reconcile' }]);
    A(root, [{ op: 'reconcile' }]);
    B(root, [{ op: 'reconcile' }]);
    const ta = dump(A, root).find(r => r.id === ID.b2)?.title;
    const tb = dump(B, root).find(r => r.id === ID.b2)?.title;
    check('concurrent edit: newer edit wins everywhere', ta === 'Edited on B' && tb === 'Edited on B', { ta, tb });

    // 5. Same timestamp on both sides: deterministic tie-break (higher device id = dev-b).
    A(root, [{ op: 'setTitle', id: ID.b2, title: 'Tie A', at: '2026-03-01T00:00:00Z' }, { op: 'reconcile' }]);
    B(root, [{ op: 'setTitle', id: ID.b2, title: 'Tie B', at: '2026-03-01T00:00:00Z' }, { op: 'reconcile' }]);
    A(root, [{ op: 'reconcile' }]);
    B(root, [{ op: 'reconcile' }]);
    const tieA = dump(A, root).find(r => r.id === ID.b2)?.title;
    const tieB = dump(B, root).find(r => r.id === ID.b2)?.title;
    check('timestamp tie resolves the same on both devices', tieA === tieB && tieA === 'Tie B', { tieA, tieB });

    // 6. Deletion propagates as a tombstone.
    A(root, [{ op: 'delete', id: ID.b2 }, { op: 'reconcile' }]);
    const rDel = B(root, [{ op: 'reconcile' }])[0];
    check('deletion propagates to B', !dump(B, root).some(r => r.id === ID.b2) && rDel.applied.deleted === 1, rDel.applied);
    const rDel2 = A(root, [{ op: 'reconcile' }])[0];
    check('deleted paper stays deleted on A', !dump(A, root).some(r => r.id === ID.b2) && sum(rDel2) === 0, rDel2.applied);

    // 7. Re-adding later (newer than the tombstone) resurrects it everywhere.
    B(root, [{ op: 'insert', paper: { id: ID.b2, source: 'arxiv', source_id: 'X2', title: 'Back again', updated_at: '2027-01-01T00:00:00Z' } }, { op: 'reconcile' }]);
    A(root, [{ op: 'reconcile' }]);
    check('re-add newer than tombstone wins', dump(A, root).find(r => r.id === ID.b2)?.title === 'Back again');

    // 8. Truncated manifest from a third device: reported, not applied.
    const before = dump(B, root);
    await fs.writeFile(path.join(root, '.rie', 'devices', 'dev-c.json'), '{"schema":1,"deviceId":"dev-c","papers":[{"key":');
    const rBad = B(root, [{ op: 'reconcile' }])[0];
    check('partial manifest reported as error', rBad.errors.some(e => e.file === 'dev-c.json'), rBad.errors);
    check('partial manifest changes nothing', JSON.stringify(dump(B, root)) === JSON.stringify(before));
    await fs.unlink(path.join(root, '.rie', 'devices', 'dev-c.json'));

    // 9. Hostile paths in a peer manifest are dropped.
    await fs.writeFile(path.join(root, '.rie', 'devices', 'dev-d.json'), JSON.stringify({
      schema: 1, deviceId: 'dev-d', deviceName: 'evil', tombstones: [],
      papers: [{ key: 'manual:d1', id: ID.d1, source: 'manual', source_id: 'd1', title: 'Evil', authors: [], local_pdf_path: '../../etc/evil.pdf', updated_at: '2026-05-01T00:00:00Z' }],
    }));
    B(root, [{ op: 'reconcile' }]);
    const evil = dump(B, root).find(r => r.id === ID.d1);
    check('path traversal in manifest is dropped', evil && evil.local_pdf_path === null, evil);

    // 10. Syncthing conflict copies of manifests are ignored; .rie-tmp leftovers ignored.
    await fs.writeFile(path.join(root, '.rie', 'devices', 'dev-a.sync-conflict-20260101-000000-ABCDEFG.json'), '{garbage');
    await fs.writeFile(path.join(root, '.rie', 'devices', 'dev-a.json.rie-tmp'), '{garbage');
    const rC = B(root, [{ op: 'reconcile' }])[0];
    check('conflict copies and temp files are not read as manifests', !rC.errors.length, rC.errors);
  } finally {
    for (const db of Object.values(DBS)) await c.query(`DROP DATABASE IF EXISTS ${db}`).catch(() => {});
    await c.end();
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testHelpers() {
  console.log('\n[helpers]');
  const { safeRelPdfPath, prepareWorkspace, listConflicts } = await import('../services/sync-service.js');
  const { normalizeDeviceId } = await import('../services/syncthing.js');
  check('relative path accepted', safeRelPdfPath('raw_papers\\a.pdf') === 'raw_papers/a.pdf');
  check('traversal rejected', safeRelPdfPath('raw_papers/../../x.pdf') === null);
  check('absolute rejected', safeRelPdfPath('/etc/x.pdf') === null && safeRelPdfPath('C:/x.pdf') === null);
  check('non-pdf rejected', safeRelPdfPath('raw_papers/a.exe') === null);
  const good = 'MFZWI3D-BONSGYC-YLTMRWG-C43ENR5-QXGZDMM-FZWI3DP-BONSGYY-LTMRWAD';
  check('device id normalized', normalizeDeviceId(good.toLowerCase().replace(/-/g, '')) === good);
  let threw = false;
  try { normalizeDeviceId('NOT-A-DEVICE'); } catch { threw = true; }
  check('invalid device id rejected', threw);

  const oldRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rie-old-'));
  const newRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rie-new-'));
  try {
    await fs.mkdir(path.join(oldRoot, 'raw_papers'));
    await fs.writeFile(path.join(oldRoot, 'raw_papers', 'a.pdf'), 'OLD');
    await fs.writeFile(path.join(oldRoot, 'raw_papers', 'b.pdf'), 'OLD-B');
    await fs.mkdir(path.join(newRoot, 'raw_papers'));
    await fs.writeFile(path.join(newRoot, 'raw_papers', 'a.pdf'), 'NEW');
    await fs.writeFile(path.join(newRoot, '.stignore'), 'user rules');
    const { copied } = await prepareWorkspace(newRoot, oldRoot);
    check('workspace adoption copies missing files', copied.includes('raw_papers/b.pdf'), copied);
    check('workspace adoption never overwrites', await fs.readFile(path.join(newRoot, 'raw_papers', 'a.pdf'), 'utf-8') === 'NEW');
    check('source files left in place', await fs.readFile(path.join(oldRoot, 'raw_papers', 'a.pdf'), 'utf-8') === 'OLD');
    check('user .stignore kept', await fs.readFile(path.join(newRoot, '.stignore'), 'utf-8') === 'user rules');
    await fs.writeFile(path.join(newRoot, 'analysis', 'x.sync-conflict-20260101-000000-ABCDEFG.md'), 'c');
    check('conflict copies listed', (await listConflicts(newRoot)).includes('analysis/x.sync-conflict-20260101-000000-ABCDEFG.md'));
  } finally {
    await fs.rm(oldRoot, { recursive: true, force: true });
    await fs.rm(newRoot, { recursive: true, force: true });
  }
}

async function testSyncthingClient() {
  console.log('\n[syncthing client vs mock REST server]');
  const st = await import('../services/syncthing.js');
  const MY = 'AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA';
  const PEER = 'BBBBBBB-BBBBBBB-BBBBBBB-BBBBBBB-BBBBBBB-BBBBBBB-BBBBBBB-BBBBBBB';
  const state = { folders: {}, devices: [{ deviceID: MY, name: 'me' }], keys: new Set() };
  const server = http.createServer(async (req, res) => {
    state.keys.add(req.headers['x-api-key']);
    if (req.headers['x-api-key'] !== 'secret') { res.writeHead(403); return res.end('Forbidden'); }
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /rest/system/status') return json(200, { myID: MY });
    if (route === 'GET /rest/system/version') return json(200, { version: 'v2.0.0' });
    if (route === 'GET /rest/config/defaults/folder') return json(200, { rescanIntervalS: 3600, versioning: { type: '', params: {} } });
    if (route === 'GET /rest/config/defaults/device') return json(200, { compression: 'metadata' });
    if (route === 'GET /rest/config/devices') return json(200, state.devices);
    if (route === 'POST /rest/config/devices') { state.devices.push(JSON.parse(body)); return json(200, {}); }
    if (route === 'POST /rest/config/folders') { const f = JSON.parse(body); state.folders[f.id] = f; return json(200, {}); }
    const fm = url.pathname.match(/^\/rest\/config\/folders\/(.+)$/);
    if (fm && req.method === 'GET') return state.folders[fm[1]] ? json(200, state.folders[fm[1]]) : (res.writeHead(404), res.end('No folder with given ID'));
    if (fm && req.method === 'PATCH') { Object.assign(state.folders[fm[1]], JSON.parse(body)); return json(200, {}); }
    if (route === 'GET /rest/system/connections') return json(200, { connections: { [PEER]: { connected: true } } });
    if (route === 'GET /rest/cluster/pending/devices') return json(200, {});
    if (route === 'GET /rest/db/status') return json(200, { state: 'idle', needFiles: 0, globalFiles: 3 });
    if (route === 'GET /rest/folder/errors') return json(200, { errors: null });
    if (route === 'GET /rest/db/completion') return json(200, { completion: 100 });
    if (route === 'POST /rest/db/scan') return json(200, {});
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    let err = null;
    try { await st.getStatus(st.createClient({ url, apiKey: 'wrong' })); } catch (e) { err = e; }
    check('bad API key gives clear error', err?.status === 403 && /API key/.test(err.message), err?.message);

    const api = st.createClient({ url, apiKey: 'secret' });
    const folderPath = path.join(os.tmpdir(), 'rie-folder');
    await st.ensureFolder(api, folderPath);
    const f = state.folders[st.FOLDER_ID];
    check('folder created with id, path, own device', f && f.path === folderPath && f.devices[0].deviceID === MY && f.type === 'sendreceive', f);
    check('folder uses versioning (keeps replaced files)', f?.versioning?.type === 'simple');
    check('defaults merged into folder', f?.rescanIntervalS === 3600);
    await st.ensureFolder(api, folderPath);
    check('ensureFolder idempotent', Object.keys(state.folders).length === 1);
    let mismatch = null;
    try { await st.ensureFolder(api, path.join(os.tmpdir(), 'other')); } catch (e) { mismatch = e; }
    check('existing folder at another path is refused, not changed', mismatch && state.folders[st.FOLDER_ID].path === folderPath);

    await st.addDevice(api, PEER.toLowerCase(), 'Laptop');
    await st.addDevice(api, PEER, 'Laptop');
    check('device added once', state.devices.filter(d => d.deviceID === PEER).length === 1, state.devices);
    check('folder shared with device once', state.folders[st.FOLDER_ID].devices.filter(d => d.deviceID === PEER).length === 1);

    const s = await st.getStatus(api);
    check('status reports peer online and complete', s.peers[0]?.connected && s.peers[0]?.completion === 100 && s.peers[0]?.shared, s.peers);
    check('status reports folder state', s.folderState?.state === 'idle' && s.version === 'v2.0.0');

    const down = st.createClient({ url: 'http://127.0.0.1:1', apiKey: 'x' });
    let unreach = null;
    try { await st.getStatus(down); } catch (e) { unreach = e; }
    check('unreachable Syncthing reported as UNREACHABLE', unreach?.code === 'UNREACHABLE', unreach?.message);
  } finally {
    server.close();
  }
}

await testHelpers();
await testSyncthingClient();
await testReconciliation();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
