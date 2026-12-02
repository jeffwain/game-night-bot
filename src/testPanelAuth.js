// Unit tests for panel remote-access auth helpers, /panel handler, and RSVP
// "Open panel" button gating.
// Run with: npm test (or npm run test:auth)
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { ButtonStyle, MessageFlags } from 'discord.js';

const DIR = './data-panel-auth';
fs.rmSync(DIR, { recursive: true, force: true });
process.env.DB_DIR = DIR;
process.env.TZ = 'America/Chicago';

const db = await import('./database.js');
const {
  SESSION_TTL_SEC,
  SESSION_RENEW_AFTER_SEC,
  TOKEN_TTL_MS,
  ACCESS_CACHE_TTL_MS,
  normalizePanelUrl,
  isSecurePanelUrl,
  isExternalRequest,
  originMatchesPanelUrl,
  deriveSigningKey,
  signSession,
  verifySession,
  parseCookies,
  formatSessionCookie,
  formatClearSessionCookie,
  createTokenStore,
  createAccessCache,
  checkPanelAccess,
  listGuildRoles,
  describeAccessRule
} = await import('./web/auth.js');
const { handlePanelRequest } = await import('./commands/general.js');
const { buildRsvpButtons } = await import('./rsvp.js');
const { cid } = await import('./customId.js');

let pass = 0;
const ok = (m) => { console.log('  PASS  ' + m); pass++; };

