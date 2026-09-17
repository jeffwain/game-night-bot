/* Sources -> the collection the Games tab, /games and play logging read.
 *
 * Every download lands in a source of its own (see sources.js), and nothing but
 * this writes data/games.json. That split is the whole fix for a Geekgroup sync
 * wiping the artwork a BGG sync had just fetched: sources can no longer
 * overwrite each other, only be combined.
 *
 * Combining follows two rules, and both exist because neither source is simply
 * "better":
 *
 *   Game-level fields  the first *available* value, newest download first. A
 *                      10-day-old BGG image beats a 2-day-old Geekgroup blank.
 *   Per-person data    for each person and game, whatever the newest source
 *                      that covers that person *and has that game* says. If BGG
 *                      last week says Ada sold Catan, a month-old Geekgroup copy
 *                      that still lists her as owning it does not bring it back;
 *                      if a Geekgroup request filtered to owned games never
 *                      mentions a game, BGG's word on it still stands.
 *
 * Pure: no I/O, no clock beyond the `now` handed in.
 */

const STATUS_KEYS = [
  'own', 'prev_owned', 'for_trade', 'want', 'want_to_play',
  'want_to_buy', 'wishlist', 'preordered', 'has_parts', 'want_parts'
];

const DETAIL_KEYS = [
  'players_min', 'players_max', 'players_best', 'players_recommended',
  'time_min', 'time_max', 'weight', 'rank', 'value'
];
const LIST_DETAILS = new Set(['players_best', 'players_recommended']);

/**
 * Does this value answer the question? Numbers only count above zero: every
 * parser writes 0 for "no answer" somewhere (Geekgroup weight and value, CSV
 * rating_count, BGG group_votes), and a newer source that merely lacks a field
 * must not overwrite a real reading with one.
 */
