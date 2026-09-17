/* Sync orchestration: fetch -> archive raw -> parse -> write that kind's source
 * -> compile the collection.
 *
 * The only stateful piece of the BGG stack. A sync of thirteen pages takes ten
 * seconds or so, which is too long to hold an HTTP request open for and long
 * enough that the panel should say what it is doing, so POST /api/games/sync
 * starts one and the browser polls GET /api/games/sync for progress.
 */

import fs from 'fs';
import path from 'path';
import * as db from '../database.js';
import * as library from '../games.js';
import * as sources from './sources.js';
import { normalize } from './normalize.js';
import { normalizeCsv } from './csv.js';
import { fetchAllPages, probeCollection } from './geekgroup.js';
import { getAppToken, authHeaders, fetchCollections, redact } from './xmlapi.js';

let syncState = {
  status: 'idle', // idle | running | ok | error
  source: null,
  page: 0,
  pages: 0,
  error: null,
  startedAt: null,
  finishedAt: null
};

export function getSyncStatus() {
  return { ...syncState };
}

export function isSyncing() {
  return syncState.status === 'running';
}

function begin(source) {
  if (syncState.status === 'running') {
    throw new Error('A sync is already running.');
  }
  syncState = {
    status: 'running',
    source,
    page: 0,
    pages: 0,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null
  };
}

function finish(error = null) {
  syncState = {
    ...syncState,
    status: error ? 'error' : 'ok',
    error: error ? error.message : null,
    finishedAt: new Date().toISOString()
  };
}

/**
 * Every successful download ends here: its own source file, then a fresh
 * collection. Only the source of this kind is written -- the other one is read,
 * never replaced -- so no sync can cost another source its data.
 */
function landSource(kind, lib, meta) {
  const players = db.getAllPlayers();
  const written = sources.writeSource(kind, lib, meta);
  sources.compileCollection(players);
  return written;
}

/** Update collection / Refresh: recompile from whatever the sources hold now. */
export function compileNow() {
  return sources.compileCollection(db.getAllPlayers());
}

/**
 * Geekgroup page bodies -> archive -> Geekgroup source -> collection. Shared by
 * the live crawl and by importing a saved .json dump, which are the same data
 * arriving two ways.
 */
export function applyGeekgroupPages(pages, { origin = 'sync', importFile = null, date = new Date() } = {}) {
  const runDir = library.archiveRaw(pages, date);
  const lib = normalize(pages, db.getAllPlayers(), { source: 'geekgroup', syncedAt: date });
  return landSource('geekgroup', lib, { origin, importFile, run: path.basename(runDir), fetchedAt: date });
}

// -------------------------------------------------------------
// LIVE SYNC
// -------------------------------------------------------------

/**
 * Kick off a background sync. Returns immediately with the running status;
 * progress and the outcome are read back through getSyncStatus().
 */
// One place that decides what request the sync replays. A captured request
// wins outright: it carries the POST body and session cookies that the bare
// URL-and-token path cannot reconstruct.
export function resolveRequest() {
  const settings = db.getSettings();
  const captured = settings.bggRequest;

  if (captured?.url) {
    return {
      url: captured.url,
      method: captured.method || 'POST',
      headers: captured.headers || {},
      body: captured.body ?? null,
      token: ''
    };
  }

  const url = settings.bggCollectionUrl || '';
  if (!url) {
    throw new Error('No collection request is configured. Paste one under Settings.');
  }
  return { url, method: 'GET', headers: {}, body: null, token: settings.bggToken || '' };
}

export function startSync() {
  const request = resolveRequest();

  begin('geekgroup');

  // Deliberately not awaited: the caller is an HTTP handler that must answer now.
  (async () => {
    try {
      const pages = await fetchAllPages({
        ...request,
        onProgress: ({ page, pages: total }) => {
          syncState = { ...syncState, page, pages: total };
        }
      });
      applyGeekgroupPages(pages, { origin: 'sync' });
      finish();
    } catch (err) {
      console.error('❌ Collection sync failed:', err.message);
      sources.recordError('geekgroup', err.message);
      finish(err);
    }
  })();

  return getSyncStatus();
}

function linkedBggPlayers() {
  return db.getAllPlayers().filter(p => String(p?.bgg_username || '').trim() && Number(p.bgg_user_id) > 0);
}

/**
 * Sync from BoardGameGeek's XML API2 using BGG_APP_TOKEN. Refuses before
 * starting if the token or at least one linked username is missing, so the
 * HTTP handler can 400 rather than leaving a failed run in the progress poll.
 */
export function startBggSync() {
  authHeaders(getAppToken());
  if (!linkedBggPlayers().length) {
    throw new Error('Link at least one player to a BGG username before syncing from BoardGameGeek.');
  }

  begin('bgg');

  (async () => {
    try {
      const result = await fetchCollections(db.getAllPlayers(), {
        onProgress: ({ page, pages: total }) => {
          syncState = { ...syncState, page, pages: total };
        }
      });
      const date = new Date();
      const runDir = library.archiveRawFiles(result.xmlFiles, date);
      landSource('bgg', result.library, { origin: 'sync', run: path.basename(runDir), fetchedAt: date });
      syncState = { ...syncState, page: result.xmlFiles.length, pages: result.xmlFiles.length };
      finish();
    } catch (err) {
      const message = redact(err.message);
      console.error('❌ BGG XML API sync failed:', message);
      sources.recordError('bgg', message);
      finish(new Error(message));
    }
  })();

  return getSyncStatus();
}

/**
 * Fetch one page and report whether the credentials actually scoped it to this
 * group -- without writing anything. Worth having as its own action because the
 * failure mode is a successful-looking 200.
 */
