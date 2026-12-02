/* Game Night control panel. Vanilla ES2022, no build step, no dependencies.
 *
 * Shape of the thing: every mutation POSTs/PATCHes and the server answers with
 * the complete new state, which is then re-rendered wholesale. For a list of a
 * dozen rows that is faster than any diffing scheme and, more to the point, it
 * means the page can never disagree with db.json about what happened.
 *
 * Editing model: a row shows what you scan for -- when, who, who's coming --
 * and the two fields you change most often (date, host) are editable in place.
 * Everything rarer, and everything destructive, lives behind Edit. That keeps
 * five or fifteen rows readable instead of turning the page into a form grid.
 */

import { searchGames, STATUSES, STATUS_LABELS, hasStatus } from './search.js';

// A module, not a classic script, so it can import the shared scorer. Modules
// are strict and deferred by default, which is what the DOMContentLoaded
// wiring at the bottom already assumed.

let state = null;
let proposal = null;
// The game library is fetched separately from the schedule state: it is large,
// it only changes on a sync, and none of the other tabs depend on it.
let library = null;
let gameFilter = '';
let showExpansions = false;
// Which collection statuses the Games tab is showing. Owned alone is the old
// "Owned only" default; an empty set means no status filter at all.
let pickedStatuses = new Set(['own']);
let syncPoll = null;
// True once a field Save changes covers has been edited and not yet saved.
// Every refresh redraws Settings from the server, so while this is set the
// fields keep what was typed instead of snapping back.
let settingsDirty = false;

// ---------------------------------------------------------------- helpers

const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];

// Save and Cancel only light up when there is something to save or discard.
function setSettingsDirty(dirty) {
  settingsDirty = dirty;
  $('#save-settings').disabled = !dirty;
  $('#cancel-settings').disabled = !dirty;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const DAY = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const DAY_YEAR = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

// Parse as local noon, never `new Date(iso)`. The bare string is parsed as UTC
// and renders as the previous day for anyone west of Greenwich -- which is
// every user of this bot, and exactly the class of bug the server side already
// went out of its way to avoid.
function asDate(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}

const isIso = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v));

function prettyDate(iso, withYear = false) {
  if (!isIso(iso)) return String(iso ?? '');
  return (withYear ? DAY_YEAR : DAY).format(asDate(iso));
}

// For full timestamps (a sync, a download), not calendar dates. Slicing the
// first ten characters off one gives the UTC day, which put an 8 PM Chicago
// sync on the following morning.
const TIME = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
function prettyInstant(isoTime, { withTime = false } = {}) {
  const date = new Date(isoTime || '');
  if (!Number.isFinite(date.getTime())) return '';
  const day = DAY_YEAR.format(date);
  return withTime ? `${day}, ${TIME.format(date)}` : day;
}

function dayGap(iso, todayIso) {
  return Math.round((asDate(iso) - asDate(todayIso)) / 86400000);
}

function relativeDays(iso, todayIso) {
  const days = dayGap(iso, todayIso);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  if (days > 1) return `in ${days} days`;
  return `${Math.abs(days)} days ago`;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const capitalize = text => text ? text[0].toUpperCase() + text.slice(1) : text;

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.remove('show'), isError ? 5200 : 2600);
}

// ---------------------------------------------------------------- transport

