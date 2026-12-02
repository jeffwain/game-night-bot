// Feature-level regression tests for the changes in v1.3.0:
// backup tiering, timezone authority, permission gates, autocomplete.
// Run with: npm test
import fs from 'fs';
import assert from 'node:assert/strict';

const DIR = './data-features';
fs.rmSync(DIR, { recursive: true, force: true });
process.env.DB_DIR = DIR;
process.env.TZ = 'America/Chicago';

const db = await import('./database.js');
const { commands, handleAutocomplete } = await import('./commands/index.js');
const { today } = await import('./config.js');

let pass = 0;
const ok = (m) => { console.log('  PASS  ' + m); pass++; };

const backups = (pfx) => fs.existsSync(`${DIR}/backups`)
  ? fs.readdirSync(`${DIR}/backups`).filter(f => f.startsWith(pfx)) : [];

// ---------- 1. BACKUP CHURN ----------
console.log('\n1. Backup tiering');
db.addPlayer('Space Ghost', '1'); db.addPlayer('Zorak', '2');
const rollingAfterRealWrites = backups('db_backup_').length;
assert.equal(rollingAfterRealWrites, 2, 'two distinct writes -> two rolling backups');
ok('distinct writes still produce rolling backups');

// 20 no-op writes: exactly what markGameAsNotified/markGameAsReminded do on
// every scan tick. Under the old scheme these alone wiped all 5 slots.
for (let i = 0; i < 20; i++) db.updateSettings('announcementsChannel', '999');
assert.equal(backups('db_backup_').length, 3,
  `expected 3 rolling backups (2 + the one real settings change), got ${backups('db_backup_').length}`);
ok('20 no-op writes produced 0 extra rolling backups (was: 20)');

assert.equal(backups('db_daily_').length, 1, 'exactly one daily snapshot');
ok('daily tier wrote exactly one snapshot');

// The oldest daily must survive heavy churn -- that is the whole point.
const dailyBefore = fs.readFileSync(`${DIR}/backups/${backups('db_daily_')[0]}`, 'utf-8');
for (let i = 0; i < 30; i++) db.updateSettings('churn', String(i));
assert.equal(backups('db_daily_').length, 1, 'daily tier not churned by 30 real writes');
assert.equal(fs.readFileSync(`${DIR}/backups/${backups('db_daily_')[0]}`, 'utf-8'), dailyBefore,
  'daily snapshot content unchanged');
assert.equal(backups('db_backup_').length, 5, 'rolling tier still capped at 5');
ok('30 real writes rotated rolling (capped 5) but preserved the daily snapshot');

// ---------- 2. TIMEZONE AUTHORITY ----------
console.log('\n2. Timezone is settings-driven, not container-driven');
const chicago = today(0);
db.updateSettings('timezone', 'Pacific/Kiritimati');   // UTC+14
const kiritimati = today(0);
db.updateSettings('timezone', 'Pacific/Niue');         // UTC-11
const niue = today(0);
assert.notEqual(kiritimati, niue, 'opposite ends of the date line must differ');
ok(`today() follows settings.timezone (TZ=America/Chicago -> ${chicago}, Kiritimati -> ${kiritimati}, Niue -> ${niue})`);

db.updateSettings('timezone', 'America/Chicago');
// Calendar math must not drift across a DST boundary.
const { addDaysIso } = await import('./time.js');
assert.equal(addDaysIso('2026-03-07', 7), '2026-03-14', 'spans US DST spring-forward');
assert.equal(addDaysIso('2026-10-31', 7), '2026-11-07', 'spans US DST fall-back');
assert.equal(addDaysIso('2026-12-28', 7), '2027-01-04', 'spans year boundary');
assert.equal(addDaysIso('2028-02-28', 1), '2028-02-29', 'leap day');
ok('addDaysIso survives DST, year rollover, and leap day');

// ---------- 3. PERMISSION GATES ----------
console.log('\n3. Permission gates');
const MANAGE_GUILD = '32', ADMIN = '8';
const byName = Object.fromEntries(commands.map(c => [c.name, c]));
assert.equal(commands.length, 7, 'seven top-level commands');
const expect = { update: MANAGE_GUILD, admin: ADMIN, schedule: null, help: null, player: null, games: null, panel: null };
for (const [name, want] of Object.entries(expect)) {
  const got = byName[name].default_member_permissions ?? null;
  assert.equal(got, want, `${name}: expected ${want}, got ${got}`);
}
const subs = (n) => byName[n].options.filter(o => o.type === 1).map(o => o.name);
assert.deepEqual(subs('update'), ['new', 'add', 'done', 'swap', 'edit', 'clear']);
assert.deepEqual(subs('admin'), ['setup', 'status', 'scan', 'config']);
assert.deepEqual(subs('player'), ['add', 'remove', 'toggle', 'link', 'list']);
ok('top-level commands: /update gated to Manage Server, /admin to Administrator, 5 public');

// The destructive path must be its own verb, never a default argument value.
const updNew = byName.update.options.find(o => o.name === 'new');
assert.equal(updNew.options.find(o => o.name === 'start_date').required, true,
  '/update new must require an explicit start_date');
assert.equal(byName.update.options.find(o => o.name === 'add')
  .options.find(o => o.name === 'start_date').required ?? false, false,
  '/update add start_date stays optional');
ok('/update new requires start_date; the old `mode:new` default-argument footgun is gone');

const gamesOpts = byName.games.options.map(o => o.name);
assert.deepEqual(gamesOpts, ['name', 'expansions', 'owned']);
ok('/games can hide expansions and restrict to currently owned titles');

