// Sources, the raw archive, and the order people actually press buttons in.
// A BGG sync followed by a Geekgroup sync (or re-read, or a player link) must
// end with the BGG artwork still in the collection -- it exists nowhere else.
// Run with: npm run test:archive
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DIR = './data-archive-test';
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
process.env.DB_DIR = DIR;

const library = await import('./games.js');
const sources = await import('./bgg/sources.js');
const sync = await import('./bgg/sync.js');

let pass = 0;
const ok = (m) => { console.log('  PASS  ' + m); pass++; };

const BGG_XML = `<?xml version="1.0" encoding="utf-8"?>
<items totalitems="1">
  <item objecttype="thing" objectid="13" subtype="boardgame" collid="1">
    <name sortindex="1">Catan</name>
    <yearpublished>1995</yearpublished>
    <image>https://cf.geekdo-images.com/catan.jpg</image>
    <thumbnail>https://cf.geekdo-images.com/catan-small.jpg</thumbnail>
    <stats minplayers="3" maxplayers="4" minplaytime="60" maxplaytime="120">
      <rating value="8"><average value="7.14"/></rating>
    </stats>
    <status own="1" prevowned="0" fortrade="0" want="0" wanttoplay="0" wanttobuy="0" wishlist="0" preordered="0"/>
    <numplays>5</numplays>
  </item>
</items>`;

// Disagrees with BGG about who owns Catan, and carries what BGG cannot.
const GEEKGROUP_PAGE = {
  pages: 1,
  collection: [{
    id: 13,
    users: { status: { own: [501, 602] }, rated: {}, played: {} },
    group: { rating_avg: 8.4, rating_count: 9 },
    game: {
      id: 13, type: 1, name: 'Catan', originalName: 'Catan', published: 1995,
      players_min: 3, players_max: 4, players_community: { best: [4], recommended: [3, 4] },
      time_min: 60, time_max: 120, weight_avg: 2.31, rank: 420,
      rating_avg: 7.2, rating_count: 3000, worth: { value: 34.5 }, contains: []
    }
  }],
  data: {
    users: [
      { id: 501, name: 'ada', fullname: 'Ada', sortname: 'ada' },
      { id: 602, name: 'stranger', fullname: 'Stranger', sortname: 'stranger' }
    ],
    games: []
  }
};

const CSV = [
  '"Game ID",Name,Expansion,Owners,"Min Players","Max Players","Recommended Players","Best Players","Min Duration","Max Duration",Weight,Plays,"Group Rating","Group Votes","BGG Rating",Rank,"Estimated Value"',
  '13,Catan,-,2,3,4,"3,4",4,60,120,2.31,9,8.4,9,7.1,420,34.5'
].join('\n');

const { rawDir, importDir, libraryPath } = library.getPaths();
const sourcesDir = path.join(DIR, 'sources');

function writeRun(stamp, files) {
  const run = path.join(rawDir, stamp);
  fs.mkdirSync(run, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(run, name), text);
}
const bggRun = () => ({ 'collection-501-ada.xml': BGG_XML });
const geekgroupRun = () => ({ 'page-01.json': JSON.stringify(GEEKGROUP_PAGE) });
const reset = () => {
  for (const p of [rawDir, sourcesDir, importDir]) fs.rmSync(p, { recursive: true, force: true });
  fs.rmSync(libraryPath, { force: true });
};
const catanOf = () => library.readLibrary().games.find(g => g.id === 13);