export async function testConnection() {
  const request = resolveRequest();
  const result = await probeCollection(request);
  const captured = request.method !== 'GET';

  return {
    ...result,
    message: result.ok
      ? `Looks right: ${result.total} games over ${result.pages} ${result.pages === 1 ? 'page' : 'pages'}` +
        (result.members.length ? `, members ${result.members.join(', ')}.` : '.')
      : `That came back with ${result.total} games over ${result.pages} pages, which is a public group rather ` +
        'than yours — the request is not being recognised as signed in. ' +
        (captured
          ? 'The captured session has probably expired; copy the request again from a logged-in tab.'
          : 'Paste the request from your browser (Copy as cURL) rather than just a URL: this API needs the POST body and session cookies.')
  };
}

// -------------------------------------------------------------
// FILE IMPORT
// -------------------------------------------------------------

// JSON API bodies stay at 256 KB (a single page dump is 279 KB). Upload is a
// separate raw-body route with its own cap so that limit can stay small.
// Copying a file into data/bgg-import/ by hand still works.
//
// Two shapes are accepted. The .json pages are what the API answers with and
// carry everything; the .csv export covers the whole collection in one file but
// loses the per-person detail (see csv.js). Geekgroup offers both, so the panel
// takes both rather than making anyone convert one into the other.
const IMPORT_NAME = /^[\w .()-]+\.(json|csv)$/;

export function listImportFiles() {
  const { importDir } = library.getPaths();
  try {
    return fs.readdirSync(importDir)
      .filter(name => IMPORT_NAME.test(name))
      .sort();
  } catch {
    return [];
  }
}

export function saveImportFile(filename, text) {
  const name = String(filename || '').trim();
  if (!name) throw new Error('An import filename is required.');
  if (!IMPORT_NAME.test(name)) {
    throw new Error('Import file must be a .json or .csv file in data/bgg-import/.');
  }
  if (!String(text ?? '')) throw new Error('The upload was empty.');

  const { importDir } = library.getPaths();
  fs.mkdirSync(importDir, { recursive: true });
  const target = path.resolve(importDir, name);
  if (path.relative(path.resolve(importDir), target).startsWith('..')) {
    throw new Error('Import file must be inside the import directory.');
  }
  fs.writeFileSync(target, text, 'utf-8');
  return name;
}

function resolveImport(filename) {
  const name = String(filename || '').trim();
  if (!IMPORT_NAME.test(name)) {
    throw new Error('Import file must be a .json or .csv file in data/bgg-import/.');
  }

  const { importDir } = library.getPaths();
  const target = path.resolve(importDir, name);
  // Belt and braces: the pattern already rejects slashes and "..", but the
  // containment check is what makes that a guarantee rather than a reading.
  if (path.relative(path.resolve(importDir), target).startsWith('..')) {
    throw new Error('Import file must be inside the import directory.');
  }

  try {
    return { name, text: fs.readFileSync(target, 'utf-8') };
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`No import file named "${name}".`, { cause: err });
    throw new Error(`Could not read "${name}": ${err.message}`, { cause: err });
  }
}

/**
 * Load the Geekgroup source from a file in data/bgg-import/ -- the same data a
 * live Geekgroup sync fetches, for when there is no signed-in session to
 * capture. It replaces that source's last download and recompiles.
 * Synchronous: a file read, not a crawl.
 *
 * A .json file may be a single page body or an array of them; a multi-page
 * capture saved as one file is the obvious thing for someone to do.
 */
export function importFromFile(filename) {
  const { name, text } = resolveImport(filename);

  begin('import');
  try {
    const date = new Date();
    let written;
    let pages = 1;

    if (name.toLowerCase().endsWith('.csv')) {
      const lib = normalizeCsv(text, db.getAllPlayers(), { source: 'geekgroup', syncedAt: date });
      const runDir = library.archiveRawText(text, 'csv', date);
      written = landSource('geekgroup', lib, {
        origin: 'import', importFile: name, run: path.basename(runDir), fetchedAt: date
      });
    } else {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw new Error(`"${name}" is not valid JSON.`, { cause: err });
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (!list.some(p => Array.isArray(p?.collection))) {
        throw new Error(`"${name}" does not look like a Geekgroup collection dump.`);
      }
      pages = list.length;
      written = applyGeekgroupPages(list, { origin: 'import', importFile: name, date });
    }

    syncState = { ...syncState, page: pages, pages };
    finish();
    return written;
  } catch (err) {
    finish(err);
    throw err;
  }
}

const KIND_LABEL = { bgg: 'BGG', geekgroup: 'Geekgroup' };

/**
 * Re-read last download: rebuild one source from its newest archived run,
 * without the network, then recompile. What to press after a parser change --
 * artwork, say -- so the fix reaches data already downloaded.
 *
 * Dated by the run, not by now. Re-parsing a ten-day-old download must not let
 * it outrank a two-day-old one from the other source.
 */
export function rereadSource(kind) {
  if (!sources.KINDS.includes(kind)) throw new Error(`Unknown source "${kind}". Expected bgg or geekgroup.`);
  const run = library.listRawRuns(kind)[0];
  if (!run) throw new Error(`No archived ${KIND_LABEL[kind]} download to re-read. Sync it first.`);

  const previous = sources.readSource(kind);
  const lib = sources.parseRun(kind, run, db.getAllPlayers());
  return landSource(kind, lib, {
    origin: 'reread',
    // An import stays attributed to its file across a re-read of the same run.
    importFile: previous?.run === run ? previous.import_file : null,
    run,
    fetchedAt: library.stampToIso(run) || new Date()
  });
}