// ---------- 4. AUTOCOMPLETE ----------
console.log('\n4. Autocomplete');
const acOpts = [];
for (const c of commands) {
  const walk = (opts, path) => (opts || []).forEach(o => {
    if (o.options) walk(o.options, `${path} ${o.name}`);
    if (o.autocomplete) acOpts.push(`${path} ${o.name}`.trim());
  });
  walk(c.options, `/${c.name}`);
}
assert.equal(acOpts.length, 8, `expected 8 autocompleting options, got ${acOpts.length}: ${acOpts}`);
ok('autocomplete enabled on: ' + acOpts.join(', '));

function fakeAc(commandName, optName, value) {
  let captured = null;
  return {
    interaction: {
      commandName,
      options: { getFocused: () => ({ name: optName, value }) },
      respond: (c) => { captured = c; },
    },
    get result() { return captured; },
  };
}

let f = fakeAc('player', 'name', 'gh');
await handleAutocomplete(f.interaction);
assert.deepEqual(f.result.map(c => c.value), ['Space Ghost'], 'substring filter on roster');
ok('/player name: typing "gh" narrows to Space Ghost');

db.createSchedule([{ player_id: 1, game_date: today(3) }, { player_id: 2, game_date: today(10) }]);
f = fakeAc('update', 'player', '');
await handleAutocomplete(f.interaction);
assert.equal(f.result.length, 2);
assert.match(f.result[0].name, /^Space Ghost - /, 'label carries the date');
assert.equal(f.result[0].value, 'Space Ghost', 'value stays the bare name the handler looks up');
ok('/update done player: suggests only pending hosts, labelled with their date');

f = fakeAc('update', 'start_date', '');
await handleAutocomplete(f.interaction);
assert.equal(f.result.length, 25, 'capped at Discord max of 25');
assert.match(f.result[0].name, /^Today - /);
assert.equal(f.result[0].value, today(0));
assert.match(f.result[1].name, /^Tomorrow - /);
ok('/update start_date: offers 25 dates, ISO values, Today/Tomorrow labelled');

f = fakeAc('help', 'nope', 'x');
await handleAutocomplete(f.interaction);
assert.deepEqual(f.result, [], 'unknown command responds empty rather than throwing');
ok('unhandled autocomplete responds empty instead of erroring');

// ---------- 5. CUSTOM ID ROUTER ----------
console.log('\n5. Custom ID router');
const { cid, parseCid } = await import('./customId.js');
const { __routes } = await import('./interactions.js');
const allRoutes = new Set([
  ...__routes.buttonRoutes.keys(),
  ...__routes.selectRoutes.keys(),
  ...__routes.modalRoutes.keys(),
]);

// The exact overlap the old prefix chain depended on check-order to survive.
assert.equal(parseCid('edit_date_7').key, 'edit:datemodal');
assert.equal(parseCid('edit_date_modal_7').key, 'edit:datesubmit');
assert.equal(parseCid('edit_datemenu_7').key, 'edit:datemenu');
ok('edit_date_ / edit_date_modal_ / edit_datemenu_ resolve distinctly, order-independently');

// Every component ID a pre-upgrade message could still carry must land on a
// live route -- otherwise old RSVP buttons go dead the moment the bot restarts.
const legacyIds = [
  'edit_back', 'edit_select_entry', 'edit_entry_7', 'edit_datemenu_7',
  'edit_setdate_7_2026-08-11', 'edit_delete_7', 'edit_date_7', 'edit_host_7',
  'edit_host_select_7', 'edit_date_modal_7',
  'rsvp_going_7', 'rsvp_tentative_7', 'rsvp_out_7',
  'confirm_host_yes_7', 'confirm_host_skip_7',
  'host_action_swap_7', 'host_action_out_7', 'host_action_remove_7',
  'host_select_swap_7',
];
for (const id of legacyIds) {
  assert.ok(allRoutes.has(parseCid(id).key), `legacy id "${id}" -> "${parseCid(id).key}" has no route`);
}
ok(`all ${legacyIds.length} pre-upgrade component IDs still route (buttons already in Discord keep working)`);

// Every ID the bot BUILDS must land on a route too. A button posted into a
// channel with no handler is silent -- it just never does anything.
for (const id of [
  cid('claim', 'take', 7), cid('host', 'out', 7), cid('checkin', 'skip', 7),
  cid('checkin', 'search', 7), cid('checkin', 'pick', 7),
  cid('checkin', 'finish', 7), cid('checkin', 'query', 7), cid('panel', 'open')
]) {
  assert.ok(allRoutes.has(parseCid(id).key), `built id "${id}" has no route`);
}
ok('the open-host-call, skip, and play-picker buttons the bot posts all have live routes');

assert.deepEqual(parseCid('edit_setdate_7_2026-08-11').args, ['7', '2026-08-11'], 'multi-arg legacy id');
assert.equal(parseCid(cid('edit', 'setdate', 7, '2026-08-11')).key, 'edit:setdate', 'new format round-trips');
assert.throws(() => cid('edit', 'setdate', 'x'.repeat(200)), /exceeds 100/, 'over-long IDs throw at build time');
ok('multi-arg IDs round-trip; over-length IDs fail loudly instead of at send time');

// ---------- 6. COMMAND DISPATCH ----------
console.log('\n6. Command dispatch');
const { __commandRoutes, resolveAction } = await import('./commands/index.js');

