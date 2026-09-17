/* The source store: data/sources/<kind>.json, one file per download kind.
 *
 * A source is the last successful download of one kind, parsed into the same
 * library shape every parser already writes. Each file is written only by its
 * own kind's actions -- a BGG sync can never touch geekgroup.json or the other
 * way round -- and data/games.json is written only by compileCollection().
 *
 * Before this existed there was one file, and whichever source synced last
 * owned it. That is how a Geekgroup sync wiped the artwork a BGG sync fetched a
 * minute earlier.
 */

import fs from 'fs';
import path from 'path';
import * as library from '../games.js';
import { compile } from './compile.js';
import { normalize } from './normalize.js';
import { normalizeCsv } from './csv.js';
import { parseCollectionXml, parseThingParents, mergeExpansionFlag, toLibrary } from './xmlapi.js';

export const KINDS = ['bgg', 'geekgroup'];

function sourcesDir() {
  return path.join(library.getPaths().dir, 'sources');
}

function assertKind(kind) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown source "${kind}". Expected bgg or geekgroup.`);
  return kind;
}

function sourcePath(kind) {
  return path.join(sourcesDir(), `${assertKind(kind)}.json`);
}

// Same temp+rename as writeLibrary: a crash mid-write keeps the last download.
function writeJson(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf-8');
  fs.renameSync(temp, file);
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function readSource(kind) {
  try {
    return JSON.parse(fs.readFileSync(sourcePath(kind), 'utf-8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`❌ Failed to read ${kind} source:`, err.message);
    return null;
  }
}

function countExpansions(games) {
  return (games || []).reduce((n, g) => n + (g.is_expansion ? 1 : 0) + (g.expansions?.length || 0), 0);
}

/**
 * What the Settings page shows to prove a download worked. Each kind reports
 * the thing only it provides, since "1632 games" alone says nothing about
 * whether the part you synced it for came through.
 */
export function computeStats(kind, lib) {
  const games = lib?.games || [];
  const users = lib?.users || [];
  const base = { games: games.length, expansions: countExpansions(games) };
  if (kind === 'bgg') {
    return {
      ...base,
      collections: users.map(u => u.username).filter(Boolean),
      images: games.filter(g => g.thumbnail || g.image).length
    };
  }
  return {
    ...base,
    members: users.length,
    with_weight: games.filter(g => Number(g.details?.weight) > 0).length,
    with_group_rating: games.filter(g => Number(g.rating?.group_average) > 0).length
  };
}

/**
 * Replace a kind's download. Clears any recorded error: this one worked.
 *
 * @param {'bgg'|'geekgroup'} kind
 * @param {object} lib parsed library payload
 * @param {{origin: 'sync'|'import'|'reread', run?: string|null, fetchedAt?: Date|string, importFile?: string|null}} meta
 */
export function writeSource(kind, lib, { origin, run = null, fetchedAt = new Date(), importFile = null } = {}) {
  const payload = {
    kind: assertKind(kind),
    fetched_at: toIso(fetchedAt) || new Date().toISOString(),
    origin,
    import_file: importFile,
    run,
    stats: computeStats(kind, lib),
    last_error: null,
    users: lib?.users || [],
    games: lib?.games || []
  };
  writeJson(sourcePath(kind), payload);
  return payload;
}

/**
 * Remember a failed attempt without touching the last good download. A sync
 * that errors halfway must not leave the collection worse than it found it.
 */
export function recordError(kind, message, at = new Date()) {
  const existing = readSource(kind) || {
    kind: assertKind(kind), fetched_at: null, origin: null, import_file: null,
    run: null, stats: null, users: [], games: []
  };
  existing.last_error = { at: toIso(at), message: String(message || 'Unknown error') };
  writeJson(sourcePath(kind), existing);
  return existing;
}

/** A source without its bulk, for the API and the Settings page. */
export function sourceMeta(source) {
  if (!source) return null;
  const meta = { ...source };
  delete meta.users;
  delete meta.games;
  return meta;
}

export function allSourceMeta() {
  return Object.fromEntries(KINDS.map(kind => [kind, sourceMeta(readSource(kind))]));
}

/**
 * Everyone either source knows about, unfiltered. The compiled collection only
 * lists linked players, so the Players tab cannot build its "link to BGG
 * account" picker from it -- it would only ever offer accounts already linked.
 */
export function linkCandidates() {
  const byId = new Map();
  const newestFirst = KINDS.map(readSource)
    .filter(Boolean)
    .sort((a, b) => (Date.parse(b.fetched_at || '') || 0) - (Date.parse(a.fetched_at || '') || 0));
  for (const source of newestFirst) {
    for (const user of source.users || []) {
      const id = Number(user?.id);
      if (Number.isFinite(id) && !byId.has(id)) byId.set(id, user);
    }
  }
  return [...byId.values()].sort((a, b) =>
    String(a.sort_name || a.username).localeCompare(String(b.sort_name || b.username)));
}

/**
 * Parse one archived run back into a library, without the network. Used to
 * re-read a source after a parser change, and by migration.
 */
export function parseRun(kind, runName, players = []) {
  assertKind(kind);
  const { rawDir } = library.getPaths();
  const runDir = path.join(rawDir, String(runName));
  const files = fs.readdirSync(runDir).sort();
  const read = name => fs.readFileSync(path.join(runDir, name), 'utf-8');

  if (kind === 'bgg') {
    const collectionXml = files.filter(f => /^collection-.*\.xml$/i.test(f));
    if (!collectionXml.length) throw new Error(`Run ${runName} has no BGG collection files.`);
    const expansionsByUser = new Map();
    for (const name of files.filter(f => /^expansions-.*\.xml$/i.test(f))) {
      const m = name.match(/^expansions-(\d+)-/i);
      expansionsByUser.set(m ? Number(m[1]) : 0, parseCollectionXml(read(name)));
    }
    const collections = collectionXml.map(name => {
      const m = name.match(/^collection-(\d+)-(.+)\.xml$/i);
      const userId = m ? Number(m[1]) : 0;
      return {
        userId,
        username: m ? m[2] : '',
        items: mergeExpansionFlag(parseCollectionXml(read(name)), expansionsByUser.get(userId) || [])
      };
    });
    const parents = new Map();
    for (const name of files.filter(f => /^things-.*\.xml$/i.test(f))) {
      for (const [child, parent] of parseThingParents(read(name))) parents.set(child, parent);
    }
    return toLibrary(collections, players, { parents, source: 'bgg' });
  }

  // A CSV run archives one file; a JSON run archives one per page.
  const csv = files.find(f => /\.csv$/i.test(f));
  if (csv) return normalizeCsv(read(csv), players, { source: 'geekgroup' });
  const pages = files.filter(f => /^page-\d+\.json$/i.test(f)).map(f => JSON.parse(read(f)));
  if (!pages.length) throw new Error(`Run ${runName} has no Geekgroup pages.`);
  return normalize(pages, players, { source: 'geekgroup' });
}

/**
 * Build data/games.json from every source that has a download. The only
 * writer of that file.
 */
export function compileCollection(players = [], { now = new Date() } = {}) {
  const sources = KINDS.map(readSource).filter(s => s?.fetched_at && Array.isArray(s.games));
  const payload = compile(sources, players, { now });
  library.writeLibrary(payload);
  return payload;
}

/**
 * First start after sources existed: rebuild each kind from its newest archived
 * run, then compile once. A library that came from a single mixed file is thus
 * recovered from the raw downloads rather than trusted as-is -- which on an
 * install where a Geekgroup sync overwrote a BGG one brings the artwork back
 * without anyone pressing anything.
 *
 * Does nothing once data/sources/ exists. If no run of either kind survives,
 * the old games.json is left exactly as it was.
 */
export function migrate(players = []) {
  if (fs.existsSync(sourcesDir())) return { migrated: false, sources: [] };

  const created = [];
  for (const kind of KINDS) {
    const run = library.listRawRuns(kind)[0];
    if (!run) continue;
    try {
      const lib = parseRun(kind, run, players);
      writeSource(kind, lib, { origin: 'reread', run, fetchedAt: library.stampToIso(run) });
      created.push(kind);
    } catch (err) {
      console.error(`❌ Could not rebuild the ${kind} source from ${run}:`, err.message);
    }
  }
  if (created.length) compileCollection(players);
  return { migrated: created.length > 0, sources: created };
}
