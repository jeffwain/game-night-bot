// Compiling the collection from its sources: which value wins, whose data
// counts, and which games survive. Pure -- no files, no clock.
// Run with: npm run test:compile
import assert from 'node:assert/strict';

const { compile, isAvailable } = await import('./bgg/compile.js');

let pass = 0;
const ok = (m) => { console.log('  PASS  ' + m); pass++; };

const STATUS_KEYS = ['own', 'prev_owned', 'for_trade', 'want', 'want_to_play',
  'want_to_buy', 'wishlist', 'preordered', 'has_parts', 'want_parts'];

// A game in the shape every parser writes, with only what a test cares about.
function game(id, over = {}) {
  const status = Object.fromEntries(STATUS_KEYS.map(k => [k, []]));
  return {
    id,
    name: over.name ?? `Game ${id}`,
    original_name: over.original_name ?? over.name ?? `Game ${id}`,
    published: over.published ?? null,
    is_expansion: over.is_expansion ?? false,
    image: over.image ?? null,
    thumbnail: over.thumbnail ?? null,
    status: { ...status, ...(over.status || {}) },
    owner_count: over.owner_count ?? (over.status?.own?.length || 0),
    rating: {
      average: null, bgg_average: null, group_average: null, rating_count: 0, group_votes: 0, users: {},
      ...(over.rating || {})
    },
    plays: { last_play: null, total_plays: 0, users: {}, ...(over.plays || {}) },
    details: {
      players_min: null, players_max: null, players_best: [], players_recommended: [],
      time_min: null, time_max: null, weight: null, rank: null, value: null,
      ...(over.details || {})
    },
    expansions: over.expansions ?? []
  };
}

const user = (id, username) => ({ id, username, full_name: username, sort_name: username, discord: null, avatar: null });
const OLD = '2026-09-06T00:00:00.000Z';
const NEW = '2026-09-14T00:00:00.000Z';
const source = (kind, fetched_at, users, games) => ({ kind, fetched_at, users, games });
const linked = (...ids) => ids.map((id, i) => ({ id: i + 1, name: `Player ${id}`, bgg_user_id: id, discord_id: String(900 + id) }));
const find = (lib, id) => lib.games.find(g => g.id === id);

console.log('\nCompiling the collection');

{
  // The spec's own example: the BGG download is older but has the picture.
  const bgg = source('bgg', OLD, [user(501, 'ada')],
    [game(13, { thumbnail: 'https://img/catan.jpg', status: { own: [501] } })]);
  const gg = source('geekgroup', NEW, [user(501, 'ada')],
    [game(13, { status: { own: [501] } })]);
  assert.equal(find(compile([bgg, gg]), 13).thumbnail, 'https://img/catan.jpg');
  ok('an available value beats a missing one, whichever source is newer');
}

{
  const mk = (bggAt, ggAt) => compile([
    source('bgg', bggAt, [user(501, 'ada')], [game(13, { details: { weight: 2.0 }, status: { own: [501] } })]),
    source('geekgroup', ggAt, [user(501, 'ada')], [game(13, { details: { weight: 2.5 }, status: { own: [501] } })])
  ]);
  assert.equal(find(mk(OLD, NEW), 13).details.weight, 2.5, 'Geekgroup newer: its weight');
  assert.equal(find(mk(NEW, OLD), 13).details.weight, 2.0, 'BGG newer: its weight');
  ok('when both sources have a value, the newer download wins');
}

{
  const lib = compile([
    source('bgg', OLD, [user(501, 'ada')],
      [game(13, { details: { weight: 1.8 }, rating: { rating_count: 3000 }, status: { own: [501] } })]),
    source('geekgroup', NEW, [], [game(13, { details: { weight: 0 }, rating: { rating_count: 0 } })])
  ]);
  assert.equal(find(lib, 13).details.weight, 1.8, 'a zero weight is Geekgroup having no answer');
  assert.equal(find(lib, 13).rating.rating_count, 3000, 'a CSV rating_count of 0 is not a count');
  assert.equal(isAvailable(0), false);
  assert.equal(isAvailable(''), false);
  assert.equal(isAvailable([]), false);
  assert.equal(isAvailable(null), false);
  assert.equal(isAvailable(1995), true);
  assert.equal(isAvailable([4]), true);
  ok('zero, blank and empty are all "no answer"');
}