// Derive every action the slash-command tree can actually produce, and require
// a handler for each. This is what catches "added a subcommand, forgot to wire
// it up" -- which used to surface as a silent no-op in Discord.
const declared = new Set();
for (const cmd of commands) {
  const subs = (cmd.options || []).filter(o => o.type === 1);
  if (subs.length === 0) declared.add(cmd.name);
  else subs.forEach(sub => declared.add(`${cmd.name}:${sub.name}`));
}

const routed = new Set(__commandRoutes.keys());
const missing = [...declared].filter(a => !routed.has(a));
const orphaned = [...routed].filter(a => !declared.has(a));
assert.deepEqual(missing, [], `declared actions with no handler: ${missing}`);
assert.deepEqual(orphaned, [], `handlers for actions that cannot be invoked: ${orphaned}`);
ok(`all ${declared.size} invocable actions have a handler, and no handler is unreachable`);

// resolveAction must agree with those keys for both grouped and flat commands.
const fakeInteraction = (commandName, sub) => ({
  commandName,
  options: { getSubcommand: () => sub }
});
assert.equal(resolveAction(fakeInteraction('update', 'new')), 'update:new');
assert.equal(resolveAction(fakeInteraction('admin', 'config')), 'admin:config');
assert.equal(resolveAction(fakeInteraction('player', 'list')), 'player:list');
assert.equal(resolveAction(fakeInteraction('schedule')), 'schedule');
assert.equal(resolveAction(fakeInteraction('help')), 'help');
assert.equal(resolveAction(fakeInteraction('panel')), 'panel');
ok('resolveAction produces the same keys the dispatch table is built from');

// ---------- 7. PURE FUNCTIONS ----------
// These carry the densest edge cases in the codebase and had no coverage.
console.log('\n7. Date parsing, RSVP phrasing, schedule rippling');

const { parseAndNormalizeDate, chunkToFields } = await import('./format.js');
const { formatRsvpSummaryText } = await import('./rsvp.js');

db.updateSettings('timezone', 'America/Chicago');
const todayIso = today(0);
const thisYear = Number(todayIso.slice(0, 4));

assert.equal(parseAndNormalizeDate('today'), todayIso);
assert.equal(parseAndNormalizeDate('tomorrow'), today(1));
assert.equal(parseAndNormalizeDate('2026-08-11'), '2026-08-11');
assert.equal(parseAndNormalizeDate('2026-8-11'), '2026-08-11', 'single-digit month/day');
assert.equal(parseAndNormalizeDate('08/11/2026'), '2026-08-11', 'US M/D/Y');
assert.equal(parseAndNormalizeDate('2026-02-30'), null, 'rejects a date that does not exist');
assert.equal(parseAndNormalizeDate('nonsense'), null);
assert.equal(parseAndNormalizeDate(''), null);
assert.equal(parseAndNormalizeDate(null), null);
ok('parseAndNormalizeDate handles every format branch and rejects impossible dates');

// The bare M/D branch must roll forward, and must never fall through to
// `new Date()`, which fills in year 2001 for these inputs.
const janFirst = parseAndNormalizeDate('1/1');
assert.match(janFirst, /^\d{4}-01-01$/);
assert.ok(Number(janFirst.slice(0, 4)) >= thisYear, `1/1 resolved to ${janFirst}, before today`);
assert.ok(janFirst >= todayIso, 'a bare M/D must never resolve into the past');
assert.equal(parseAndNormalizeDate('12/31').slice(5), '12-31');
ok('bare M/D rolls forward instead of landing in the past (or in the year 2001)');

// formatRsvpSummaryText: one line per answer, covering the whole rotation.
assert.equal(formatRsvpSummaryText({}), 'No RSVPs yet.');
assert.equal(formatRsvpSummaryText({}, ['a', 'b']), '⏳ **No reply yet:** <@a>, <@b>');
assert.equal(
  formatRsvpSummaryText({ b: 'tentative', d: 'out', e: 'going' }, ['a', 'b', 'c', 'd'], 'a'),
  [
    '✅ **In:** <@a>, <@e>',
    '🤔 **Maybe:** <@b>',
    '❌ **Out:** <@d>',
    '⏳ **No reply yet:** <@c>'
  ].join('\n'),
  'host counts as in, roster order holds, a non-roster clicker is listed after the roster'
);
assert.equal(
  formatRsvpSummaryText({ b: 'going' }, ['a', 'b'], 'a'),
  '✅ **In:** <@a>, <@b>',
  'a full house names everyone instead of collapsing to "Everyone\'s in."'
);
assert.equal(
  formatRsvpSummaryText({ a: 'out' }, ['a', 'b'], 'a'),
  '❌ **Out:** <@a>\n⏳ **No reply yet:** <@b>',
  'a host who said out stays out'
);
ok('formatRsvpSummaryText lists the whole rotation by answer, host in by default');

// setEntryDate: moving an entry onto an occupied date ripples the others
// forward. The loop has a 1000-iteration guard; verify it terminates cleanly
// and never double-books.
db.clearPendingSchedule();
const roster = db.getAllPlayers();
db.createSchedule([0, 1, 2, 3].map((n, i) => ({
  player_id: roster[i % roster.length].id,
  game_date: addDaysIso('2026-09-01', n * 7)
})));
const entries = db.getSchedule().filter(s => s.status === 'pending')
  .sort((a, b) => a.game_date.localeCompare(b.game_date));

// Drop the last entry directly onto the first entry's date.
db.setEntryDate(entries[3].id, entries[0].game_date);
const after = db.getSchedule().filter(s => s.status === 'pending').map(s => s.game_date);
assert.equal(new Set(after).size, after.length, `two entries share a date: ${after.sort()}`);
assert.ok(after.includes('2026-09-01'), 'the entry we moved keeps the date it was given');
ok('setEntryDate ripples collisions forward and never double-books a night');