export function isAvailable(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function emptyStatus() {
  return Object.fromEntries(STATUS_KEYS.map(key => [key, []]));
}

function mean(values) {
  if (!values.length) return null;
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100;
}

function timeOf(source) {
  const t = Date.parse(source?.fetched_at || '');
  return Number.isFinite(t) ? t : -Infinity;
}

// Rows and nested expansions alike become one record per id. A nested entry is
// thinner than a row -- no ratings, plays or details -- which the availability
// rule already handles: what it lacks, another source may supply.
function flatten(games) {
  const records = new Map();
  for (const row of games || []) {
    const id = Number(row?.id);
    if (!Number.isFinite(id)) continue;
    const existing = records.get(id);
    records.set(id, { ...row, id, parent: existing?.parent ?? null });
    for (const child of row.expansions || []) {
      const childId = Number(child?.id);
      if (!Number.isFinite(childId) || childId === id) continue;
      const known = records.get(childId);
      if (known) {
        if (known.parent == null) known.parent = id;
        continue;
      }
      records.set(childId, { ...child, id: childId, parent: id });
    }
  }
  return records;
}

function sortStatus(status) {
  for (const key of STATUS_KEYS) status[key].sort((a, b) => a - b);
  return status;
}

/**
 * @param {object[]} sources  source files ({kind, fetched_at, users, games})
 * @param {object[]} players  db.json roster, for the linked filter and names
 * @returns {object} library payload for data/games.json
 */
export function compile(sources, players = [], { now = new Date() } = {}) {
  const ordered = (sources || [])
    .filter(s => s && Array.isArray(s.games))
    .map(s => ({
      source: s,
      records: flatten(s.games),
      userIds: new Set((s.users || []).map(u => Number(u?.id)).filter(Number.isFinite)),
      usersById: new Map((s.users || []).map(u => [Number(u?.id), u]))
    }))
    .sort((a, b) => timeOf(b.source) - timeOf(a.source));

  // Number(null) is 0 and 0 is finite, so filter on > 0 or an unlinked roster
  // becomes a set of zeroes: non-empty, matching nobody, emptying everything.
  const playerById = new Map();
  for (const p of players || []) {
    const id = Number(p?.bgg_user_id);
    if (Number.isInteger(id) && id > 0) playerById.set(id, p);
  }
  const filtering = playerById.size > 0;
  const considered = filtering
    ? [...playerById.keys()]
    : [...new Set(ordered.flatMap(o => [...o.userIds]))];

  // Newest source first, so the first that lists a person is theirs.
  const coverOf = new Map();
  for (const person of considered) {
    const cover = ordered.find(o => o.userIds.has(person));
    if (cover) coverOf.set(person, cover);
  }

  const ids = new Set(ordered.flatMap(o => [...o.records.keys()]));
  const kept = new Map();

  for (const id of ids) {
    const recs = ordered.map(o => o.records.get(id)).filter(Boolean);
    const first = (get) => {
      for (const rec of recs) {
        const value = get(rec);
        if (isAvailable(value)) return value;
      }
      return null;
    };

    // --- per person -------------------------------------------------------
    const status = emptyStatus();
    const ratingUsers = {};
    const playUsers = {};
    let attributed = false;

    for (const person of considered) {
      // The newest source that covers this person *and has this game*. A source
      // that covers them but lacks the game was not asked about it -- a Geekgroup
      // request filtered to owned games has never heard of what Ada used to own.
      // A game that really changed hands stays in BGG with prev-owned set, so a
      // newer download still overrules an older one wherever both have the game.
      const rec = ordered.find(o => o.userIds.has(person) && o.records.has(id))?.records.get(id);
      if (!rec) continue;
      for (const key of STATUS_KEYS) {
        if ((rec.status?.[key] || []).map(Number).includes(person)) {
          status[key].push(person);
          attributed = true;
        }
      }
      const rated = rec.rating?.users?.[person];
      if (rated !== null && rated !== undefined && Number.isFinite(Number(rated))) {
        ratingUsers[person] = Number(rated);
        attributed = true;
      }
      const played = Number(rec.plays?.users?.[person]);
      if (played > 0) {
        playUsers[person] = played;
        attributed = true;
      }
    }

    // A source with no users -- the CSV -- names nobody, so it cannot say a
    // game is ours; it also cannot be contradicted. It keeps a game alive only
    // while no source that does name people has that game at all.
    const namedSourceHasIt = ordered.some(o => o.userIds.size > 0 && o.records.has(id));
    if (filtering && !attributed && namedSourceHasIt) continue;

    // --- game level ---------------------------------------------------------
    const name = String(first(r => r.name) || `Game ${id}`);
    const details = {};
    for (const key of DETAIL_KEYS) {
      const value = first(r => r.details?.[key]);
      details[key] = value ?? (LIST_DETAILS.has(key) ? [] : null);
    }
    // The group rating and its vote count describe one poll; take them together
    // from whichever source answered, or the count ends up from a different one.
    const groupRec = recs.find(r => isAvailable(r.rating?.group_average));
    const ownCount = status.own.length;

    kept.set(id, {
      id,
      name,
      original_name: String(first(r => r.original_name) || name),
      published: first(r => r.published),
      is_expansion: recs.some(r => r.is_expansion === true),
      image: first(r => r.image),
      thumbnail: first(r => r.thumbnail),
      status: sortStatus(status),
      owner_count: ownCount || (namedSourceHasIt ? 0 : Number(first(r => r.owner_count)) || 0),
      rating: {
        average: mean(Object.values(ratingUsers)),
        bgg_average: first(r => r.rating?.bgg_average),
        group_average: groupRec ? Number(groupRec.rating.group_average) : null,
        rating_count: Number(first(r => r.rating?.rating_count)) || 0,
        group_votes: groupRec ? Number(groupRec.rating.group_votes) || 0 : 0,
        users: ratingUsers
      },
      plays: {
        last_play: first(r => r.plays?.last_play),
        total_plays: Object.keys(playUsers).length
          ? Object.values(playUsers).reduce((a, b) => a + b, 0)
          : Number(first(r => r.plays?.total_plays)) || 0,
        users: playUsers
      },
      details,
      expansions: [],
      parent: first(r => r.parent)
    });
  }

  // Hang each game off its topmost kept ancestor. An expansion of an expansion
  // attaches to the base game rather than vanishing inside a nested entry.
  const rootOf = (game) => {
    const seen = new Set([game.id]);
    let parentId = game.parent;
    let root = null;
    while (parentId != null && kept.has(parentId) && !seen.has(parentId)) {
      root = parentId;
      seen.add(parentId);
      parentId = kept.get(parentId).parent;
    }
    return root;
  };

  const games = [];
  for (const game of kept.values()) {
    const root = rootOf(game);
    if (root != null) {
      kept.get(root).expansions.push({
        id: game.id,
        name: game.name,
        published: game.published,
        thumbnail: game.thumbnail,
        status: game.status
      });
    }
  }
  for (const game of kept.values()) {
    if (rootOf(game) != null) continue;
    const row = { ...game };
    delete row.parent;
    row.expansions.sort((a, b) => a.name.localeCompare(b.name));
    games.push(row);
  }
  games.sort((a, b) => a.name.localeCompare(b.name));

  const users = [];
  for (const person of considered) {
    const record = coverOf.get(person)?.usersById.get(person);
    if (!record) continue;
    const player = playerById.get(person);
    const username = String(record.username || player?.bgg_username || '');
    users.push({
      ...record,
      id: person,
      username,
      full_name: player?.name || record.full_name || username,
      sort_name: record.sort_name || username.toLowerCase(),
      discord: player?.discord_id ? String(player.discord_id) : (record.discord ?? null)
    });
  }
  users.sort((a, b) => String(a.sort_name).localeCompare(String(b.sort_name)));

  const sourceSummary = {};
  for (const { source } of ordered) {
    sourceSummary[source.kind] = { fetched_at: source.fetched_at ?? null, games: source.games.length };
  }

  return {
    synced_at: (now instanceof Date ? now : new Date(now)).toISOString(),
    source: 'compiled',
    sources: sourceSummary,
    users,
    games
  };
}