{
  const lib = compile([
    source('bgg', NEW, [user(501, 'ada')], [game(325, { is_expansion: false, status: { own: [501] } })]),
    source('geekgroup', OLD, [user(501, 'ada')], [game(325, { is_expansion: true, status: { own: [501] } })])
  ]);
  assert.equal(find(lib, 325).is_expansion, true);
  ok('a game is an expansion if any source says so');
}

{
  // Ada sold Catan. BGG (newer) knows; Geekgroup (older) still lists her.
  const lib = compile([
    source('bgg', NEW, [user(501, 'ada')],
      [game(13, { status: { prev_owned: [501] } })]),
    source('geekgroup', OLD, [user(501, 'ada'), user(502, 'grace')],
      [game(13, { status: { own: [501, 502] } })])
  ], linked(501, 502));
  const catan = find(lib, 13);
  assert.deepEqual(catan.status.own, [502],
    'Ada\'s newest source says she does not own it; Grace is only in Geekgroup, so hers still counts');
  assert.deepEqual(catan.status.prev_owned, [501]);
  assert.equal(catan.owner_count, 1);
  ok('per-person data comes from the newest source that covers that person, and only from it');
}

{
  // Persepolis, 16 Sep: the Geekgroup request is filtered to owned games, and
  // its download is a minute newer than BGG's. It covers Ada, but has never
  // heard of the game she used to own. Not being asked is not "no".
  const lib = compile([
    source('bgg', OLD, [user(501, 'ada')], [
      game(13, { status: { own: [501] } }),
      game(50, { thumbnail: 'https://img/sold.jpg', status: { prev_owned: [501] } }),
      game(51, { status: { want_to_play: [501] } })
    ]),
    source('geekgroup', NEW, [user(501, 'ada')], [
      game(13, { status: { own: [501] }, details: { weight: 2.3 } })
    ])
  ], linked(501));
  assert.deepEqual(lib.games.map(g => g.id).sort(), [13, 50, 51],
    'games a newer, filtered source leaves out are still in the collection');
  assert.deepEqual(find(lib, 50).status.prev_owned, [501], 'with the status the older source gave them');
  assert.deepEqual(find(lib, 51).status.want_to_play, [501]);
  assert.equal(find(lib, 13).details.weight, 2.3);
  ok('a newer source that lacks a game does not erase what an older source says about it');
}

{
  const players = linked(501);
  const lib = compile([
    source('bgg', NEW, [user(501, 'ada')], [game(13, { status: { own: [501] } })]),
    source('geekgroup', OLD, [user(501, 'ada'), user(502, 'grace')], [
      game(13, { status: { own: [501, 502] } }),
      game(40, { status: { own: [502] } })
    ])
  ], players);
  assert.deepEqual(lib.users.map(u => u.id), [501], 'only linked players are users');
  assert.deepEqual(find(lib, 13).status.own, [501], 'an unlinked owner is not listed');
  assert.equal(find(lib, 40), undefined, 'a game only an unlinked person has is dropped');
  ok('once anyone is linked, only linked players count, and their games are what is kept');
}

{
  const lib = compile([
    source('geekgroup', OLD, [user(501, 'ada'), user(502, 'grace')], [
      game(13, { status: { own: [501] } }),
      game(40, { status: { own: [502] } })
    ])
  ], []);
  assert.deepEqual(lib.users.map(u => u.id).sort(), [501, 502]);
  assert.ok(find(lib, 40), 'with nobody linked, nothing is filtered out');
  ok('before anyone is linked, everyone counts, so a fresh install is not empty');
}