try {
  // ---------- 1. URL VALIDATION & NORMALIZATION ----------
  console.log('\n1. Panel URL validation');
  assert.equal(normalizePanelUrl(''), '');
  assert.equal(normalizePanelUrl('   '), '');
  assert.equal(normalizePanelUrl('https://games.example.com/foo/bar?x=1#h'), 'https://games.example.com');
  assert.equal(normalizePanelUrl('https://games.example.com:8443/'), 'https://games.example.com:8443');
  assert.equal(normalizePanelUrl('http://localhost:8120/login'), 'http://localhost:8120');
  assert.equal(normalizePanelUrl('http://localhost'), 'http://localhost');
  assert.throws(() => normalizePanelUrl('http://games.example.com'), /https:\/\//);
  assert.throws(() => normalizePanelUrl('http://192.168.1.10:8120'), /https:\/\//);
  assert.throws(() => normalizePanelUrl('ftp://games.example.com'), /https:\/\//);
  assert.throws(() => normalizePanelUrl('not a url'), /valid URL/);
  assert.throws(() => normalizePanelUrl('https://user:pass@games.example.com'), /credentials/);
  assert.equal(isSecurePanelUrl('https://games.example.com'), true);
  assert.equal(isSecurePanelUrl('http://localhost:8120'), false);
  ok('normalizePanelUrl enforces https (or http://localhost) and stores origin only');

  // ---------- 2. SIGNING KEY & SESSION COOKIES ----------
  console.log('\n2. Session signing & verification');
  assert.equal(deriveSigningKey(''), null);
  assert.equal(deriveSigningKey(null), null);
  const keyA = deriveSigningKey('discord-bot-token-alpha');
  const keyB = deriveSigningKey('discord-bot-token-beta');
  assert.equal(keyA.length, 32);
  assert.deepEqual(keyA, deriveSigningKey('discord-bot-token-alpha'), 'HKDF derivation is deterministic');
  assert.notDeepEqual(keyA, keyB, 'different bot tokens yield different signing keys');

  const t0 = 1_800_000_000;
  const cookie = signSession('1001', keyA, t0);
  const fresh = verifySession(cookie, keyA, t0 + 10);
  assert.equal(fresh.uid, '1001');
  assert.equal(fresh.iat, t0);
  assert.equal(fresh.exp, t0 + SESSION_TTL_SEC);
  assert.equal(fresh.shouldRenew, false, 'fresh cookie does not renew immediately');

  const justBeforeRenew = verifySession(cookie, keyA, t0 + SESSION_RENEW_AFTER_SEC - 1);
  assert.equal(justBeforeRenew.shouldRenew, false);
  const atRenew = verifySession(cookie, keyA, t0 + SESSION_RENEW_AFTER_SEC);
  assert.equal(atRenew.shouldRenew, true, 'cookie older than 1 day triggers sliding renewal');

  assert.equal(verifySession(cookie, keyA, t0 + SESSION_TTL_SEC), null, 'expired at exp');
  assert.equal(verifySession(cookie, keyA, t0 + SESSION_TTL_SEC + 1), null, 'expired after exp');
  assert.equal(verifySession(cookie, keyB, t0 + 10), null, 'wrong key rejected');

  const [body, sig] = cookie.split('.');
  const tamperedBody = Buffer.from(JSON.stringify({ v: 1, uid: '9999', iat: t0, exp: t0 + SESSION_TTL_SEC })).toString('base64url');
  assert.equal(verifySession(`${tamperedBody}.${sig}`, keyA, t0 + 10), null, 'tampered payload rejected');
  assert.equal(verifySession(`${body}.${sig.slice(0, -1)}${sig.endsWith('a') ? 'b' : 'a'}`, keyA, t0 + 10), null, 'tampered signature rejected');
  assert.equal(verifySession('garbage', keyA, t0 + 10), null);
  assert.equal(verifySession(`${body}.${sig}.extra`, keyA, t0 + 10), null);
  ok('session cookies verify, renew after 1 day, and reject tampering/expiry/wrong key');

  assert.deepEqual(parseCookies('foo=1; gnb_session=abc.def; bar=x=y'), {
    foo: '1',
    gnb_session: 'abc.def',
    bar: 'x=y'
  });
  assert.equal(
    formatSessionCookie('val', { secure: true }),
    `gnb_session=val; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}; Secure`
  );
  assert.equal(
    formatSessionCookie('val', { secure: false }),
    `gnb_session=val; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}`
  );
  assert.match(formatClearSessionCookie({ secure: true }), /Max-Age=0; Secure$/);
  ok('cookie parsing and Set-Cookie formatting set HttpOnly, SameSite=Lax, and conditional Secure');

  // ---------- 3. SINGLE-USE LINK TOKENS ----------
  console.log('\n3. Single-use link tokens');
  const store = createTokenStore();
  const now0 = 1_700_000_000_000;
  const tok1 = store.mint('1001', now0);
  const tok2 = store.mint('1002', now0);
  assert.ok(tok1.length >= 40 && tok1 !== tok2);
  assert.equal(store.size, 2);

  const redeemed = store.redeem(tok1, now0 + 5_000);
  assert.equal(redeemed.userId, '1001');
  assert.equal(store.redeem(tok1, now0 + 5_001), null, 'second redeem fails');
  assert.equal(store.redeem(tok2, now0 + TOKEN_TTL_MS), null, 'expired token fails');
  assert.equal(store.size, 0, 'expired entries are swept on redeem');
  ok('link tokens are single-use, expire after 10 minutes, and sweep on use');

  // ---------- 4. REQUEST CLASSIFICATION & ORIGIN ----------
  console.log('\n4. External classification and Origin checks');
  const lanReq = { socket: { remoteAddress: '192.168.1.50' }, headers: { host: '192.168.1.10:8120' } };
  assert.equal(isExternalRequest(lanReq, 'https://games.example.com'), false, 'direct LAN is internal');

  assert.equal(
    isExternalRequest({ socket: { remoteAddress: '8.8.8.8' }, headers: {} }, ''),
    true,
    'public socket address is external'
  );
  for (const header of ['cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded']) {
    const proxied = { socket: { remoteAddress: '127.0.0.1' }, headers: { [header]: '203.0.113.5' } };
    assert.equal(isExternalRequest(proxied, ''), true, `${header} marks a private socket as external`);
  }
  const hostMatch = { socket: { remoteAddress: '172.18.0.2' }, headers: { host: 'GAMES.EXAMPLE.COM' } };
  assert.equal(isExternalRequest(hostMatch, 'https://games.example.com'), true, 'Host matching panelUrl is external');

  assert.equal(
    originMatchesPanelUrl({ headers: { origin: 'https://games.example.com' } }, 'https://games.example.com'),
    true
  );
  assert.equal(
    originMatchesPanelUrl({ headers: { origin: 'https://other.example.com' } }, 'https://games.example.com'),
    false
  );
  assert.equal(originMatchesPanelUrl({ headers: {} }, 'https://games.example.com'), false);
  ok('isExternalRequest and originMatchesPanelUrl catch every proxy, Host, and Origin case');

  // ---------- 5. ACCESS RULES, CACHE & ROLE LIST ----------
  console.log('\n5. Access rules and caching');
  const membersById = {
    '1001': { id: '1001', displayName: 'Space Ghost', roles: ['role-crew'] },
    '1002': { id: '1002', displayName: 'Zorak', roles: [] }
  };
  const guildRoles = new Map([['role-crew', 'Game Crew']]);
  let lookupCalls = 0;
  let shouldThrow = false;
  const lookupMember = async (userId) => {
    lookupCalls++;
    if (shouldThrow) throw new Error('Discord 503');
    return {
      member: membersById[userId] || null,
      guildName: 'Tabletop Nights',
      guildRoles
    };
  };

  // everyone: members allowed, non-member refused
  assert.equal((await checkPanelAccess({
    userId: '1001', settings: { panelAccess: 'everyone' }, lookupMember
  })).allowed, true);
  assert.equal((await checkPanelAccess({
    userId: '1002', settings: { panelAccess: 'everyone' }, lookupMember
  })).allowed, true);
  const nonMember = await checkPanelAccess({
    userId: '9999', settings: { panelAccess: 'everyone' }, lookupMember
  });
  assert.equal(nonMember.allowed, false);
  assert.equal(nonMember.reason, 'not_member');

  // role: only member with role allowed
  const roleSettings = { panelAccess: 'role', panelRoleId: 'role-crew' };
  assert.equal((await checkPanelAccess({ userId: '1001', settings: roleSettings, lookupMember })).allowed, true);
  const noRole = await checkPanelAccess({ userId: '1002', settings: roleSettings, lookupMember });
  assert.equal(noRole.allowed, false);
  assert.equal(noRole.reason, 'missing_role');
  assert.equal(noRole.roleName, 'Game Crew');

  // off: refuses everyone without calling Discord
  const callsBeforeOff = lookupCalls;
  const offRes = await checkPanelAccess({ userId: '1001', settings: { panelAccess: 'off' }, lookupMember });
  assert.equal(offRes.allowed, false);
  assert.equal(offRes.reason, 'off');
  assert.equal(lookupCalls, callsBeforeOff, 'off short-circuits before calling Discord');

  // role unset or deleted -> refuses everyone
  const unsetRole = await checkPanelAccess({ userId: '1001', settings: { panelAccess: 'role', panelRoleId: '' }, lookupMember });
  assert.equal(unsetRole.allowed, false);
  assert.equal(unsetRole.reason, 'role_missing');
  const deletedRole = await checkPanelAccess({ userId: '1001', settings: { panelAccess: 'role', panelRoleId: 'role-deleted' }, lookupMember });
  assert.equal(deletedRole.allowed, false);
  assert.equal(deletedRole.reason, 'role_missing');

  // caching (60s TTL) + fail-closed on Discord error (errors not cached)
  const cache = createAccessCache();
  lookupCalls = 0;
  await checkPanelAccess({ userId: '1001', settings: roleSettings, lookupMember, cache, now: 1000 });
  await checkPanelAccess({ userId: '1001', settings: roleSettings, lookupMember, cache, now: 1000 + ACCESS_CACHE_TTL_MS - 1 });
  assert.equal(lookupCalls, 1, 'cached result reused within 60s');
  await checkPanelAccess({ userId: '1001', settings: roleSettings, lookupMember, cache, now: 1000 + ACCESS_CACHE_TTL_MS });
  assert.equal(lookupCalls, 2, 'cache expires after 60s');
  cache.clear();
  await checkPanelAccess({ userId: '1001', settings: roleSettings, lookupMember, cache, now: 1000 + ACCESS_CACHE_TTL_MS + 1 });
  assert.equal(lookupCalls, 3, 'cache.clear() invalidates immediately');

  cache.clear();
  shouldThrow = true;
  const failed = await checkPanelAccess({ userId: '1001', settings: roleSettings, lookupMember, cache, now: 200_000 });
  assert.equal(failed.allowed, false);
  assert.equal(failed.reason, 'discord_error');
  shouldThrow = false;
  const recovered = await checkPanelAccess({ userId: '1001', settings: roleSettings, lookupMember, cache, now: 200_001 });
  assert.equal(recovered.allowed, true, 'Discord error was not cached');
  ok('access rules enforce everyone/role/off/missing-role, cache 60s, and fail closed');

  // Role list helper excludes @everyone and managed roles, sorted by position desc
  const fakeGuild = {
    id: 'g1',
    name: 'Tabletop Nights',
    roles: {
      cache: new Map([
        ['g1', { id: 'g1', name: '@everyone', position: 0, managed: false }],
        ['r-bot', { id: 'r-bot', name: 'BotRole', position: 10, managed: true }],
        ['r-low', { id: 'r-low', name: 'Guests', position: 2, managed: false }],
        ['r-high', { id: 'r-high', name: 'Game Crew', position: 5, managed: false }]
      ])
    }
  };
  assert.deepEqual(listGuildRoles(fakeGuild), [
    { id: 'r-high', name: 'Game Crew' },
    { id: 'r-low', name: 'Guests' }
  ]);
  const fakeClient = {
    channels: { cache: new Map([['123', { id: '123', guild: fakeGuild }]]) }
  };
  assert.equal(describeAccessRule({ panelAccess: 'everyone' }, fakeClient), 'everyone');
  assert.equal(describeAccessRule({ panelAccess: 'off' }, fakeClient), 'off');
  assert.equal(describeAccessRule({ panelAccess: 'role', panelRoleId: 'r-high', announcementsChannel: '123' }, fakeClient), 'role: Game Crew');
  ok('listGuildRoles filters @everyone and managed roles and sorts highest position first');

  // ---------- 6. RSVP BUTTON & /panel HANDLER ----------
  console.log('\n6. Open panel button and /panel handler');
  db.updateSettings('panelUrl', '');
  assert.equal(buildRsvpButtons(42).toJSON().components.length, 3, '3 RSVP buttons when panelUrl is unset');

  db.updateSettings('panelUrl', 'https://games.example.com');
  const withPanel = buildRsvpButtons(42).toJSON().components;
  assert.equal(withPanel.length, 4, '4th Open panel button appears when panelUrl is set');
  assert.equal(withPanel[3].custom_id, cid('panel', 'open'));
  assert.equal(withPanel[3].style, ButtonStyle.Secondary);
  ok('buildRsvpButtons includes the Open panel button only when panelUrl is configured');

  function makeInteraction({ userId = '1001', inGuild = true } = {}) {
    const log = { reply: null, deferred: null, edited: null };
    return {
      log,
      interaction: {
        user: { id: userId },
        guildId: inGuild ? 'g1' : null,
        inGuild: () => inGuild,
        reply: async (p) => { log.reply = p; },
        deferReply: async (p) => { log.deferred = p; },
        editReply: async (p) => { log.edited = p; }
      }
    };
  }

  // Unconfigured URL
  db.updateSettings('panelUrl', '');
  let run = makeInteraction({ userId: '1001', inGuild: true });
  await handlePanelRequest(run.interaction, { lookupMember });
  assert.match(run.log.reply.content, /isn't set up yet/);
  assert.equal(run.log.reply.flags, MessageFlags.Ephemeral);

  // URL set, no announcements channel
  db.updateSettings('panelUrl', 'https://games.example.com');
  db.updateSettings('announcementsChannel', '');
  run = makeInteraction({ userId: '1001', inGuild: true });
  await handlePanelRequest(run.interaction, { lookupMember });
  assert.match(run.log.reply.content, /no announcements channel/);

  // Off
  db.updateSettings('announcementsChannel', '123');
  db.updateSettings('panelAccess', 'off');
  run = makeInteraction({ userId: '1001', inGuild: true });
  await handlePanelRequest(run.interaction, { lookupMember });
  assert.match(run.log.reply.content, /turned off/);

  // Role mode: allowed user gets Link button (ephemeral in guild, non-ephemeral in DM)
  db.updateSettings('panelAccess', 'role');
  db.updateSettings('panelRoleId', 'role-crew');
  const handlerTokens = createTokenStore();
  run = makeInteraction({ userId: '1001', inGuild: true });
  await handlePanelRequest(run.interaction, { lookupMember, mintToken: (uid) => handlerTokens.mint(uid) });
  assert.equal(run.log.deferred.flags, MessageFlags.Ephemeral, 'guild reply is ephemeral');
  const btn = run.log.edited.components[0].toJSON().components[0];
  assert.equal(btn.style, ButtonStyle.Link);
  assert.equal(btn.label, 'Open panel ↗');
  assert.ok(btn.url.startsWith('https://games.example.com/login?t='), 'link points at panelUrl/login');
  const tokenFromUrl = new URL(btn.url).searchParams.get('t');
  assert.equal(handlerTokens.redeem(tokenFromUrl).userId, '1001');

  // DM reply omits Ephemeral flag
  run = makeInteraction({ userId: '1001', inGuild: false });
  await handlePanelRequest(run.interaction, { lookupMember, mintToken: (uid) => handlerTokens.mint(uid) });
  assert.equal(run.log.deferred.flags, undefined, 'DM reply is not marked ephemeral');

  // Refused user without required role hears the role name
  run = makeInteraction({ userId: '1002', inGuild: true });
  await handlePanelRequest(run.interaction, { lookupMember, mintToken: (uid) => handlerTokens.mint(uid) });
  assert.match(run.log.edited.content, /don't have access/);
  assert.match(run.log.edited.content, /Game Crew/);
  ok('/panel handles setup checks, role denials, and mints one-time link buttons in guild & DM');

  console.log(`\n✅ ALL PANEL AUTH TESTS PASSED (${pass} checks) ✅`);
} finally {
  fs.rmSync(DIR, { recursive: true, force: true });
}