// postponeGameAndShift is the whole point of the skip rework: a skipped night
// is CANCELLED, not handed to the next host. Everyone keeps their turn and
// their relative position; only the dates move.
db.clearPendingSchedule();
// Roster is Space Ghost, Zorak -- so this rotation is Space Ghost, Zorak, Space Ghost.
db.createSchedule([
  { player_id: roster[0].id, game_date: '2026-10-01' },
  { player_id: roster[1].id, game_date: '2026-10-08' },
  { player_id: roster[0].id, game_date: '2026-10-15' }
]);
const rota = db.getSchedule().filter(s => s.status === 'pending')
  .sort((a, b) => a.game_date.localeCompare(b.game_date));
const namesBefore = rota.map(s => s.playerName);

const skipResult = db.postponeGameAndShift(rota[0].id);
assert.equal(skipResult.intervalDays, 7, 'interval read off the schedule');
assert.equal(skipResult.rescheduled.game_date, '2026-10-08', 'the skipping host takes the next slot');
assert.equal(skipResult.shiftedCount, 2, 'both later nights moved');

const rotaAfter = db.getSchedule().filter(s => s.status === 'pending')
  .sort((a, b) => a.game_date.localeCompare(b.game_date));
assert.deepEqual(rotaAfter.map(s => s.game_date), ['2026-10-08', '2026-10-15', '2026-10-22']);
assert.deepEqual(rotaAfter.map(s => s.playerName), namesBefore, 'skipping must not reorder hosts');
assert.equal(rotaAfter.length, 3, 'nobody loses a turn to a skip');
assert.equal(db.getSchedule().find(s => s.id === rota[0].id).status, 'skipped',
  'the cancelled night is kept as history');
ok('postponeGameAndShift cancels the night and slides the rotation, order intact');

// A claim is a straight two-person trade: the volunteer takes the open date,
// the host who bowed out inherits the volunteer's slot. No other date moves.
const open = db.getSchedule().filter(s => s.status === 'pending')
  .sort((a, b) => a.game_date.localeCompare(b.game_date))[0];
db.openGameForClaim(open.id);
assert.ok(db.getUnclaimedGamesDueBy('2026-10-08').some(s => s.id === open.id),
  'an open night is due once the cutoff reaches its date');
assert.equal(db.getUnclaimedGamesDueBy('2026-10-07').length, 0,
  'an open night is not due before the cutoff reaches it');

// Someone other than the host who bowed out -- claiming your own night is
// rejected, and that rejection is asserted separately below.
const taker = db.getSchedule().filter(s => s.status === 'pending' && s.player_id !== open.player_id)
  .sort((a, b) => a.game_date.localeCompare(b.game_date))[0];
const takerId = taker.player_id;
const claim = db.claimOpenGame(open.id, takerId);
assert.equal(claim.claimed.game_date, '2026-10-08', 'the claimed night keeps its date');
assert.equal(claim.handedOff.game_date, taker.game_date, 'the bailing host takes the volunteer slot');
assert.equal(claim.claimed.playerName, taker.playerName, 'the volunteer is now the host');
assert.deepEqual(
  db.getSchedule().filter(s => s.status === 'pending').map(s => s.game_date).sort(),
  ['2026-10-08', '2026-10-15', '2026-10-22'],
  'a claim moves nobody else'
);
assert.throws(() => db.claimOpenGame(open.id, takerId), /not open for claiming/,
  'a night can only be claimed once');

// The host who bowed out cannot quietly claim their own night back.
const selfOpen = db.getSchedule().filter(s => s.status === 'pending')
  .sort((a, b) => a.game_date.localeCompare(b.game_date))[0];
db.openGameForClaim(selfOpen.id);
assert.throws(() => db.claimOpenGame(selfOpen.id, selfOpen.player_id), /opened this night up/,
  'the bailing host cannot claim their own open night');
db.clearClaim(selfOpen.id);
assert.equal(db.getUnclaimedGamesDueBy('2099-01-01').length, 0, 'clearClaim closes the call');
ok('claimOpenGame trades dates with the volunteer and rejects self-claims');

// chunkToFields: the fix for the ~22-player ceiling.
const longLines = Array.from({ length: 60 }, (_, i) => `**${i + 1}.** Tue, 6/23 — Host: <@283253589525397524>`);
const fields = chunkToFields('Upcoming', longLines);
assert.ok(fields.length > 1, 'a 60-entry rotation must span multiple fields');
for (const f of fields) assert.ok(f.value.length <= 1024, `field ${f.name} is ${f.value.length} chars`);
assert.equal(fields.reduce((n, f) => n + f.value.split('\n').length, 0), 60, 'no lines dropped');
assert.deepEqual(chunkToFields('Empty', [], 'Nothing.'), [{ name: 'Empty', value: 'Nothing.' }]);
const huge = chunkToFields('One', ['x'.repeat(3000)]);
assert.ok(huge[0].value.length <= 1024, 'a single over-long line is truncated, not rejected');
ok('chunkToFields keeps every field under 1024 chars and drops no lines (60 players OK)');