{
  // A CSV names nobody. Game 77 is only in the CSV, so nothing can disprove it;
  // game 13 is also in BGG, which covers Ada and says she has nothing to do with it.
  const lib = compile([
    source('bgg', NEW, [user(501, 'ada')], [
      game(1, { status: { own: [501] } }),
      game(13, { status: { own: [] } })
    ]),
    source('geekgroup', OLD, [], [
      game(77, { owner_count: 3, details: { weight: 2.2 } }),
      game(13, { owner_count: 2 })
    ])
  ], linked(501));
  const csvOnly = find(lib, 77);
  assert.ok(csvOnly, 'a game only an anonymous source has is kept');
  assert.equal(csvOnly.owner_count, 3, 'and carries the count it came with');
  assert.equal(find(lib, 13), undefined, 'a covering source overrules the CSV for games it has');
  ok('a CSV keeps games no named source has, and only those');
}

{
  const lib = compile([
    source('bgg', NEW, [user(501, 'ada'), user(502, 'grace')], [
      game(13, {
        status: { own: [501, 502] },
        rating: { users: { 501: 8, 502: 6 } },
        plays: { users: { 501: 3, 502: 4 }, total_plays: 999 }
      })
    ])
  ], linked(501, 502));
  const catan = find(lib, 13);
  assert.equal(catan.rating.average, 7);
  assert.deepEqual(catan.rating.users, { 501: 8, 502: 6 });
  assert.equal(catan.plays.total_plays, 7, 'the sum of our plays, not the source\'s group-wide total');
  assert.equal(catan.owner_count, 2);
  ok('averages, play totals and owner counts are recomputed from the merged people');
}

{
  const expansion = { id: 325, name: 'Catan: Seafarers', published: 1997, thumbnail: null, status: { own: [501] } };
  const lib = compile([
    source('bgg', NEW, [user(501, 'ada')], [
      game(13, { name: 'Catan', status: { own: [501] } }),
      game(325, { name: 'Catan: Seafarers', thumbnail: 'https://img/sea.jpg', status: { own: [501] } })
    ]),
    source('geekgroup', OLD, [user(501, 'ada')], [
      game(13, { name: 'Catan', status: { own: [501] }, expansions: [expansion] })
    ])
  ], linked(501));
  assert.equal(find(lib, 325), undefined, 'Seafarers is not its own row');
  const nested = find(lib, 13).expansions;
  assert.deepEqual(nested.map(e => e.id), [325], 'it nests under Catan, as Geekgroup placed it');
  assert.equal(nested[0].thumbnail, 'https://img/sea.jpg', 'with the artwork BGG had for it');
  assert.deepEqual(nested[0].status.own, [501]);

  const orphan = compile([
    source('geekgroup', OLD, [user(501, 'ada')], [
      game(13, { status: { own: [] }, expansions: [expansion] })
    ])
  ], linked(501));
  assert.deepEqual(orphan.games.map(g => g.id), [325],
    'a parent nobody linked has is dropped, and its expansion stands as a row');
  ok('expansions nest under the parent any source gives them, or stand alone');
}

{
  const bgg = source('bgg', NEW, [user(501, 'ada')], [game(13, { status: { own: [501] } })]);
  const gg = source('geekgroup', OLD, [user(501, 'adagg')], [game(13, { status: { own: [501] } })]);
  const before = JSON.stringify([bgg, gg]);
  const lib = compile([bgg, gg], linked(501), { now: new Date('2026-09-16T12:00:00Z') });
  assert.equal(JSON.stringify([bgg, gg]), before, 'sources are not mutated');
  assert.equal(lib.source, 'compiled');
  assert.equal(lib.synced_at, '2026-09-16T12:00:00.000Z');
  assert.deepEqual(lib.sources, {
    bgg: { fetched_at: NEW, games: 1 },
    geekgroup: { fetched_at: OLD, games: 1 }
  });
  const ada = lib.users[0];
  assert.equal(ada.username, 'ada', 'the user record comes from the newest source covering them');
  assert.equal(ada.full_name, 'Player 501', 'and is named as the roster names them');
  assert.equal(ada.discord, '1401', 'the Discord link is the roster\'s');
  ok('the output records its sources and names users from the roster');
}

{
  assert.deepEqual(compile([], []).games, []);
  assert.deepEqual(compile([null, { kind: 'bgg', fetched_at: null }], []).games, [],
    'a source with no download yet is ignored, not an error');
  ok('no sources compiles to an empty collection');
}

console.log(`\n✅ COMPILE TESTS PASSED (${pass} checks) ✅`);