try {
  console.log('\nRaw archive');

  reset();
  writeRun('2026-09-17T01-09-14-320Z', bggRun());
  writeRun('2026-09-17T01-10-09-858Z', geekgroupRun());
  writeRun('2026-09-16T05-03-31-638Z', { 'page-01.csv': CSV });
  writeRun('2026-09-10T00-00-00-000Z', { 'notes.txt': 'not a run' });
  assert.equal(library.runKind('2026-09-17T01-09-14-320Z'), 'bgg');
  assert.equal(library.runKind('2026-09-17T01-10-09-858Z'), 'geekgroup');
  assert.equal(library.runKind('2026-09-16T05-03-31-638Z'), 'geekgroup', 'a CSV run is Geekgroup');
  assert.equal(library.runKind('2026-09-10T00-00-00-000Z'), null);
  assert.deepEqual(library.listRawRuns('geekgroup'), ['2026-09-17T01-10-09-858Z', '2026-09-16T05-03-31-638Z']);
  assert.equal(library.stampToIso('2026-09-17T01-09-14-320Z'), '2026-09-17T01:09:14.320Z');
  assert.equal(library.stampToIso('page-01'), null);
  ok('runs are classified by what is in them, and their names read back as times');

  reset();
  writeRun('2026-09-17T01-09-14-320Z', bggRun());
  for (let i = 0; i < 5; i += 1) writeRun(`2026-09-18T0${i}-00-00-000Z`, geekgroupRun());
  library.pruneRaw();
  const kept = library.listRawRuns();
  assert.ok(kept.includes('2026-09-17T01-09-14-320Z'), `the only BGG run survives (kept: ${kept.join(', ')})`);
  assert.equal(library.listRawRuns('geekgroup').length, 3);
  assert.equal(kept.length, 4);
  ok('pruning keeps three runs per kind, so Geekgroup syncs cannot evict the BGG run');

  console.log('\nSource store');

  reset();
  assert.throws(() => sources.parseRun('bgg', '2026-09-17T01-09-14-320Z', []), /ENOENT/,
    'parsing a run that is not there throws rather than returning an empty library');
  writeRun('2026-09-17T01-10-09-858Z', geekgroupRun());
  assert.throws(() => sources.parseRun('bgg', '2026-09-17T01-10-09-858Z', []), /no BGG collection files/,
    'and so does parsing a run as the wrong kind');
  ok('parseRun refuses a missing or mismatched run');

  reset();
  writeRun('2026-09-17T01-09-14-320Z', bggRun());
  const lib = sources.parseRun('bgg', '2026-09-17T01-09-14-320Z', []);
  const written = sources.writeSource('bgg', lib, { origin: 'sync', run: '2026-09-17T01-09-14-320Z', fetchedAt: '2026-09-17T01:09:14.320Z' });
  const read = sources.readSource('bgg');
  assert.deepEqual(read, written);
  assert.equal(read.stats.games, 1);
  assert.equal(read.stats.images, 1);
  assert.deepEqual(read.stats.collections, ['ada']);
  assert.equal(read.last_error, null);
  assert.equal(sources.sourceMeta(read).games, undefined, 'meta carries no bulk');
  ok('a source round-trips with the stats Settings shows');

  const before = fs.existsSync(libraryPath) ? fs.readFileSync(libraryPath, 'utf-8') : null;
  sources.recordError('bgg', 'BGG is still queueing that request');
  const failed = sources.readSource('bgg');
  assert.equal(failed.games.length, 1, 'a failed attempt keeps the last download');
  assert.equal(failed.last_error.message, 'BGG is still queueing that request');
  assert.equal(fs.existsSync(libraryPath) ? fs.readFileSync(libraryPath, 'utf-8') : null, before,
    'and does not touch the collection');
  sources.writeSource('bgg', lib, { origin: 'sync' });
  assert.equal(sources.readSource('bgg').last_error, null, 'the next success clears it');
  ok('a failed download is recorded without losing the last good one');

  writeRun('2026-09-17T01-10-09-858Z', geekgroupRun());
  sources.writeSource('geekgroup', sources.parseRun('geekgroup', '2026-09-17T01-10-09-858Z', []), { origin: 'sync' });
  assert.deepEqual(sources.linkCandidates().map(u => u.id).sort(), [501, 602],
    'link candidates are everyone either source knows, unfiltered');
  ok('link candidates come from the sources, not the filtered collection');

  console.log('\nMigration');

  // Persepolis, 16 Sep: BGG at 8:09, Geekgroup at 8:10 overwrote games.json.
  reset();
  writeRun('2026-09-17T01-09-14-320Z', bggRun());
  writeRun('2026-09-17T01-10-09-858Z', geekgroupRun());
  library.writeLibrary({ synced_at: '2026-09-17T01:11:00.521Z', source: 'geekgroup', users: [], games: [{ id: 13, name: 'Catan' }] });

  const migrated = sources.migrate([]);
  assert.deepEqual(migrated, { migrated: true, sources: ['bgg', 'geekgroup'] });
  assert.equal(sources.readSource('bgg').fetched_at, '2026-09-17T01:09:14.320Z', 'dated by the run, not now');
  assert.equal(sources.readSource('bgg').origin, 'reread');
  assert.equal(library.readLibrary().source, 'compiled');
  assert.equal(catanOf().thumbnail, 'https://cf.geekdo-images.com/catan-small.jpg', 'the artwork is back');
  assert.equal(catanOf().details.weight, 2.31, 'with Geekgroup\'s weight alongside');
  ok('first start rebuilds both sources from their runs and compiles: artwork recovered');

  assert.deepEqual(sources.migrate([]), { migrated: false, sources: [] }, 'once is enough');
  ok('migration does nothing once sources exist');

  reset();
  library.writeLibrary({ synced_at: 'x', source: 'import', users: [], games: [{ id: 1, name: 'Kept' }] });
  assert.deepEqual(sources.migrate([]), { migrated: false, sources: [] });
  assert.equal(library.readLibrary().games[0].name, 'Kept', 'with no runs, the old collection is left alone');
  ok('migration with nothing archived leaves the existing collection untouched');

  console.log('\nSyncs write their own source, then compile');

  reset();
  writeRun('2026-09-17T01-09-14-320Z', bggRun());
  sources.migrate([]);
  const bggBefore = fs.readFileSync(path.join(sourcesDir, 'bgg.json'), 'utf-8');

  sync.applyGeekgroupPages([GEEKGROUP_PAGE], { origin: 'sync' });
  assert.equal(fs.readFileSync(path.join(sourcesDir, 'bgg.json'), 'utf-8'), bggBefore,
    'a Geekgroup sync does not write the BGG source');
  assert.equal(sources.readSource('geekgroup').origin, 'sync');
  assert.equal(catanOf().thumbnail, 'https://cf.geekdo-images.com/catan-small.jpg', 'artwork survives');
  assert.equal(catanOf().details.weight, 2.31, 'and the collection updated with no extra step');
  assert.ok(library.listRawRuns('geekgroup').length === 1, 'the pages were archived as a Geekgroup run');
  ok('Sync from Geekgroup writes only its source and recompiles');

  fs.mkdirSync(importDir, { recursive: true });
  fs.writeFileSync(path.join(importDir, 'export.csv'), CSV);
  sync.importFromFile('export.csv');
  const imported = sources.readSource('geekgroup');
  assert.equal(imported.origin, 'import');
  assert.equal(imported.import_file, 'export.csv');
  assert.equal(fs.readFileSync(path.join(sourcesDir, 'bgg.json'), 'utf-8'), bggBefore);
  assert.equal(catanOf().thumbnail, 'https://cf.geekdo-images.com/catan-small.jpg');
  ok('a saved dump loads into the Geekgroup source and recompiles');

  const bggRunName = library.listRawRuns('bgg')[0];
  sources.writeSource('bgg', { users: [], games: [] }, { origin: 'sync', fetchedAt: '2026-09-20T00:00:00.000Z' });
  sync.rereadSource('bgg');
  assert.equal(sources.readSource('bgg').fetched_at, library.stampToIso(bggRunName),
    're-read dates the source by its run, so it cannot pose as the newest download');
  assert.equal(catanOf().thumbnail, 'https://cf.geekdo-images.com/catan-small.jpg', 'and recompiles');
  ok('Re-read last download rebuilds one source from its run and recompiles');

  sources.recordError('geekgroup', 'expired session');
  assert.throws(() => sync.rereadSource('nonsense'), /Unknown source/);
  reset();
  assert.throws(() => sync.rereadSource('bgg'), /No archived BGG download/);
  ok('re-reading an unknown kind, or a kind with no run, is a readable error');

  console.log(`\n✅ ARCHIVE TESTS PASSED (${pass} checks) ✅`);
} finally {
  fs.rmSync(DIR, { recursive: true, force: true });
}