const lib = [
  { id: 1, name: 'Terraforming Mars', original_name: 'Terraforming Mars', published: 2016, is_expansion: false,
    status: { own: [501] }, owner_count: 1, expansions: [{ id: 9, name: 'Terraforming Mars: Hellas & Elysium' }],
    rating: { average: 8.4, group_average: 8.4, bgg_average: 8.3 },
    plays: { last_play: '2020-08-01', total_plays: 12 } },
  { id: 2, name: 'Catan', original_name: 'Die Siedler von Catan', published: 1995, is_expansion: false,
    status: { own: [], prev_owned: [501], wishlist: [502] }, owner_count: 0,
    expansions: [{ id: 8, name: 'Catan: Seafarers' }],
    rating: { average: null, group_average: null, bgg_average: 7.1 },
    plays: { last_play: null, total_plays: 0 } },
  { id: 3, name: 'Catan: Cities & Knights', original_name: 'Catan: Cities & Knights', published: 1998,
    is_expansion: true, status: { own: [501] }, owner_count: 1, expansions: [],
    rating: { average: null, group_average: null, bgg_average: 7.6 },
    plays: { last_play: null, total_plays: 0 } }
];

// ---------- LOGGED PLAYS ----------
// Host check-in asks what got played and posts each one to BGG with the host
// plus everyone who RSVP'd "I'm in". These are the rules that payload is built
// from; the Discord buttons and the HTTP post are wired separately.
console.log('\nLogged plays');
const { attendeesForPlay, searchPlayables, playPayload, parsePlayQuantity } = await import('./plays.js');

const group = [
  { id: 1, name: 'Space Ghost', discord_id: '11', bgg_username: 'ada' },
  { id: 2, name: 'Zorak', discord_id: '22', bgg_username: 'zorak' },
  { id: 3, name: 'Brak', discord_id: '33', bgg_username: null },
  { id: 4, name: 'Dan', discord_id: '44', bgg_username: 'dan' }
];
const night = {
  player_id: 1,
  playerName: 'Space Ghost',
  playerDiscordId: '11',
  rsvps: { 11: 'going', 22: 'going', 33: 'tentative', 44: 'out', 99: 'going' }
};

const table = attendeesForPlay(night, group);
assert.deepEqual(table.map(p => p.name), ['Space Ghost', 'Zorak'],
  'host + I\'m in only; maybes, outs, and strangers off the roster are dropped');
assert.equal(table[0].username, 'ada');
assert.equal(table[1].username, 'zorak');
ok('a logged play seats the host and everyone marked I\'m in');

const hostOut = attendeesForPlay({ ...night, rsvps: { 11: 'out', 22: 'going' } }, group);
assert.deepEqual(hostOut.map(p => p.name), ['Space Ghost', 'Zorak'],
  'the host is on the play even if they RSVP\'d out of their own night');
ok('the host is always on the play');

assert.deepEqual(searchPlayables(lib, 'catan').map(p => p.id), [3],
  'play search skips a title nobody currently owns');
const ownedSeafarers = structuredClone(lib);
ownedSeafarers[1].expansions[0].status = { own: [501] };
ownedSeafarers[1].expansions[0].owner_count = 1;
const playables = searchPlayables(ownedSeafarers, 'seafarers');
assert.equal(playables.length, 1);
assert.equal(playables[0].id, 8, 'picking an expansion logs that id, not the base game');
assert.match(playables[0].label, /Seafarers/);
assert.equal(searchPlayables(lib, 'zzzz').length, 0);
assert.equal(searchPlayables(lib, '').length, 0, 'a blank search is not a dump of the library');
ok('play search treats expansions as their own pick and drops unowned titles');

assert.equal(parsePlayQuantity(''), 1);
assert.equal(parsePlayQuantity('0'), 1);
assert.equal(parsePlayQuantity('3'), 3);
assert.equal(parsePlayQuantity('99'), 99);
assert.equal(parsePlayQuantity('100'), 99);
ok('play quantity is a positive integer, default 1, capped at 99');

const body = playPayload({
  objectId: 13,
  playdate: '2026-09-14',
  location: 'Dice Monster',
  players: table,
  quantity: 3
});
assert.equal(body.action, 'save');
assert.equal(body.objectid, 13);
assert.equal(body.playdate, '2026-09-14');
assert.equal(body.location, 'Dice Monster');
assert.equal(body.quantity, 3);
assert.deepEqual(body.players.map(p => p.username), ['ada', 'zorak']);
ok('the geekplay body names the game, the night, the table, and how many plays');

db.appendSchedule([{ player_id: 1, game_date: '2099-03-01' }]);
const loggedNight = db.getSchedule().find(s => s.game_date === '2099-03-01');
db.appendLoggedPlay(loggedNight.id, { id: 13, name: 'Catan', quantity: 2 });
db.appendLoggedPlay(loggedNight.id, { id: 13, name: 'Catan', quantity: 1 });
db.appendLoggedPlay(loggedNight.id, { id: 8, name: 'Catan: Seafarers' });
const stored = db.getSchedule().find(s => s.id === loggedNight.id).logged_plays;
assert.deepEqual(stored.map(p => ({ id: p.id, quantity: p.quantity })), [
  { id: 13, quantity: 3 },
  { id: 8, quantity: 1 }
]);
ok('picked games persist on the night and a second pick of the same game adds to its quantity');

