/**
 * Sync Service — portable metadata manifests and reconciliation.
 *
 * Syncthing moves files. This module makes the files mean something to each device's own PostgreSQL:
 *   - Each device writes ONLY its own manifest: <workspace>/.rie/devices/<rieDeviceId>.json
 *     (one writer per file, so Syncthing never produces conflicts on manifests).
 *   - Each device reads every peer manifest and merges it into its local DB.
 *   - Identity across devices = syncKey (DOI, else source:source_id). Row UUIDs stay device-local
 *     when the same publication was fetched independently.
 *   - Merge rule: last writer wins on updated_at; equal timestamps break ties by device id.
 *     Deletions travel as tombstones. PDFs and other files are never deleted by reconciliation.
 *
 * No Electron imports: the IPC layer passes workspaceRoot / device identity in.
 */

import path from 'path';
import fs from 'fs/promises';
import { query } from './db.js';
import { syncKey } from './paper-service.js';

export const MANIFEST_DIR = path.join('.rie', 'devices');
const SCHEMA_VERSION = 1;
const FIELDS = ['title', 'abstract', 'authors', 'year', 'venue', 'doi', 'url', 'pdf_url', 'citation_count'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANIFEST_NAME_RE = /^[A-Za-z0-9-]+\.json$/; // conflict copies (*.sync-conflict-*.json) never match
const STIGNORE = ['// Managed by RIE', '*.rie-tmp', '(?d).DS_Store', '(?d)Thumbs.db', '(?d)desktop.ini', ''].join('\n');

// ─── Helpers ──────────────────────────────────────────────────────────

/** Accept only workspace-relative PDF paths (peer data is untrusted). */
export function safeRelPdfPath(p) {
  if (typeof p !== 'string' || !p || p.includes(':') || p.includes('\0')) return null;
  const clean = path.posix.normalize(p.replace(/\\/g, '/'));
  if (clean.startsWith('/') || clean === '..' || clean.startsWith('../') || !/\.pdf$/i.test(clean)) return null;
  return clean;
}

function ms(value) {
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

/** true when candidate a beats b. Ties on time go to the higher device id. */
function beats(a, b) {
  if (!b) return true;
  return a.ts !== b.ts ? a.ts > b.ts : a.dev > b.dev;
}

function sameContent(row, entry) {
  return FIELDS.every(f => JSON.stringify(row[f] ?? null) === JSON.stringify(entry[f] ?? null));
}

function validEntry(e) {
  return e && typeof e === 'object'
    && typeof e.key === 'string' && UUID_RE.test(e.id || '')
    && typeof e.source === 'string' && e.source.length <= 50
    && typeof e.source_id === 'string' && e.source_id.length <= 255
    && typeof e.title === 'string' && ms(e.updated_at) !== null;
}

async function writeAtomic(file, text) {
  const tmp = `${file}.rie-tmp`;
  await fs.writeFile(tmp, text, 'utf-8');
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    // Windows: the target can be briefly locked by Syncthing's scanner. Retry once.
    if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
    await new Promise(r => setTimeout(r, 300));
    await fs.rename(tmp, file);
  }
}

// ─── Workspace ────────────────────────────────────────────────────────

/**
 * Prepare a sync workspace and copy existing artifacts into it.
 * Copy only: existing files on either side are never overwritten or removed.
 */
export async function prepareWorkspace(newRoot, oldRoot) {
  for (const dir of ['raw_papers', 'analysis', 'documents', MANIFEST_DIR]) {
    await fs.mkdir(path.join(newRoot, dir), { recursive: true });
  }
  const ignoreFile = path.join(newRoot, '.stignore');
  await fs.writeFile(ignoreFile, STIGNORE, { flag: 'wx' }).catch(err => {
    if (err.code !== 'EEXIST') throw err; // keep a user-edited .stignore
  });

  const copied = [];
  if (oldRoot && path.resolve(oldRoot) !== path.resolve(newRoot)) {
    for (const dir of ['raw_papers', 'analysis']) {
      const src = path.join(oldRoot, dir);
      let names = [];
      try { names = await fs.readdir(src); } catch { continue; }
      for (const name of names) {
        const dest = path.join(newRoot, dir, name);
        try {
          await fs.copyFile(path.join(src, name), dest, fs.constants.COPYFILE_EXCL);
          copied.push(`${dir}/${name}`);
        } catch (err) {
          if (err.code !== 'EEXIST' && err.code !== 'EISDIR' && err.code !== 'EPERM') throw err;
        }
      }
    }
  }
  return { copied };
}

/** Syncthing conflict copies anywhere in the workspace (reported, never auto-resolved). */
export async function listConflicts(root) {
  let names = [];
  try { names = await fs.readdir(root, { recursive: true }); } catch { return []; }
  return names
    .map(n => n.replace(/\\/g, '/'))
    .filter(n => n.includes('.sync-conflict-') && !n.startsWith('.stversions/'))
    .slice(0, 200);
}

// ─── Manifests ────────────────────────────────────────────────────────

export async function buildLocalManifest(deviceId, deviceName) {
  const rows = (await query('SELECT * FROM papers')).rows;
  const tombs = (await query('SELECT sync_key, deleted_at FROM sync_tombstones')).rows;
  const papers = rows.map(r => {
    const entry = { key: syncKey(r), id: r.id, source: r.source, source_id: r.source_id };
    for (const f of FIELDS) entry[f] = r[f] ?? null;
    entry.local_pdf_path = safeRelPdfPath(r.local_pdf_path);
    entry.updated_at = new Date(r.updated_at || r.created_at || 0).toISOString();
    return entry;
  }).sort((a, b) => a.key.localeCompare(b.key));
  const tombstones = tombs
    .map(t => ({ key: t.sync_key, deleted_at: new Date(t.deleted_at).toISOString() }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return { schema: SCHEMA_VERSION, deviceId, deviceName, papers, tombstones };
}

/** Write this device's manifest only when its content changed. */
export async function exportManifest(root, deviceId, deviceName) {
  const dir = path.join(root, MANIFEST_DIR);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${deviceId}.json`);
  const text = JSON.stringify(await buildLocalManifest(deviceId, deviceName), null, 1);
  const current = await fs.readFile(file, 'utf-8').catch(() => null);
  if (current === text) return false;
  await writeAtomic(file, text);
  return true;
}

/** Read peer manifests. A truncated or invalid file is reported and skipped, never applied. */
export async function readPeerManifests(root, deviceId) {
  const dir = path.join(root, MANIFEST_DIR);
  let names = [];
  try { names = await fs.readdir(dir); } catch { return { manifests: [], errors: [] }; }
  const manifests = [];
  const errors = [];
  for (const name of names) {
    if (!MANIFEST_NAME_RE.test(name) || name === `${deviceId}.json`) continue;
    try {
      const m = JSON.parse(await fs.readFile(path.join(dir, name), 'utf-8'));
      if (m.schema !== SCHEMA_VERSION) throw new Error(`unsupported schema ${m.schema}`);
      if (`${m.deviceId}.json` !== name) throw new Error('deviceId does not match file name');
      if (!Array.isArray(m.papers) || !Array.isArray(m.tombstones)) throw new Error('missing papers/tombstones');
      manifests.push(m);
    } catch (err) {
      errors.push({ file: name, error: err.message });
    }
  }
  return { manifests, errors };
}

// ─── Reconciliation ───────────────────────────────────────────────────

async function upsertFromEntry(e, ts) {
  const found = await query(
    `SELECT id FROM papers
      WHERE id = $1 OR (source = $2 AND source_id = $3) OR ($4::text IS NOT NULL AND doi = $4)
      ORDER BY (id = $1) DESC, (source = $2 AND source_id = $3) DESC LIMIT 1`,
    [e.id, e.source, e.source_id, e.doi || null]
  );
  const values = [
    e.title, e.abstract ?? null, JSON.stringify(Array.isArray(e.authors) ? e.authors : []),
    Number.isInteger(e.year) ? e.year : null, e.venue ?? null, e.doi || null, e.url ?? null,
    e.pdf_url ?? null, Number.isInteger(e.citation_count) ? e.citation_count : null,
    safeRelPdfPath(e.local_pdf_path), new Date(ts),
  ];
  if (found.rows[0]) {
    // Keep local identity (id, source, source_id). Never erase a DOI or PDF link with null.
    await query(
      `UPDATE papers SET title=$1, abstract=$2, authors=$3, year=$4, venue=$5, doi=COALESCE($6, doi), url=$7,
         pdf_url=$8, citation_count=$9, local_pdf_path=COALESCE($10, local_pdf_path), updated_at=$11
       WHERE id=$12`,
      [...values, found.rows[0].id]
    );
    return 'updated';
  }
  await query(
    `INSERT INTO papers (title, abstract, authors, year, venue, doi, url, pdf_url, citation_count,
       local_pdf_path, updated_at, id, source, source_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [...values, e.id, e.source, e.source_id]
  );
  return 'inserted';
}

/**
 * Merge all peer manifests into the local database, then rewrite the local manifest.
 * Idempotent: a second run with unchanged manifests applies nothing.
 */
export async function reconcile({ root, deviceId, deviceName }) {
  const { manifests, errors } = await readPeerManifests(root, deviceId);
  const applied = { inserted: 0, updated: 0, deleted: 0 };

  // 1. Pick the winning remote state per sync key.
  const winners = new Map();
  for (const m of manifests) {
    for (const e of m.papers) {
      if (!validEntry(e)) { errors.push({ file: `${m.deviceId}.json`, error: `invalid entry ${e?.key ?? '?'}` }); continue; }
      const c = { kind: 'live', ts: ms(e.updated_at), dev: m.deviceId, entry: e };
      if (beats(c, winners.get(e.key))) winners.set(e.key, c);
    }
    for (const t of m.tombstones) {
      if (typeof t?.key !== 'string' || ms(t.deleted_at) === null) continue;
      const c = { kind: 'dead', ts: ms(t.deleted_at), dev: m.deviceId };
      if (beats(c, winners.get(t.key))) winners.set(t.key, c);
    }
  }

  // 2. Local state per sync key.
  const rows = (await query('SELECT * FROM papers')).rows;
  const rowByKey = new Map(rows.map(r => [syncKey(r), r]));
  const tombByKey = new Map((await query('SELECT sync_key, deleted_at FROM sync_tombstones')).rows
    .map(t => [t.sync_key, ms(t.deleted_at)]));

  // 3. Apply a remote winner only when it beats local state and actually differs.
  for (const [key, remote] of winners) {
    const row = rowByKey.get(key);
    const localLive = row ? { kind: 'live', ts: ms(row.updated_at || row.created_at), dev: deviceId } : null;
    const localDead = tombByKey.has(key) ? { kind: 'dead', ts: tombByKey.get(key), dev: deviceId } : null;
    const local = localLive && localDead ? (beats(localLive, localDead) ? localLive : localDead) : (localLive || localDead);

    const differs = remote.kind === 'live'
      ? !(local?.kind === 'live' && sameContent(row, remote.entry))
      : !!row;
    if (!differs || (local && !(remote.ts > local.ts || (remote.ts === local.ts && remote.dev > deviceId)))) continue;

    try {
      if (remote.kind === 'live') {
        applied[await upsertFromEntry(remote.entry, remote.ts)]++;
        await query('DELETE FROM sync_tombstones WHERE sync_key = $1', [key]);
      } else {
        await query('DELETE FROM papers WHERE id = $1', [row.id]);
        await query(
          `INSERT INTO sync_tombstones (sync_key, deleted_at) VALUES ($1, $2)
           ON CONFLICT (sync_key) DO UPDATE SET deleted_at = GREATEST(sync_tombstones.deleted_at, $2)`,
          [key, new Date(remote.ts)]
        );
        applied.deleted++;
      }
    } catch (err) {
      errors.push({ file: `${remote.dev}.json`, error: `${key}: ${err.message}` });
    }
  }

  const manifestWritten = await exportManifest(root, deviceId, deviceName);
  return {
    at: new Date().toISOString(),
    peers: manifests.map(m => ({ deviceId: m.deviceId, deviceName: m.deviceName, papers: m.papers.length })),
    applied,
    errors,
    manifestWritten,
  };
}