// Only changes dim the page. Reads are mostly background polls (state every
// 30s, sync progress every 1.5s), and dimming for those made the page blink.
async function api(path, options = {}) {
  const dims = (options.method || 'GET') !== 'GET';
  if (dims) document.body.classList.add('busy');
  try {
    const res = await fetch(`/api/${path}`, {
      method: options.method || 'GET',
      headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.signedOut) {
      window.location.reload();
      throw new Error(data.error || 'Signed out');
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  } finally {
    if (dims) document.body.classList.remove('busy');
  }
}

// Most endpoints answer with the whole state, so a mutation is "call, adopt
// the answer, redraw" with one error path for the lot.
async function mutate(path, options, successMessage) {
  try {
    const next = await api(path, options);
    if (next && next.players) {
      state = next;
      render();
    }
    if (successMessage) toast(successMessage);
    return next;
  } catch (err) {
    toast(err.message, true);
    throw err;
  }
}

async function refresh() {
  try {
    state = await api('state');
    render();
  } catch (err) {
    $('#notices').innerHTML =
      `<div class="mimic-banner mimic-tone-error"><span class="mimic-banner-text">Can't reach the bot: ${esc(err.message)}</span></div>`;
  }
}

// ---------------------------------------------------------------- fragments

function hostOptions(selectedId, { placeholder = null } = {}) {
  const opts = state.players
    .map(p => `<option value="${p.id}"${p.id === selectedId ? ' selected' : ''}>${esc(p.name)}${p.is_active ? '' : ' (benched)'}</option>`)
    .join('');
  return placeholder ? `<option value="">${esc(placeholder)}</option>${opts}` : opts;
}

// Everyone either source knows about. Not library.users: the collection lists
// linked players only, so a picker built from it could never link anyone new.
function linkCandidates() {
  return library?.link_candidates || library?.users || [];
}

// The accounts to choose from are whoever the last collection sync found in
// the group, which beats asking anyone to look up a numeric BGG user id. An
// account already claimed by someone else is left out -- the server rejects a
// double link anyway, and offering it just invites the error.
function bggOptions(player) {
  const users = linkCandidates();
  const taken = new Set(
    state.players.filter(p => p.id !== player.id && p.bgg_user_id).map(p => Number(p.bgg_user_id))
  );
  const linked = player.bgg_user_id ? Number(player.bgg_user_id) : null;

  const options = users
    .filter(u => !taken.has(u.id))
    .map(u => `<option value="${u.id}"${u.id === linked ? ' selected' : ''}>${esc(u.full_name || u.username)} (${esc(u.username)})</option>`);

  // A link that survives a resync the account no longer appears in should stay
  // visible rather than silently resetting to "not linked".
  if (linked && !users.some(u => u.id === linked)) {
    options.unshift(`<option value="${linked}" selected>${esc(player.bgg_username || `BGG ${linked}`)}</option>`);
  }
  if (!options.length) {
    return '<option value="">Sync a collection first</option>';
  }
  return `<option value="">Not linked</option>${options.join('')}`;
}

// Geekgroup fills a dropdown of group members. The BGG XML API path has no
// such list until after the first sync, so a username box is how you link
// someone without a captured Geekgroup request.
function bggField(player) {
  const users = linkCandidates();
  if (users.length) {
    return `<select class="mimic-input" data-act="bgg" aria-label="BGG account for ${esc(player.name)}">${bggOptions(player)}</select>`;
  }
  return `<input class="mimic-input" data-act="bgg-name" value="${esc(player.bgg_username || '')}"
                 placeholder="BGG username" aria-label="BGG username for ${esc(player.name)}"
                 autocomplete="off" spellcheck="false">`;
}

// One row per person in the edit dialog: every linked player in the rotation,
// plus anyone else who replied (a benched player, or a Discord user who isn't
// a player). Picking In / Maybe / Out sets the reply; × clears it.
function replyRows(entry) {
  const replied = new Map(entry.rsvps.map(r => [r.id, r]));
  const people = state.players
    .filter(p => p.discord_id && (p.is_active || replied.has(String(p.discord_id))))
    .map(p => ({ id: String(p.discord_id), name: p.name }));
  for (const r of entry.rsvps) {
    if (!people.some(p => p.id === r.id)) people.push({ id: r.id, name: r.name, unknown: r.source === 'unknown' });
  }
  if (!people.length) return '<span class="row-note">No players have a Discord ID yet.</span>';
  people.sort((a, b) => a.name.localeCompare(b.name));

  const choices = [['going', 'In', 'in'], ['tentative', 'Maybe', 'maybe'], ['out', 'Out', 'out']];
  return people.map(person => {
    const status = replied.get(person.id)?.status;
    const name = `<span class="reply-row-name"${person.unknown ? ' title="Not linked to any player"' : ''}>${esc(person.name)}</span>`;
    const picker = choices.map(([value, label, tone]) => `
        <label class="button-group-option reply-count-${tone}">
          <input type="radio" name="rsvp-${esc(person.id)}" value="${value}" data-rsvp="${esc(person.id)}"${status === value ? ' checked' : ''}>${label}
        </label>`).join('');
    const drop = status
      ? `<button class="reply-drop" data-drop="${esc(person.id)}" aria-label="Clear ${esc(person.name)}'s reply">×</button>`
      : '';
    return `
    <div class="reply-row">
      ${name}
      <div class="button-group" role="radiogroup" aria-label="${esc(person.name)}'s reply">${picker}</div>
      ${drop}
    </div>`;
  }).join('');
}

// Who came to a past night: in and maybe, as plain italic names.
function attendeeNames(rsvps) {
  const came = rsvps.filter(r => r.status === 'going' || r.status === 'tentative');
  return came.length ? came.map(r => r.name).join(', ') : 'No replies';
}

// Reply counts as ringed tokens: "3 in", "1 maybe", "2 out".
function replyTokens(entry) {
  const { going, tentative, out } = entry.counts;
  if (!entry.rsvps.length) return '<span class="row-note">No replies yet</span>';
  const token = (n, kind, word) => n
    ? `<span class="reply-count reply-count-${kind}"><span class="reply-token">${n}</span>${word}</span>`
    : '';
  return `<div class="reply-counts">${token(going, 'in', 'in')}${token(tentative, 'maybe', 'maybe')}${token(out, 'out', 'out')}</div>`;
}

// "Already sent" bookkeeping in a few words: "Host asked. Reminder sent."
function sentNote(entry) {
  const posts = [entry.reminder_sent && 'reminder', entry.summary_sent && 'summary'].filter(Boolean);
  const bits = [];
  if (entry.notified) bits.push('Host asked.');
  if (posts.length) bits.push(`${capitalize(posts.join(' and '))} sent.`);
  return bits.join(' ');
}

const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const MONTH = new Intl.DateTimeFormat(undefined, { month: 'short' });

// The calendar tile at the start of a night's row.
function dateTile(iso, variant = '') {
  const date = asDate(iso);
  return `<div class="date-tile${variant ? ` date-tile-${variant}` : ''}" aria-hidden="true">
      <span class="date-tile-month">${esc(MONTH.format(date))}</span>
      <span class="date-tile-day">${date.getDate()}</span>
    </div>`;
}


// ---------------------------------------------------------------- rendering

function renderUpcoming() {
  const list = $('#upcoming-rows');
  $('#count-upcoming').textContent = state.upcoming.length;

  const noPlayers = state.players.length === 0;
  const noActive = state.players.filter(p => p.is_active).length === 0;

  if (state.upcoming.length === 0) {
    $('#upcoming-sub').textContent = '';
    list.classList.remove('ruled-list');
    list.innerHTML = emptyUpcoming(noPlayers, noActive);
    return;
  }

  const next = state.upcoming[0];
  $('#upcoming-sub').textContent = `${next.host} hosts ${relativeDays(next.game_date, state.today)}.`;
  list.classList.add('ruled-list');

  list.innerHTML = state.upcoming.map(e => {
    const soon = dayGap(e.game_date, state.today) <= 2;
    const when = `${WEEKDAY.format(asDate(e.game_date))}, ${relativeDays(e.game_date, state.today)}.`;
    return `
    <div class="ruled-row" data-id="${e.id}">
      ${dateTile(e.game_date, soon ? 'soon' : '')}
      <div class="ruled-lead">
        <span class="row-title">${esc(e.host)} hosts</span>
        <span class="row-note">${esc(`${when} ${sentNote(e)}`.trim())}</span>
      </div>
      <div class="ruled-cell">${replyTokens(e)}</div>
      <div class="ruled-actions">
        <button class="mimic-button mimic-size-small" data-act="edit"
                aria-label="Edit ${esc(prettyDate(e.game_date))}">Edit</button>
      </div>
    </div>`;
  }).join('');
}

function emptyUpcoming(noPlayers, noActive) {
  if (noPlayers) {
    return `<div class="mimic-empty">
      <p class="mimic-empty-title">Set up your group</p>
      <ol class="empty-steps">
        <li><span class="step-number">1</span>Add your players on the Players tab.</li>
        <li><span class="step-number">2</span>Preview a rotation below to fill the calendar.</li>
        <li><span class="step-number">3</span>Pick the Discord channels under Settings.</li>
      </ol>
      <div class="mimic-empty-actions">
        <button class="mimic-button mimic-button-primary" data-goto="players">Add players</button>
      </div>
    </div>`;
  }
  if (noActive) {
    return `<div class="mimic-empty">
      <p class="mimic-empty-title">Nobody is in the rotation</p>
      <p class="mimic-empty-hint">Every player is benched. Put at least one back in the rotation.</p>
      <div class="mimic-empty-actions">
        <button class="mimic-button mimic-button-primary" data-goto="players">Go to players</button>
      </div>
    </div>`;
  }
  return `<div class="mimic-empty">
    <p class="mimic-empty-title">No nights scheduled</p>
    <p class="mimic-empty-hint">Preview a rotation below to give every player a night.</p>
  </div>`;
}

function renderHistory() {
  const list = $('#history-rows');
  $('#count-history').textContent = state.past.length;

  if (state.past.length === 0) {
    $('#history-sub').textContent = '';
    list.classList.remove('ruled-list');
    list.innerHTML = `<div class="mimic-empty">
      <p class="mimic-empty-title">No past nights yet</p>
      <p class="mimic-empty-hint">Once a night passes it shows up here, ready for an outcome.</p>
    </div>`;
    return;
  }

  const played = state.past.filter(e => e.status === 'completed').length;
  const called = state.past.filter(e => e.status === 'skipped').length;
  $('#history-sub').textContent =
    `${played} played, ${called} called off` +
    (state.unresolved ? `, ${state.unresolved} without an outcome.` : '.');
  list.classList.add('ruled-list');

  const outcome = (value, label, current) =>
    `<option value="${value}"${current === value ? ' selected' : ''}>${label}</option>`;

  list.innerHTML = state.past.map(e => {
    const unresolved = e.status === 'pending';
    return `
    <div class="ruled-row" data-id="${e.id}">
      ${dateTile(e.game_date, 'past')}
      <div class="ruled-lead">
        <span class="row-title">${esc(e.host)} hosted</span>
        <span class="row-note">${esc(`${prettyDate(e.game_date, true)}, ${relativeDays(e.game_date, state.today)}.`)}</span>
      </div>
      <div class="ruled-cell">
        <span class="ruled-label">Outcome</span>
        <div>
          <select class="mimic-input" data-act="status" aria-label="Outcome for ${esc(prettyDate(e.game_date, true))}">
            ${outcome('pending', 'No outcome yet', e.status)}
            ${outcome('completed', 'Played', e.status)}
            ${outcome('skipped', 'Called off', e.status)}
          </select>
          ${unresolved ? '<span class="row-note row-note-maybe">Needs an outcome.</span>' : ''}
        </div>
      </div>
      <div class="ruled-cell">
        <span class="ruled-label">Who came</span>
        <div>
          <span class="row-note">${esc(attendeeNames(e.rsvps))}</span>
          ${e.notes ? `<p>${esc(e.notes)}</p>` : ''}
        </div>
      </div>
      <div class="ruled-actions">
        <button class="mimic-button mimic-size-small" data-act="edit"
                aria-label="Edit ${esc(prettyDate(e.game_date, true))}">Edit</button>
      </div>
    </div>`;
  }).join('');
}

function renderPlayers() {
  const list = $('#player-rows');
  const active = state.players.filter(p => p.is_active).length;
  $('#count-players').textContent = state.players.length;
  $('#players-sub').textContent = state.players.length
    ? `${active} in the rotation${state.players.length > active ? `, ${state.players.length - active} benched` : ''}.`
    : '';

  const counts = new Map();
  for (const e of [...state.upcoming, ...state.past]) {
    counts.set(e.player_id, (counts.get(e.player_id) || 0) + 1);
  }

  if (state.players.length === 0) {
    list.classList.remove('ruled-list');
    list.innerHTML = `<div class="mimic-empty">
      <p class="mimic-empty-title">No players yet</p>
      <p class="mimic-empty-hint">Add everyone who takes a turn hosting. Discord accounts can be linked later.</p>
    </div>`;
  } else {
    list.classList.add('ruled-list');
    const head = `<div class="ruled-row ruled-head" aria-hidden="true">
        <span>Name</span><span>Discord ID</span><span>BGG account</span><span>In rotation</span><span>Nights</span><span></span>
      </div>`;
    list.innerHTML = head + state.players.map(p => `
      <div class="ruled-row" data-id="${p.id}">
        <div class="ruled-cell">
          <span class="ruled-label">Name</span>
          <input class="mimic-input" value="${esc(p.name)}" data-act="name" aria-label="Name" autocomplete="off">
        </div>
        <div class="ruled-cell">
          <span class="ruled-label">Discord ID</span>
          <input class="mimic-input" value="${esc(p.discord_id || '')}" data-act="discord" inputmode="numeric"
                 placeholder="Not linked" aria-label="Discord ID for ${esc(p.name)}" autocomplete="off">
        </div>
        <div class="ruled-cell">
          <span class="ruled-label">BGG account</span>
          ${bggField(p)}
        </div>
        <div class="ruled-cell">
          <span class="ruled-label">In rotation</span>
          <label class="mimic-check">
            <input type="checkbox" data-act="active"${p.is_active ? ' checked' : ''}
                   aria-label="${esc(p.name)} is in the rotation"> ${p.is_active ? 'Yes' : 'Benched'}
          </label>
        </div>
        <div class="ruled-cell">
          <span class="ruled-label">Nights</span>
          <span class="row-number">${counts.get(p.id) || 0}</span>
        </div>
        <div class="ruled-actions">
          <button class="mimic-button mimic-size-small mimic-button-danger" data-act="remove"
                  aria-label="Remove ${esc(p.name)}">Remove</button>
        </div>
      </div>`).join('');
  }

  // Anything that needs a host is meaningless without one.
  const noActive = active === 0;
  $('#add-host').innerHTML = state.players.length
    ? hostOptions(state.players.find(p => p.is_active)?.id)
    : '<option value="">No players yet</option>';
  $('#add-host').disabled = state.players.length === 0;
  $('#add-night').disabled = state.players.length === 0;
  $('#rot-roll').disabled = noActive;
  $('#rot-hint').textContent = noActive
    ? 'Add a player to the rotation first.'
    : `Each of the ${active} active players hosts once, in random order. You check the dates before anything is saved.`;
}

// ---------------------------------------------------------------- games

// The scorer lives in search.js because /games in Discord runs the same one.
// Two implementations would drift, and the difference would show up as "the
// bot found it but the panel didn't", which is nobody's idea of a good time.
function filteredGames() {
  return searchGames(library?.games || [], gameFilter, {
    includeExpansions: showExpansions,
    statuses: [...pickedStatuses]
  }).map(hit => hit.game);
}

// One chip per status, each carrying how many games would match it on its own.
// The count is what makes the row worth having: it says at a glance that
// nobody has anything for trade, without having to click it to find out.
function renderStatusChips() {
  const box = $('#games-statuses');
  if (!box) return;
  const games = library?.games || [];
  const pool = showExpansions ? games : games.filter(g => !g.is_expansion);

  box.innerHTML = STATUSES.map(status => {
    const count = pool.filter(g => hasStatus(g, status)).length;
    const on = pickedStatuses.has(status);
    // A status nobody in the group has is shown, disabled, rather than hidden:
    // a row that changes shape between syncs is harder to read than a grey chip.
    return `<button type="button" class="mimic-toggle-chip" data-status="${status}"
      aria-pressed="${on}" ${count ? '' : 'disabled'}
      title="${count ? `${count} matching` : 'Nobody has this status'}"
      >${esc(STATUS_LABELS[status])}<span class="mimic-toggle-chip-count">${count}</span></button>`;
  }).join('') + `<button type="button" class="mimic-toggle-chip toggle-chip-clear" id="games-status-all"
      ${pickedStatuses.size ? '' : 'disabled'}>Clear</button>`;
}

const rating = value => (value === null || value === undefined ? '–' : Number(value).toFixed(1));

function ownerChips(game) {
  const owners = game.status?.own || [];
  if (!owners.length) {
    // The CSV export counts owners without naming them. Saying "nobody" there
    // would be a plain lie, so report the count and leave it at that.
    const count = game.owner_count || 0;
    return count
      ? `<span class="row-note" title="This import counts owners without naming them">${plural(count, 'owner', 'owners')}</span>`
      : '<span class="row-note">Nobody</span>';
  }
  return owners.map(id => {
    const user = library.users.find(u => u.id === id);
    // Prefer what we call them here. A roster name is shorter and more
    // familiar than "theburghard".
    const player = user && state.players.find(p => Number(p.bgg_user_id) === id);
    const label = player?.name || user?.full_name || user?.username || `BGG ${id}`;
    const avatar = user?.avatar
      ? `<img class="owner-avatar" src="${esc(user.avatar)}" alt="" loading="lazy">`
      : '';
    return `<span class="owner" title="${esc(user?.username || label)}">${avatar}${esc(label)}</span>`;
  }).join('');
}

// A fixed-size box either way: an empty placeholder keeps the rows the same
// height, so a library that is half unillustrated does not look ragged.
function gameThumb(game) {
  const src = game.thumbnail || game.image;
  if (!src) return '<span class="game-thumb" aria-hidden="true"></span>';
  return `<img class="game-thumb" src="${esc(src)}" alt="" loading="lazy" decoding="async">`;
}

// Only worth showing what the row does not already say: owned has its own
// column. The rest read as one italic line, "Wishlist · For trade".
function statusLine(game) {
  return STATUSES
    .filter(status => status !== 'own' && hasStatus(game, status))
    .map(status => STATUS_LABELS[status])
    .join(' · ');
}

function renderGames() {
  const list = $('#game-rows');
  // The library loads on its own schedule, so it can arrive before the first
  // state does. Owner names come from the roster, so wait for both.
  if (!list || !state) return;

  const meta = library?.meta;
  const games = library?.games || [];
  $('#count-games').textContent = games.length;

  const syncing = library?.sync?.status === 'running';
  const running = syncing ? library.sync.source : null;
  const bggReady = Boolean(state?.settings?.bggAppTokenSet);

  // One sync at a time, server-side, so every download button is off while any
  // runs -- and the one that is running says so, on whichever tab it sits.
  const setBusy = (id, busy, label) => {
    const btn = $(id);
    if (!btn) return;
    btn.dataset.label ??= btn.textContent;
    btn.disabled = syncing;
    btn.textContent = busy ? label : btn.dataset.label;
  };
  for (const id of ['#games-sync-bgg', '#collection-sync-bgg']) {
    setBusy(id, running === 'bgg', 'Syncing\u2026');
    const btn = $(id);
    if (!btn) continue;
    btn.disabled = syncing || !bggReady;
    btn.title = bggReady
      ? 'Pull each linked player\'s collection from boardgamegeek.com'
      : 'Set BGG_APP_TOKEN in data/.env to enable this';
  }
  setBusy('#games-sync', running === 'geekgroup', 'Syncing\u2026');
  setBusy('#games-import', running === 'import', 'Loading\u2026');
  if ($('#games-import') && !syncing) $('#games-import').disabled = !(library?.imports || []).length;
  for (const id of ['#games-refresh', '#collection-refresh', '#source-bgg-reread', '#source-geekgroup-reread']) {
    setBusy(id, false, '');
  }
  if (!syncing) {
    $('#source-bgg-reread').disabled = !library?.sources?.bgg?.run;
    $('#source-geekgroup-reread').disabled = !library?.sources?.geekgroup?.run;
  }

  renderStatusChips();
  renderCollectionCard();

  const shown = filteredGames();
  $('#games-sub').textContent = syncing
    ? `Syncing… page ${library.sync.page || 1} of ${library.sync.pages || '?'}`
    : describeLibrary(meta, games.length, shown.length);

  if (!games.length) {
    list.classList.remove('ruled-list');
    list.innerHTML = `<div class="mimic-empty">
      <p class="mimic-empty-title">No games yet</p>
      <p class="mimic-empty-hint">Link players to their BGG accounts, then sync. Geekgroup adds weight, player counts and group ratings.</p>
      <div class="mimic-empty-actions">
        <button class="mimic-button mimic-button-primary" data-goto="settings" data-goto-card="collection-card">Set up the collection</button>
      </div>
    </div>`;
    return;
  }

  if (!shown.length) {
    list.classList.remove('ruled-list');
    const heading = gameFilter ? `Nothing matches “${esc(gameFilter)}”` : 'Nothing to show';
    const hint = showExpansions
      ? 'Expansion names are searched too; a match shows its base game.'
      : 'Expansions are hidden, but a match on one still shows its base game.';
    const only = pickedStatuses.size
      ? ` Showing only ${[...pickedStatuses].map(k => STATUS_LABELS[k]).join(', ')}.`
      : '';
    list.innerHTML = `<div class="mimic-empty">
      <p class="mimic-empty-title">${heading}</p>
      <p class="mimic-empty-hint">${hint}${only}</p>
    </div>`;
    return;
  }

  list.classList.add('ruled-list');
  const head = `<div class="ruled-row ruled-head" aria-hidden="true">
      <span>Name</span><span>Ours</span><span>Group</span><span>BGG</span><span>Owned by</span><span>Last played</span>
    </div>`;

  list.innerHTML = head + shown.map(g => {
    const extras = [
      g.published,
      g.is_expansion ? 'Expansion' : '',
      g.expansions.length ? plural(g.expansions.length, 'expansion', 'expansions') : '',
      statusLine(g)
    ].filter(Boolean).join(' · ');
    return `
    <div class="ruled-row" data-id="${g.id}">
      <div class="game-name">
        ${gameThumb(g)}
        <div>
          <a class="game-title" href="https://boardgamegeek.com/boardgame/${g.id}" target="_blank" rel="noreferrer noopener">${esc(g.name)}</a>
          ${extras ? `<div class="row-note"${g.expansions.length ? ` title="${esc(g.expansions.map(e => e.name).join(', '))}"` : ''}>${esc(extras)}</div>` : ''}
        </div>
      </div>
      <div class="ruled-cell game-rating">
        <span class="ruled-label">Ours</span>
        <span class="row-number">${rating(g.rating.average)}</span>
      </div>
      <div class="ruled-cell game-rating">
        <span class="ruled-label">Group</span>
        <span>${rating(g.rating.group_average)}</span>
      </div>
      <div class="ruled-cell game-rating" title="${g.rating.rating_count} ratings on BGG">
        <span class="ruled-label">BGG</span>
        <span class="row-note">${rating(g.rating.bgg_average)}</span>
      </div>
      <div class="ruled-cell">
        <span class="ruled-label">Owned by</span>
        <div class="owners">${ownerChips(g)}</div>
      </div>
      <div class="ruled-cell" title="${g.plays.total_plays ? plural(g.plays.total_plays, 'play', 'plays') : 'Never logged'}">
        <span class="ruled-label">Last played</span>
        <span class="row-note">${g.plays.last_play ? esc(prettyDate(g.plays.last_play, true)) : 'Never'}</span>
      </div>
    </div>`;
  }).join('');
}

// The Settings card proves each download worked, in terms of what that source
// is for -- a BGG sync is only useful if the box art came through, a Geekgroup
// one if the weights did -- so nobody has to go and look at the Games tab.
const KIND_NAME = { bgg: 'BGG', geekgroup: 'Geekgroup' };
const ORIGIN_LABEL = { sync: 'Synced', import: 'Loaded from', reread: 'Re-read' };

function verifyRows(kind, source) {
  if (!source?.fetched_at) {
    const rows = [['Last download', 'Never']];
    if (source?.last_error) rows.push(['Last attempt failed', source.last_error.message]);
    return rows;
  }
  const st = source.stats || {};
  const origin = source.origin === 'import'
    ? `${ORIGIN_LABEL.import} ${source.import_file || 'a file'}`
    : ORIGIN_LABEL[source.origin] || 'Downloaded';
  const pct = (n) => (st.games ? ` (${Math.round((n / st.games) * 100)}%)` : '');
  const rows = [
    ['Last download', `${prettyInstant(source.fetched_at, { withTime: true })} \u00b7 ${origin}`],
    ['Games', `${st.games ?? 0}${st.expansions ? ` \u00b7 ${plural(st.expansions, 'expansion', 'expansions')}` : ''}`]
  ];
  if (kind === 'bgg') {
    rows.push(['Collections', (st.collections || []).join(', ') || 'None']);
    rows.push(['Box art', `${st.images ?? 0}${pct(st.images ?? 0)}`]);
  } else {
    rows.push(['Members', st.members ? String(st.members) : 'Not named (CSV export)']);
    rows.push(['Weight', `${st.with_weight ?? 0}${pct(st.with_weight ?? 0)}`]);
    rows.push(['Group rating', `${st.with_group_rating ?? 0}${pct(st.with_group_rating ?? 0)}`]);
  }
  if (source.run) rows.push(['Saved as', `data/bgg-raw/${source.run}`]);
  if (source.last_error) {
    rows.push(['Last attempt failed',
      `${prettyInstant(source.last_error.at, { withTime: true })}: ${source.last_error.message}. The download above is still in use.`]);
  }
  return rows;
}

function renderCollectionCard() {
  if (!$('#collection-card') || !state) return;
  const meta = library?.meta;

  for (const kind of ['bgg', 'geekgroup']) {
    const source = library?.sources?.[kind];
    const box = $(`#source-${kind}`);
    box.classList.toggle('failed', Boolean(source?.last_error));
    box.innerHTML = verifyRows(kind, source)
      .map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`)
      .join('');
  }

  $('#collection-sub').textContent = meta?.synced_at
    ? describeLibrary(meta, meta.game_count, meta.game_count)
    : 'Nothing downloaded yet';

  const used = Object.entries(meta?.sources || {})
    .map(([kind, s]) => `${KIND_NAME[kind] || kind} from ${prettyInstant(s.fetched_at, { withTime: true })}`);
  const linked = state.players.filter(p => Number(p.bgg_user_id) > 0).length;
  $('#collection-summary').textContent = meta?.synced_at
    ? `Last updated ${prettyInstant(meta.synced_at, { withTime: true })}` +
      (used.length ? ` from ${used.join(' and ')}` : '') +
      `: ${plural(meta.game_count, 'game', 'games')}, ${meta.image_count} with box art` +
      (linked ? `, for ${plural(linked, 'linked player', 'linked players')}.` : '. Nobody is linked yet, so everyone counts.')
    : 'Nothing to combine yet.';
}

function describeLibrary(meta, total, shown) {
  if (!meta?.synced_at) return '';
  const counted = shown === total
    ? plural(total, 'game', 'games')
    : `${shown} of ${total} games`;
  const bits = [counted];
  if (meta.expansion_count) bits.push(`${meta.expansion_count} expansions`);
  // An old single-source library, from before compiling, still says what it was.
  if (meta.source !== 'compiled') {
    bits.push(`loaded ${prettyInstant(meta.synced_at)}`);
    return bits.join(' \u00b7 ');
  }
  bits.push(`updated ${prettyInstant(meta.synced_at)}`);
  const from = Object.entries(meta.sources || {})
    .map(([kind, s]) => `${KIND_NAME[kind] || kind} ${prettyInstant(s.fetched_at)}`);
  if (from.length) bits.push(from.join(', '));
  return bits.join(' \u00b7 ');
}

async function loadLibrary() {
  try {
    library = await api('games');
    renderGames();
    renderImportOptions();
    // The BGG picker on each player row is built from this list, and the
    // players tab has usually already drawn itself by now.
    if (state) renderPlayers();
    // Pick a sync back up across a page reload: it lives on the server, not here.
    if (library.sync?.status === 'running') watchSync();
  } catch (err) {
    $('#games-sub').textContent = `Could not load the library: ${err.message}`;
  }
}

function renderImportOptions() {
  const select = $('#games-import-file');
  const files = library?.imports || [];
  select.innerHTML = files.length
    ? files.map(f => `<option value="${esc(f)}">${esc(f)}</option>`).join('')
    : '<option value="">No files in data/bgg-import/</option>';
  select.disabled = !files.length;
  $('#games-import').disabled = !files.length;
  $('#games-import-hint').textContent = files.length
    ? `${files.length === 1 ? '1 file' : files.length + ' files'} in data/bgg-import/.`
    : 'No files in data/bgg-import/ yet.';
}

// Sync progress has to be its own timer. The 30s state poll deliberately skips
// a refresh while a field is focused, and the search box is focused exactly
// when someone is most likely watching a sync run.
function watchSync() {
  clearInterval(syncPoll);
  syncPoll = setInterval(async () => {
    try {
      const status = await api('games/sync');
      library.sync = status;
      if (status.status === 'running') return renderGames();

      clearInterval(syncPoll);
      syncPoll = null;
      if (status.status === 'error') toast(status.error, true);
      else toast(`Downloaded from ${KIND_NAME[status.source] || 'the source'} and updated the collection`);
      await loadLibrary();
      refresh();
    } catch {
      clearInterval(syncPoll);
      syncPoll = null;
    }
  }, 1500);
}

function renderSettings() {
  if (!settingsDirty) {
    $('#set-name').value = state.settings.displayName || '';
    $('#set-reminder').value = state.settings.reminderTime || state.reminder.timeLabel;
    $('#set-tz').value = state.settings.timezone || state.timezone;
    $('#set-announce').value = state.settings.announcementsChannel;
    $('#set-notify').value = state.settings.notificationsChannel;
    $('#set-bgg-username').value = state.settings.bggUsername || '';
  }
  $('#settings-hint').textContent =
    `Reminders go out at ${state.reminder.timeLabel} ${state.reminder.timezone}. Saving takes effect straight away.`;

  renderRemoteAccess();

  // The capture carries session cookies, so it is never sent back to the
  // browser -- which leaves an empty box looking identical whether it saved or
  // not. Describe what is stored in words instead.
  const captured = state.settings.bggRequest;
  $('#set-bgg-request').placeholder = captured
    ? 'Saved. Paste a new capture to replace it.'
    : "curl 'https://api.geekgroup.app/api/groups/collection.json' -X POST -H 'Authorization: …' --data-raw '{…}'";

  $('#bgg-request-summary').textContent = captured
    ? `Saved: ${captured.method} ${captured.host}, ${plural(captured.headers.length, 'header', 'headers')}` +
      `${captured.secrets.length ? ` (including ${captured.secrets.join(' and ')})` : ''}` +
      `, ${captured.bodyBytes ? `${captured.bodyBytes}-byte body` : 'no body'}.`
    : 'No request saved yet.';

  $('#bgg-hint').textContent = '';

  const bits = [];
  if (state.settings.bggUsername) bits.push(`Plays will be logged as ${state.settings.bggUsername}`);
  else bits.push('Set a BGG username here');
  bits.push(state.settings.bggPasswordSet
    ? 'password is set in data/.env'
    : 'set BGG_PASSWORD in data/.env');
  $('#bgg-login-hint').textContent = `${bits.join('; ')}.`;

  const s = state.stats;
  $('#storage-hint').textContent =
    `${s.dbPath} · ${plural(s.totalPlayers, 'player', 'players')} · ${plural(s.totalGames, 'night', 'nights')} · ${plural(s.backupCount, 'backup', 'backups')}`;

  if (!$('#tz-list').children.length && typeof Intl.supportedValuesOf === 'function') {
    $('#tz-list').innerHTML = Intl.supportedValuesOf('timeZone')
      .map(tz => `<option value="${esc(tz)}">`).join('');
  }
}

function renderRemoteAccess() {
  const ra = state.remoteAccess || {};
  const urlInput = $('#set-panel-url');
  const accessSelect = $('#set-panel-access');
  const roleWrap = $('#set-panel-role-wrap');
  const roleSelect = $('#set-panel-role');
  if (!urlInput || !accessSelect || !roleSelect) return;

  // Unsaved edits win over the server's copy; see settingsDirty.
  const url = settingsDirty ? urlInput.value : ra.url || '';
  const access = settingsDirty ? accessSelect.value : ra.access || 'everyone';
  const roleId = settingsDirty ? roleSelect.value : ra.roleId || '';
  urlInput.value = url;
  const everyoneOpt = accessSelect.querySelector('option[value="everyone"]');
  if (everyoneOpt) {
    everyoneOpt.textContent = ra.guildName ? `Everyone in ${ra.guildName}` : 'Everyone in the server';
  }
  accessSelect.value = access;

  const roles = ra.roles || [];
  const opts = [];
  if (roles.length) {
    opts.push('<option value="">Choose a role…</option>');
    if (roleId && !roles.some(r => r.id === roleId)) {
      opts.push(`<option value="${esc(roleId)}">Deleted role (${esc(roleId)})</option>`);
    }
    for (const r of roles) {
      opts.push(`<option value="${esc(r.id)}">${esc(r.name)}</option>`);
    }
  } else if (roleId) {
    opts.push(`<option value="${esc(roleId)}">Role ${esc(roleId)}</option>`);
  } else {
    opts.push(ra.guildName
      ? `<option value="">No custom roles in ${esc(ra.guildName)}</option>`
      : '<option value="">Connect bot &amp; set announcements channel first</option>');
  }
  roleSelect.innerHTML = opts.join('');
  roleSelect.value = roleId;

  roleWrap.hidden = access !== 'role';

  const editable = ra.editable !== false;
  urlInput.disabled = !editable;
  accessSelect.disabled = !editable;
  roleSelect.disabled = !editable;

  const sub = $('#remote-access-sub');
  if (sub) {
    if (!ra.url) sub.textContent = 'Home network only.';
    else if (ra.access === 'off' || ra.roleMissing) sub.textContent = 'Off.';
    else sub.textContent = 'On.';
  }

  const note = $('#remote-access-note');
  if (note) {
    let text = '';
    if (!editable) {
      text = 'Change these from your home network.';
    } else if (ra.roleMissing) {
      text = roleId
        ? 'That role no longer exists in Discord. Remote sign-in is off until you pick another.'
        : 'Pick a role. Remote sign-in is off until you do.';
    } else if (ra.url && !state.settings.announcementsChannel) {
      text = 'Set an announcements channel above so the bot knows which Discord server to check.';
    } else if (ra.url && !state.botConnected) {
      text = 'The bot is offline, so remote sign-in waits until it reconnects.';
    }
    note.textContent = text;
    note.hidden = !text;
  }
}

// Only things you can act on. The bot's connection state lives in the header,
// where it is always visible and costs no vertical space.
function renderNotices() {
  const notice = (text, action, label) => `<div class="mimic-banner mimic-tone-warning">
      <span class="mimic-banner-text">${text}</span>
      <span class="mimic-banner-actions">
        <button class="mimic-button mimic-size-small" data-goto="${action}">${label}</button>
      </span>
    </div>`;
  const notes = [];
  if (state.unresolved) {
    notes.push(notice(`${plural(state.unresolved, 'past night needs', 'past nights need')} an outcome.`, 'history', 'Resolve'));
  }
  if (state.players.length > 0 && !state.settings.announcementsChannel) {
    notes.push(notice('No announcements channel is set, so nothing gets posted to Discord.', 'settings', 'Set one'));
  }
  $('#notices').innerHTML = notes.join('');
}

function render() {
  const name = state.displayName || 'Game Night';
  $('#app-name').textContent = name;
  if (document.title !== name) document.title = name;

  $('#bot-state').innerHTML = state.botConnected
    ? '<span class="app-status-dot app-status-on"></span>Bot online'
    : '<span class="app-status-dot app-status-off"></span>Bot offline';
  $('#bot-state').title = state.botConnected
    ? 'Connected to Discord.'
    : 'Not connected to Discord. Edits still save, but nothing will be announced until it reconnects.';
  $('#clock').textContent = `${prettyDate(state.today)} · ${state.timezone}`;
  const sessionInfo = $('#session-info');
  if (sessionInfo) {
    if (state.session) {
      $('#session-user').textContent = `Signed in as ${state.session.displayName}`;
      sessionInfo.hidden = false;
    } else {
      sessionInfo.hidden = true;
    }
  }

  renderNotices();
  renderUpcoming();
  renderHistory();
  renderPlayers();
  renderGames();
  renderSettings();

  if (!proposal && !$('#rot-start').dataset.touched) prefillRotation();
  if (!$('#add-date').value) $('#add-date').value = state.today;
}

// ---------------------------------------------------------------- editor

let editingId = null;

function openEditor(id) {
  const entry = [...state.upcoming, ...state.past].find(e => e.id === id);
  if (!entry) return;
  editingId = id;

  $('#editor-title').textContent = prettyDate(entry.game_date);
  $('#editor-sub').textContent = `${entry.host} hosts.`;

  const outcome = (value, label) =>
    `<option value="${value}"${entry.status === value ? ' selected' : ''}>${label}</option>`;
  const sent = (id, on, label) =>
    `<label class="mimic-check"><input type="checkbox" id="${id}"${on ? ' checked' : ''}> ${label}</label>`;

  $('#editor-body').innerHTML = `
    <div class="form-row">
      <div class="mimic-field form-field-date">
        <label class="mimic-field-label" for="ed-date">Date</label>
        <input class="mimic-input" type="date" id="ed-date" value="${esc(entry.game_date)}">
      </div>
      <div class="mimic-field">
        <label class="mimic-field-label" for="ed-host">Host</label>
        <select class="mimic-input" id="ed-host">${hostOptions(entry.player_id)}</select>
      </div>
      <div class="mimic-field">
        <label class="mimic-field-label" for="ed-status">Outcome</label>
        <select class="mimic-input" id="ed-status">
          ${outcome('pending', 'No outcome yet')}
          ${outcome('completed', 'Played')}
          ${outcome('skipped', 'Called off')}
        </select>
      </div>
    </div>

    <div class="mimic-field">
      <label class="mimic-field-label" for="ed-notes">Notes</label>
      <textarea class="mimic-input" id="ed-notes" maxlength="2000"
                placeholder="What got played, who came, or why it was called off">${esc(entry.notes)}</textarea>
    </div>

    <div class="step">
      <div class="step-head"><h3 class="step-title">Replies</h3></div>
      <div class="reply-rows" id="ed-rsvps">${replyRows(entry)}</div>
    </div>

    <div class="step">
      <div class="step-head"><h3 class="step-title">Already sent</h3></div>
      <p class="form-hint">Untick one to let the bot send it again.</p>
      <div class="check-row">
        ${sent('ed-notified', entry.notified, 'Host asked')}
        ${sent('ed-reminder', entry.reminder_sent, 'Reminder posted')}
        ${sent('ed-summary', entry.summary_sent, 'Summary posted')}
      </div>
    </div>

    ${entry.status === 'pending' ? `
    <div class="step">
      <div class="step-head"><h3 class="step-title">Call this night off</h3></div>
      <p class="form-hint">${esc(entry.host)} keeps their turn and takes the next slot. Every later night moves one interval later.</p>
      <div class="form-actions">
        <button class="mimic-button" id="ed-skip">Call off and shift the rotation</button>
      </div>
    </div>` : ''}
  `;

  // RSVP edits apply immediately -- they are their own endpoints, and batching
  // them into Save would mean re-implementing the merge on the client. Only
  // the replies redraw, so unsaved edits elsewhere in the dialog survive.
  // On failure they redraw too, putting back what is actually stored.
  const redrawReplies = () => {
    const fresh = [...state.upcoming, ...state.past].find(e => e.id === id);
    if (fresh) $('#ed-rsvps').innerHTML = replyRows(fresh);
  };
  $('#ed-rsvps').onchange = ev => {
    const discordId = ev.target.dataset?.rsvp;
    if (!discordId) return;
    mutate(`schedule/${id}/rsvp`, {
      method: 'POST',
      body: { discord_id: discordId, status: ev.target.value }
    }, 'Reply set').catch(() => {}).finally(redrawReplies);
  };
  $('#ed-rsvps').onclick = ev => {
    const discordId = ev.target.dataset?.drop;
    if (!discordId) return;
    mutate(`schedule/${id}/rsvp/${discordId}`, { method: 'DELETE' }, 'Reply cleared')
      .catch(() => {}).finally(redrawReplies);
  };

  const skip = $('#ed-skip');
  if (skip) {
    skip.onclick = async () => {
      if (!confirm(`Call off ${prettyDate(entry.game_date)}?\n\n${entry.host} keeps their turn and every later night moves forward.`)) return;
      await mutate(`schedule/${id}/postpone`, { method: 'POST' }, 'Night called off, rotation shifted');
      $('#editor').close();
    };
  }

  $('#editor').showModal();
}

async function saveEditor() {
  const id = editingId;
  const entry = [...state.upcoming, ...state.past].find(e => e.id === id);
  if (!entry) return;

  const body = {
    player_id: Number($('#ed-host').value),
    status: $('#ed-status').value,
    notes: $('#ed-notes').value,
    flags: {
      notified: $('#ed-notified').checked,
      reminder_sent: $('#ed-reminder').checked,
      summary_sent: $('#ed-summary').checked
    }
  };
  // setEntryDate refuses non-pending entries, so only send a date change when
  // there actually is one -- otherwise editing the notes on a played night
  // would fail on a date that never moved.
  if ($('#ed-date').value !== entry.game_date) body.game_date = $('#ed-date').value;

  await mutate(`schedule/${id}`, { method: 'PATCH', body }, 'Saved');
  $('#editor').close();
}

async function deleteFromEditor() {
  const id = editingId;
  const entry = [...state.upcoming, ...state.past].find(e => e.id === id);
  if (!entry) return;
  if (!confirm(`Delete ${prettyDate(entry.game_date, true)} (${entry.host})?\n\nEvery other date stays where it is. This cannot be undone.`)) return;
  await mutate(`schedule/${id}`, { method: 'DELETE' }, 'Night deleted');
  $('#editor').close();
}

// ---------------------------------------------------------------- rotation

function prefillRotation() {
  api('suggest-next-date').then(s => {
    if ($('#rot-start').dataset.touched) return;
    $('#rot-start').value = s.start_date;
    $('#rot-interval').value = s.interval_days;
  }).catch(() => {});
}

function renderProposal() {
  const host = $('#rot-preview');
  if (!proposal) { host.innerHTML = ''; return; }

  const clash = proposal.some(p => p.collides);
  host.innerHTML = `
    <div class="step-head"><h3 class="step-title">Proposed rotation</h3></div>
    <p class="form-hint">${plural(proposal.length, 'night', 'nights')}, not saved yet.</p>
    <div class="ruled-list proposal-list">
      ${proposal.map((p, i) => `
        <div class="ruled-row">
          <div class="ruled-cell">
            <input class="mimic-input" type="date" value="${esc(p.game_date)}" data-prop-date="${i}"
                   aria-label="Date for proposed night ${i + 1}">
          </div>
          <div class="ruled-cell">
            <select class="mimic-input" data-prop-host="${i}"
                    aria-label="Host for proposed night ${i + 1}">${hostOptions(p.player_id)}</select>
          </div>
          <div class="ruled-cell">${p.collides ? '<span class="row-note row-note-out">Date already taken.</span>' : ''}</div>
          <div class="ruled-actions">
            <button class="mimic-button mimic-size-small mimic-button-quiet" data-prop-drop="${i}"
                    aria-label="Remove proposed night ${i + 1}">Remove</button>
          </div>
        </div>`).join('')}
    </div>
    <div class="form-actions">
      <button class="mimic-button mimic-button-primary" id="rot-append"${clash ? ' disabled' : ''}>Add to schedule</button>
      <button class="mimic-button" id="rot-reroll">Reroll</button>
      <button class="mimic-button mimic-button-danger" id="rot-replace"${clash ? ' disabled' : ''}>Replace all upcoming</button>
      <button class="mimic-button mimic-button-quiet" id="rot-discard">Discard</button>
    </div>
    <p class="form-hint">${clash
      ? 'A date is already taken. Change it or remove that night.'
      : 'Add keeps the nights already scheduled. Replace clears every upcoming night first; past nights stay.'}</p>`;
}

async function rollRotation() {
  try {
    const res = await api('schedule/randomize', {
      method: 'POST',
      body: { start_date: $('#rot-start').value, interval_days: Number($('#rot-interval').value) }
    });
    proposal = res.proposal;
    renderProposal();
    $('#rot-preview').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (err) {
    toast(err.message, true);
  }
}

async function commitRotation(mode) {
  await mutate('schedule/commit', {
    method: 'POST',
    body: { mode, entries: proposal.map(p => ({ player_id: p.player_id, game_date: p.game_date })) }
  }, mode === 'replace' ? 'Schedule replaced' : 'Rotation added');
  proposal = null;
  renderProposal();
  delete $('#rot-start').dataset.touched;
  prefillRotation();
}

function recheckCollisions() {
  const taken = new Set(state.upcoming.map(e => e.game_date));
  const seen = new Set();
  for (const p of proposal) {
    p.collides = taken.has(p.game_date) || seen.has(p.game_date);
    seen.add(p.game_date);
  }
}

// ---------------------------------------------------------------- tabs

function showTab(name) {
  $$('.app-tab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $$('main > section').forEach(s => { s.hidden = s.id !== `tab-${name}`; });
}

// Land on one card inside a tab. The tab has only just been un-hidden, so wait a
// frame for it to have a layout to scroll to; the brief highlight is what tells
// you which of several cards you were sent to.
function focusCard(id) {
  const card = document.getElementById(id);
  if (!card) return;
  requestAnimationFrame(() => {
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.setAttribute('tabindex', '-1');
    card.focus({ preventScroll: true });
    card.classList.remove('flash');
    void card.offsetWidth; // restart the animation if it is sent here twice
    card.classList.add('flash');
    // A timer rather than animationend: with reduced motion there is no
    // animation to end, and the highlight would otherwise never clear.
    clearTimeout(focusCard._timer);
    focusCard._timer = setTimeout(() => card.classList.remove('flash'), 1600);
  });
}

// ---------------------------------------------------------------- wiring

document.addEventListener('DOMContentLoaded', () => {
  // The sticky bars on Games and Settings sit just under the sticky tab strip,
  // whose height changes when its tabs wrap or the text size changes. The
  // exact height, not offsetHeight: that rounds, and at display scaling like
  // 125% the rounding left a gap the rows showed through.
  const tabsBar = $('.app-tabs-bar');
  new ResizeObserver(() => {
    const height = tabsBar.getBoundingClientRect().height;
    document.documentElement.style.setProperty('--app-tabs-block-size', `${height}px`);
  }).observe(tabsBar);

  $$('.app-tab').forEach(btn => {
    btn.onclick = () => showTab(btn.dataset.tab);
    // Left/right arrows move between tabs, which is what a tablist should do.
    btn.onkeydown = ev => {
      const dir = ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowLeft' ? -1 : 0;
      if (!dir) return;
      ev.preventDefault();
      const all = $$('.app-tab');
      const next = all[(all.indexOf(btn) + dir + all.length) % all.length];
      next.focus();
      showTab(next.dataset.tab);
    };
  });

  // Any button anywhere can send you to a tab.
  document.addEventListener('click', ev => {
    const link = ev.target.closest('[data-goto]');
    const to = link?.dataset.goto;
    if (!to) return;
    showTab(to);
    if (link.dataset.gotoCard) focusCard(link.dataset.gotoCard);
    else $(`#tab-${to}`).focus();
  });


  // --- upcoming ---
  $('#upcoming-rows').onclick = ev => {
    const button = ev.target.closest('button[data-act="edit"]');
    if (button) openEditor(Number(button.closest('.ruled-row').dataset.id));
  };

  $('#add-night').onclick = () => {
    const date = $('#add-date').value;
    if (!date) return toast('Pick a date first', true);
    mutate('schedule/commit', {
      method: 'POST',
      body: { mode: 'append', entries: [{ player_id: Number($('#add-host').value), game_date: date }] }
    }, 'Night added');
  };

  // --- history ---
  $('#history-rows').onchange = ev => {
    if (ev.target.dataset.act !== 'status') return;
    const id = Number(ev.target.closest('.ruled-row').dataset.id);
    mutate(`schedule/${id}`, { method: 'PATCH', body: { status: ev.target.value } }, 'Outcome recorded');
  };
  $('#history-rows').onclick = ev => {
    const button = ev.target.closest('button[data-act="edit"]');
    if (button) openEditor(Number(button.closest('.ruled-row').dataset.id));
  };

  // --- players ---
  $('#player-rows').onchange = ev => {
    const row = ev.target.closest('.ruled-row');
    if (!row) return;
    const id = Number(row.dataset.id);
    const act = ev.target.dataset.act;
    if (act === 'name') mutate(`players/${id}`, { method: 'PATCH', body: { name: ev.target.value } }, 'Renamed');
    if (act === 'discord') mutate(`players/${id}`, { method: 'PATCH', body: { discord_id: ev.target.value.trim() } }, 'Discord link updated');
    if (act === 'active') mutate(`players/${id}`, { method: 'PATCH', body: { is_active: ev.target.checked } },
      ev.target.checked ? 'Back in the rotation' : 'Benched');
    if (act === 'bgg') {
      const bggUserId = ev.target.value ? Number(ev.target.value) : null;
      const user = linkCandidates().find(u => u.id === bggUserId);
      mutate(`players/${id}`, {
        method: 'PATCH',
        body: { bgg_user_id: bggUserId, bgg_username: user?.username || null }
      }, bggUserId ? 'BGG account linked' : 'BGG account unlinked')
        .then(() => api('games/compile', { method: 'POST' }))
        .then(loadLibrary)
        .catch(() => {});
    }
    if (act === 'bgg-name') {
      const username = ev.target.value.trim();
      if (!username) {
        mutate(`players/${id}`, { method: 'PATCH', body: { bgg_user_id: null } }, 'BGG account unlinked');
        return;
      }
      api('games/user', { method: 'POST', body: { username } })
        .then(user => mutate(`players/${id}`, {
          method: 'PATCH',
          body: { bgg_user_id: user.id, bgg_username: user.username }
        }, 'BGG account linked'))
        .then(() => api('games/compile', { method: 'POST' }))
        .then(loadLibrary)
        .catch(err => toast(err.message, true));
    }
  };
  $('#player-rows').onclick = ev => {
    const button = ev.target.closest('button[data-act="remove"]');
    if (!button) return;
    const id = Number(button.closest('.ruled-row').dataset.id);
    const player = state.players.find(p => p.id === id);
    if (confirm(`Remove ${player.name}?\n\nThis also deletes every night they hosted, past and future. To keep their history, untick "in rotation" instead.`)) {
      mutate(`players/${id}`, { method: 'DELETE' }, 'Player removed');
    }
  };
  $('#add-player').onclick = () => {
    const name = $('#new-player-name').value.trim();
    if (!name) return toast('A name is required', true);
    mutate('players', {
      method: 'POST',
      body: { name, discord_id: $('#new-player-discord').value.trim() || null }
    }, `${name} added`).then(() => {
      $('#new-player-name').value = '';
      $('#new-player-discord').value = '';
      $('#new-player-name').focus();
    }).catch(() => {});
  };

  // --- settings ---
  $('#set-panel-access').onchange = () => {
    $('#set-panel-role-wrap').hidden = $('#set-panel-access').value !== 'role';
  };
  for (const id of ['#set-name', '#set-reminder', '#set-tz', '#set-announce', '#set-notify',
    '#set-panel-url', '#set-panel-access', '#set-panel-role', '#set-bgg-username']) {
    $(id).addEventListener('input', () => setSettingsDirty(true));
  }
  // Colour scheme: this browser's choice, applied at once and kept out of
  // Save changes. theme.js applies it on load; see there.
  const scheme = (() => {
    try { return localStorage.getItem('gn-color-scheme') || 'system'; } catch { return 'system'; }
  })();
  $(`input[name="set-scheme"][value="${scheme}"]`).checked = true;
  $('#set-scheme').onchange = ev => {
    const picked = ev.target.value;
    document.documentElement.style.colorScheme = picked === 'system' ? '' : picked;
    try {
      if (picked === 'system') localStorage.removeItem('gn-color-scheme');
      else localStorage.setItem('gn-color-scheme', picked);
    } catch {
      // Storage blocked: it still applies until the page reloads.
    }
  };

  $('#cancel-settings').onclick = () => {
    setSettingsDirty(false);
    renderSettings();
  };
  $('#save-settings').onclick = () => {
    const body = {
      displayName: $('#set-name').value.trim(),
      reminderTime: $('#set-reminder').value,
      timezone: $('#set-tz').value.trim(),
      announcementsChannel: $('#set-announce').value.trim(),
      notificationsChannel: $('#set-notify').value.trim(),
      bggUsername: $('#set-bgg-username').value.trim()
    };
    if (state?.remoteAccess?.editable !== false) {
      body.panelUrl = $('#set-panel-url').value.trim();
      body.panelAccess = $('#set-panel-access').value;
      body.panelRoleId = $('#set-panel-role').value;
    }
    // Dirty stays set until the save lands, so a failed one keeps the edits
    // on screen. Then redraw to show what the server actually stored.
    return mutate('settings', { method: 'PATCH', body }, 'Settings saved')
      .then(() => { setSettingsDirty(false); renderSettings(); })
      .catch(() => {});
  };

  // --- board game collection ---
  // Its own Save, deliberately. The global "Save changes" button covers the
  // other cards' fields, not this one, and a token typed up here and left
  // unsaved looks identical to one that saved and cleared itself.
  const saveCollectionSettings = () => {
    const pasted = $('#set-bgg-request').value.trim();
    // An untouched box means "keep what is stored", not "clear it" -- there is
    // no way to tell those apart from an empty box, so the safe reading wins.
    if (!pasted) return Promise.resolve();
    return mutate('settings', {
      method: 'PATCH',
      body: { bggRequest: pasted }
    }, 'Request saved').then(() => { $('#set-bgg-request').value = ''; });
  };

  $('#bgg-save').onclick = () => saveCollectionSettings().catch(() => {});

  $('#bgg-test').onclick = async () => {
    // Save first, so Test never reports on a token you typed but did not store.
    try {
      await saveCollectionSettings();
    } catch {
      return;
    }
    $('#bgg-hint').textContent = 'Testing…';
    try {
      const result = await api('games/test', { method: 'POST' });
      $('#bgg-hint').textContent = result.message;
      toast(result.ok ? 'Connection looks good' : 'Wrong collection came back', !result.ok);
    } catch (err) {
      $('#bgg-hint').textContent = err.message;
      toast(err.message, true);
    }
  };

  // --- games ---
  // Mimic's clear button. Its own script isn't loaded, so wire it here.
  $('#games-search-clear').onclick = () => {
    const box = $('#games-search');
    box.value = '';
    box.dispatchEvent(new Event('input'));
    box.focus();
  };
  $('#games-search').oninput = ev => {
    gameFilter = ev.target.value;
    renderGames();
  };
  $('#games-expansions').onchange = ev => {
    showExpansions = ev.target.checked;
    renderGames();
  };
  // Delegated: the chips are re-rendered on every sync and every filter change,
  // so binding them individually would mean rebinding them just as often.
  $('#games-statuses').onclick = ev => {
    const chip = ev.target.closest('.mimic-toggle-chip');
    if (!chip || chip.disabled) return;
    if (chip.id === 'games-status-all') pickedStatuses.clear();
    else if (!pickedStatuses.delete(chip.dataset.status)) pickedStatuses.add(chip.dataset.status);
    renderGames();
  };
  const startSync = async (body) => {
    try {
      library.sync = await api('games/sync', { method: 'POST', body });
      renderGames();
      watchSync();
    } catch (err) {
      toast(err.message, true);
    }
  };
  if ($('#games-sync')) $('#games-sync').onclick = () => startSync(undefined);
  for (const id of ['#games-sync-bgg', '#collection-sync-bgg']) {
    if ($(id)) $(id).onclick = () => startSync({ source: 'bgg' });
  }
  // Settings on the Games tab is a plain data-goto link; the delegated handler
  // above scrolls to the card.
  const compileCollection = async () => {
    try {
      await api('games/compile', { method: 'POST' });
      await loadLibrary();
      toast('Collection updated');
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('#games-refresh').onclick = compileCollection;
  $('#collection-refresh').onclick = compileCollection;
  for (const kind of ['bgg', 'geekgroup']) {
    $(`#source-${kind}-reread`).onclick = async () => {
      try {
        await api(`games/sources/${kind}/reread`, { method: 'POST' });
        await loadLibrary();
        toast(`Re-read the last ${KIND_NAME[kind]} download and updated the collection`);
      } catch (err) {
        toast(err.message, true);
      }
    };
  }
  $('#games-upload-btn').onclick = () => $('#games-upload').click();
  $('#games-upload').onchange = async () => {
    const picked = $('#games-upload').files[0];
    $('#games-upload').value = '';
    if (!picked) return;
    document.body.classList.add('busy');
    try {
      const res = await fetch(`/api/games/import-upload?file=${encodeURIComponent(picked.name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: picked
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && data.signedOut) {
        window.location.reload();
        return;
      }
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      library = library || {};
      library.imports = data.imports;
      renderImportOptions();
      $('#games-import-file').value = data.file;
      toast(`Saved ${data.file}. Press Load into Geekgroup source to use it.`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      document.body.classList.remove('busy');
    }
  };
  $('#games-import').onclick = async () => {
    const file = $('#games-import-file').value;
    if (!file) return;
    try {
      await api('games/import', { method: 'POST', body: { file } });
      await loadLibrary();
      refresh();
      toast(`Loaded ${file} into the Geekgroup source and updated the collection`);
    } catch (err) {
      toast(err.message, true);
    }
  };

  // --- rotation ---
  for (const id of ['#rot-start', '#rot-interval']) {
    $(id).oninput = () => { $('#rot-start').dataset.touched = 'true'; };
  }
  $('#rot-roll').onclick = rollRotation;
  $('#rot-preview').onclick = ev => {
    const button = ev.target.closest('button');
    if (!button) return;
    if (button.id === 'rot-reroll') return rollRotation();
    if (button.id === 'rot-append') return commitRotation('append');
    if (button.id === 'rot-replace') {
      if (confirm('Replace every upcoming night with this rotation?\n\nPast nights are untouched.')) commitRotation('replace');
      return;
    }
    if (button.id === 'rot-discard') { proposal = null; renderProposal(); return; }
    if (button.dataset.propDrop !== undefined) {
      proposal.splice(Number(button.dataset.propDrop), 1);
      if (!proposal.length) { proposal = null; renderProposal(); return; }
      recheckCollisions();
      renderProposal();
    }
  };
  $('#rot-preview').onchange = ev => {
    const dateIndex = ev.target.dataset.propDate;
    const hostIndex = ev.target.dataset.propHost;
    if (dateIndex !== undefined) proposal[Number(dateIndex)].game_date = ev.target.value;
    if (hostIndex !== undefined) {
      const player = state.players.find(p => p.id === Number(ev.target.value));
      proposal[Number(hostIndex)].player_id = player.id;
      proposal[Number(hostIndex)].playerName = player.name;
    }
    recheckCollisions();
    renderProposal();
  };

  // --- editor ---
  $('#editor-cancel').onclick = () => $('#editor').close();
  $('#editor-save').onclick = saveEditor;
  $('#editor-delete').onclick = deleteFromEditor;

  refresh();
  loadLibrary();
  // db.json can also be edited from Discord or by hand. A quiet poll keeps an
  // open tab from showing a schedule that changed underneath it -- but never
  // while a dialog is open or a field is focused, which would yank input away.
  setInterval(() => {
    if (document.hidden) return;
    if (document.querySelector('dialog[open]')) return;
    if (proposal) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    refresh();
  }, 30000);
});