const { finishLoggedPlays } = await import('./checkin.js');
db.updateSettings('displayName', 'Dice Monster');
db.setRsvp(loggedNight.id, '11', 'going');
const posted = [];
const finished = await finishLoggedPlays(loggedNight.id, {
  logPlaysFn: async (creds, payloads) => {
    posted.push({ creds, payloads });
    return payloads.map(p => ({ ok: true, objectid: p.objectid }));
  }
});
assert.match(finished.skipped, /BGG_PASSWORD/, 'without a BGG login the plays stay local');
assert.equal(posted.length, 0);
db.updateSettings('bggUsername', 'jeff');
const prevPlayPass = process.env.BGG_PASSWORD;
process.env.BGG_PASSWORD = 'secret';
const sent = await finishLoggedPlays(loggedNight.id, {
  logPlaysFn: async (creds, payloads) => {
    posted.push({ creds, payloads });
    return payloads.map(p => ({ ok: true, objectid: p.objectid }));
  }
});
if (prevPlayPass === undefined) delete process.env.BGG_PASSWORD;
else process.env.BGG_PASSWORD = prevPlayPass;
assert.equal(sent.skipped, null);
assert.equal(posted[0].creds.username, 'jeff');
assert.equal(posted[0].payloads.length, 2);
assert.equal(posted[0].payloads[0].location, 'Dice Monster');
assert.equal(posted[0].payloads[0].playdate, '2099-03-01');
assert.equal(posted[0].payloads[0].quantity, 3, 'the stored quantity is what BGG receives');
assert.equal(posted[0].payloads[1].quantity, 1);
ok('finishing check-in posts each picked game with the table, the night\'s date, and its quantity');

db.updateSettings('bggPassword', 'legacy-secret');
assert.equal('bggPassword' in db.getSettings(), false, 'an old db.json password is dropped, not kept');
ok('a leftover settings.bggPassword is stripped on read');

// ---------- /games ----------
// The command and the Games tab must rank identically -- they import the same
// scorer precisely so they cannot drift, and this is what proves the wiring.
console.log('\n/games');
const { searchGames, scoreGame, foldText } = await import('./web/public/search.js');

// Expansions are hidden unless asked for -- the default the command uses.
assert.deepEqual(searchGames(lib, 'catan', { includeExpansions: false }).map(h => h.game.id), [2],
  'an expansion is not a result by default');
assert.deepEqual(searchGames(lib, 'catan', { includeExpansions: true }).map(h => h.game.id), [2, 3],
  'and is one when asked for, ranked below the base game');

// A base game found through its expansion is still the answer, and says so.
const viaExpansion = searchGames(lib, 'seafarers', { includeExpansions: false });
assert.equal(viaExpansion.length, 1, 'an expansion name surfaces its base game even with expansions hidden');
assert.equal(viaExpansion[0].game.id, 2);
assert.equal(viaExpansion[0].matchedExpansion, 'Catan: Seafarers', 'and the match is attributed');

assert.deepEqual(
  searchGames(lib, 'catan', { includeExpansions: false, ownedOnly: true }).map(h => h.game.id),
  [],
  'owned-only drops a base game nobody currently owns'
);
assert.deepEqual(
  searchGames(lib, 'catan', { includeExpansions: true, ownedOnly: true }).map(h => h.game.id),
  [3],
  'but keeps an owned expansion row when expansions are shown'
);
assert.deepEqual(
  searchGames(lib, '', { ownedOnly: true }).map(h => h.game.id),
  [3, 1],
  'a blank owned-only query is the currently-owned library, not everything synced'
);

const viaOwnedExpansion = searchGames(
  [lib[0], { ...lib[1], expansions: [{ id: 8, name: 'Catan: Seafarers', status: { own: [501] }, owner_count: 1 }] }, lib[2]],
  'seafarers',
  { includeExpansions: false, ownedOnly: true }
);
assert.equal(viaOwnedExpansion.length, 1, 'an owned expansion still surfaces its base game when expansions are hidden');
assert.equal(viaOwnedExpansion[0].game.id, 2);
assert.equal(viaOwnedExpansion[0].matchedExpansion, 'Catan: Seafarers');

assert.deepEqual(searchGames(lib, 'trmis').map(h => h.game.id), [1], 'subsequence matching survives the move');
assert.equal(searchGames(lib, 'zzzz').length, 0, 'nonsense matches nothing');
assert.equal(searchGames(lib, '').length, 3, 'a blank query returns everything');
assert.equal(foldText('Pok\u00e9mon Caf\u00e9'), 'pokemon cafe', 'diacritics fold');
assert.ok(scoreGame(lib[0], 'terraforming').score > scoreGame(lib[0], 'mars').score,
  'a prefix beats a mid-word hit');

// ---------- status filtering ----------
// The Games tab filters on any of the ten collection statuses; the Discord
// command still asks the single owned/not question. Both go through here, so
// the two options have to coexist without either quietly winning.
assert.deepEqual(
  searchGames(lib, '', { statuses: ['own'] }).map(h => h.game.id),
  [3, 1],
  'selecting only Owned matches what owned-only has always returned'
);
assert.deepEqual(
  searchGames(lib, '', { statuses: ['prev_owned'] }).map(h => h.game.id),
  [2],
  'a previously-owned game is reachable, and it is not an owned one'
);
assert.deepEqual(
  searchGames(lib, '', { statuses: ['own', 'wishlist'] }).map(h => h.game.id),
  [2, 3, 1],
  'several statuses union rather than intersect'
);
assert.deepEqual(
  searchGames(lib, '', { statuses: [] }).map(h => h.game.id).sort(),
  [1, 2, 3],
  'selecting no status filters nothing out -- an empty chip row is not an empty library'
);
assert.deepEqual(
  searchGames(lib, '', { statuses: ['for_trade'] }).map(h => h.game.id),
  [],
  'a status nobody has selected matches nothing'
);

// A CSV import counts owners without naming them, so own[] is empty while
// owner_count is not. Owned has to keep meaning "we have it" there too.
const counted = [{ ...lib[1], status: { own: [] }, owner_count: 4 }];
assert.deepEqual(
  searchGames(counted, '', { statuses: ['own'] }).map(h => h.game.id),
  [2],
  'an unnamed owner count still counts as owned'
);
assert.deepEqual(
  searchGames(counted, '', { statuses: ['wishlist'] }).map(h => h.game.id),
  [],
  'but that count says nothing about any other status'
);

// The rule owned-only already had: a base game kept because an expansion
// qualifies, so hiding expansions cannot hide the copy on the shelf.
const viaExpansionStatus = searchGames(
  [{ ...lib[1], status: { own: [] }, owner_count: 0,
     expansions: [{ id: 8, name: 'Catan: Seafarers', status: { own: [501] }, owner_count: 1 }] }],
  '',
  { includeExpansions: false, statuses: ['own'] }
);
assert.deepEqual(viaExpansionStatus.map(h => h.game.id), [2],
  'an owned expansion keeps its base game in a status-filtered list');

// Both options at once: the narrower answer wins, not the later one.
assert.deepEqual(
  searchGames(lib, '', { ownedOnly: true, statuses: ['prev_owned'] }).map(h => h.game.id),
  [],
  'ownedOnly and statuses both apply -- neither overrides the other'
);
ok('the Games tab can filter on any collection status without disturbing /games');
ok('the shared scorer hides expansions by default and still finds a base game through one');

// The command reads the library off disk like everything else does.
fs.writeFileSync(`${DIR}/games.json`, JSON.stringify({
  synced_at: new Date().toISOString(),
  source: 'import',
  users: [{ id: 501, username: 'ada', full_name: 'Ada Lovelace', sort_name: 'ada', discord: null, avatar: null }],
  games: lib
}));

const { cmdGames } = await import('./commands/games.js');
function fakeGames(name, expansions, owned) {
  let captured = null;
  return {
    interaction: {
      options: {
        getString: () => name,
        getBoolean: (n) => (n === 'owned' ? owned : expansions)
      },
      reply: (p) => { captured = p; }
    },
    get embed() { return captured.embeds[0].data; }
  };
}

let g = fakeGames('terraforming', null);
await cmdGames(g.interaction);
assert.match(g.embed.title, /matching "terraforming"/);
assert.match(g.embed.footer.text, /Expansions hidden/, 'the default is stated, not silent');
assert.match(g.embed.footer.text, /Owned only/, 'so is the owned-only default');

g = fakeGames('catan', null);
await cmdGames(g.interaction);
assert.match(g.embed.title, /^Nothing matching/, 'owned-only default hides a title nobody owns');

g = fakeGames('catan', null, false);
await cmdGames(g.interaction);
assert.match(g.embed.title, /matching "catan"/, 'owned: false still finds an unowned title');

g = fakeGames('nothing-like-this', null);
await cmdGames(g.interaction);
assert.match(g.embed.title, /^Nothing matching/, 'an empty result says so rather than erroring');
ok('/games replies with an embed, and names its own defaults');

// ---------- RSVP POST -> DAY-BEFORE SUMMARY ----------
console.log('\nRSVP post and the day-before summary');
const { runUpcomingReminderCheck, runAttendanceSummaryCheck, runRsvpPostSweep } = await import('./scanners.js');
const { rosterDiscordIdsForRsvp, buildRsvpEmbed, buildRsvpButtons, buildSummaryEmbed } = await import('./rsvp.js');
const { formatDateBeautiful } = await import('./format.js');

// A stand-in for one Discord channel. Keeps every message, and applies edits
// to it, so a test can read back what a post looks like after a click.
function fakeDiscord() {
  const posts = [];
  const toState = (p) => typeof p === 'string' ? { content: p } : Object.fromEntries(
    Object.entries({
      content: p.content,
      embeds: p.embeds?.map(e => e.data ?? e),
      components: p.components?.map(c => c.toJSON?.() ?? c)
    }).filter(([, v]) => v !== undefined)
  );
  const channel = {
    isTextBased: () => true,
    send: async (payload) => {
      const id = String(posts.length + 1);
      const msg = {
        id,
        channelId: '999',
        url: `https://discord.com/channels/1/999/${id}`,
        content: '',
        embeds: [],
        components: [],
        ...toState(payload),
        edit: async (p) => Object.assign(msg, toState(p))
      };
      posts.push(msg);
      return msg;
    },
    messages: {
      fetch: async (id) => posts.find(m => m.id === id)
        ?? Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10008 }))
    }
  };
  return {
    posts,
    channel,
    channels: { fetch: async () => channel },
    users: { fetch: async () => ({ send: async () => ({}) }) }
  };
}
const entryOn = (date) => db.getSchedule().find(s => s.status === 'pending' && s.game_date === date);
const hostPlayer = db.getAllPlayers().find(p => p.discord_id === '1');
const guest = rosterDiscordIdsForRsvp().find(id => id !== '1');
assert.ok(hostPlayer && guest, 'these tests need the host and one other rotation member');

// Reminder day, both channel settings pointing at the same channel.
db.clearPendingSchedule();
db.createSchedule([{ player_id: hostPlayer.id, game_date: today(3) }]);
let discord = fakeDiscord();
await runUpcomingReminderCheck(discord);
assert.equal(discord.posts.length, 1, 'reminder line and RSVP box share one post');
const reminderPost = discord.posts[0];
assert.match(reminderPost.content, /Game night reminder!.*<@1>/);
assert.equal(reminderPost.embeds[0].title, `Game night RSVP · ${formatDateBeautiful(today(3))}`);
assert.equal(reminderPost.embeds[0].timestamp, undefined, 'no timestamp that moves on every click');
assert.equal(reminderPost.components[0].components.length, 3);
assert.equal(entryOn(today(3)).rsvp_post.message_id, reminderPost.id, 'the post is saved on the night');

// Separate channels still get one post each.
db.updateSettings('notificationsChannel', '998');
db.clearPendingSchedule();
db.createSchedule([{ player_id: hostPlayer.id, game_date: today(3) }]);
discord = fakeDiscord();
await runUpcomingReminderCheck(discord);
assert.equal(discord.posts.length, 2, 'a separate notifications channel still gets its own line');
assert.equal(discord.posts[1].content, '', 'the RSVP box does not repeat the reminder line');
db.updateSettings('notificationsChannel', '');
ok('reminder day is one post when both settings share a channel, with the date in the title');

// Day before: the summary pings who hasn't answered, nudges the host when
// nobody else is in, carries the buttons, and links to the RSVP post.
db.clearPendingSchedule();
db.createSchedule([{ player_id: hostPlayer.id, game_date: today(1) }]);
let rsvpNight = entryOn(today(1));
discord = fakeDiscord();
const rsvpPost = await discord.channel.send({ embeds: [buildRsvpEmbed(rsvpNight)], components: [buildRsvpButtons(rsvpNight.id)] });
db.setPost(rsvpNight.id, 'rsvp', rsvpPost);
await runAttendanceSummaryCheck(discord);
const summaryPost = discord.posts[1];
assert.match(summaryPost.content, new RegExp(`<@${guest}>.*are you in tomorrow\\?`));
assert.match(summaryPost.content, /Nobody else is in yet\. <@1>, still on for tomorrow\?/);
assert.ok(!/<@1>.*are you in/.test(summaryPost.content), 'the host is not asked to RSVP to their own night');
assert.equal(summaryPost.embeds[0].title, `Game night tomorrow · ${formatDateBeautiful(today(1))}`);
assert.match(summaryPost.embeds[0].description, /✅ \*\*In:\*\* <@1>/);
assert.ok(summaryPost.embeds[0].description.includes(`[Original RSVP post](${rsvpPost.url})`));
assert.equal(summaryPost.components[0].components.length, 3, 'you can answer from the summary');
assert.equal(entryOn(today(1)).summary_post.message_id, summaryPost.id);
ok('the day-before summary pings non-responders, nudges a lonely host, and links the RSVP post');

// A click on either post updates both.
const { __routes: rsvpRoutes } = await import('./interactions.js');
const click = (status, message, userId) => rsvpRoutes.buttonRoutes.get(`rsvp:${status}`)({
  deferUpdate: async () => {},
  editReply: (p) => message.edit(p),
  message: { id: message.id },
  user: { id: userId },
  client: discord
}, [String(rsvpNight.id)]);

await click('going', summaryPost, guest);
assert.ok(summaryPost.embeds[0].description.includes(`✅ **In:** <@1>, <@${guest}>`), 'clicked summary updates');
assert.ok(!summaryPost.content.includes(`<@${guest}>`), 'the nudge stops naming someone who answered');
assert.ok(!summaryPost.content.includes('Nobody else is in'), 'and the lonely-host line goes once someone is in');
assert.ok(rsvpPost.embeds[0].description.includes(`<@${guest}>`), 'the RSVP post follows a summary click');

await click('tentative', rsvpPost, guest);
assert.ok(rsvpPost.embeds[0].description.includes(`🤔 **Maybe:** <@${guest}>`), 'clicked RSVP post updates');
assert.ok(summaryPost.embeds[0].description.includes(`🤔 **Maybe:** <@${guest}>`), 'the summary follows an RSVP-post click');
ok('a click on either post updates both');

// A post for a date the night no longer has must not be linked.
rsvpNight = entryOn(today(1));
assert.ok(!buildSummaryEmbed({ ...rsvpNight, rsvp_post: { ...rsvpNight.rsvp_post, game_date: today(5) } })
  .data.description.includes('Original RSVP post'), 'a post for the old date is not linked');

// Nothing closes while the night is still ahead.
assert.equal((await runRsvpPostSweep(discord)).foundCount, 0, 'open posts for an upcoming night stay open');

// The night moves: both posts lose their buttons and say where it went.
db.setEntryDate(rsvpNight.id, today(8));
const sweep = await runRsvpPostSweep(discord);
assert.equal(sweep.foundCount, 2);
for (const post of [rsvpPost, summaryPost]) {
  assert.deepEqual(post.components, [], 'buttons removed');
  assert.equal(post.embeds[0].footer.text, `This night moved to ${formatDateBeautiful(today(8))}.`);
}
assert.equal(summaryPost.content, '', 'the summary stops pinging people about a night that moved');
rsvpNight = db.getSchedule().find(s => s.id === rsvpNight.id);
assert.ok(!rsvpNight.rsvp_post && !rsvpNight.summary_post, 'closed posts are forgotten');

// A post someone deleted is forgotten instead of retried forever.
db.setPost(rsvpNight.id, 'rsvp', { id: 'deleted', channelId: '999', url: 'x' });
db.setEntryDate(rsvpNight.id, today(9));
assert.equal((await runRsvpPostSweep(discord)).foundCount, 1);
assert.ok(!db.getSchedule().find(s => s.id === rsvpNight.id).rsvp_post);
ok('posts close when their night moves, and a deleted post is not retried');

console.log(`\n\u2705 ALL FEATURE TESTS PASSED (${pass} checks) \u2705`);
fs.rmSync(DIR, { recursive: true, force: true });
