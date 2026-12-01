import crypto from 'node:crypto';
import * as db from '../database.js';

// Remote-access authentication helpers for the web control panel.
//
// Everything stays dependency-free (node:crypto only) and stateless across
// restarts except for the short-lived, single-use login tokens handed out in
// Discord. The signing key is derived from DISCORD_TOKEN via HKDF-SHA256 so no
// extra secret has to be configured or written into db.json.

export const SESSION_COOKIE = 'gnb_session';
export const TOKEN_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
export const SESSION_RENEW_AFTER_SEC = 24 * 60 * 60;
export const ACCESS_CACHE_TTL_MS = 60 * 1000;
export const PANEL_ACCESS_VALUES = ['everyone', 'role', 'off'];
export const REMOTE_ACCESS_SETTINGS = ['panelUrl', 'panelAccess', 'panelRoleId'];

const HKDF_INFO = 'game-night-bot panel session v1';
const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-real-ip',
  'cf-connecting-ip'
];

// -------------------------------------------------------------
// NETWORK CLASSIFICATION & URL VALIDATION
// -------------------------------------------------------------

const PRIVATE_V4 = [
  [10, 0, 0, 0, 8],
  [127, 0, 0, 0, 8],
  [169, 254, 0, 0, 16],
  [172, 16, 0, 0, 12],
  [192, 168, 0, 0, 16]
];

export function isPrivateAddress(address) {
  if (!address) return false;
  let addr = String(address).trim().toLowerCase();

  // Node reports IPv4 clients on a dual-stack socket as ::ffff:192.168.1.5
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (addr === '::1') return true;

  if (/^[0-9.]+$/.test(addr)) {
    const octets = addr.split('.').map(Number);
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const value = ((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3];
    return PRIVATE_V4.some(([a, b, c, d, bits]) => {
      const base = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (value & mask) === (base & mask);
    });
  }

  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10)
  return /^f[cd]/.test(addr) || /^fe[89ab]/.test(addr);
}

// Validate and normalize the public panel URL. Stored as an origin only
// (scheme + host + optional port) so link generation and Origin comparisons
// never trip over trailing slashes or accidental paths.
export function normalizePanelUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error('Panel address must be a valid URL (for example, https://games.example.com).');
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:' && parsed.hostname === 'localhost';
  if (!isHttps && !isLocalHttp) {
    throw new Error('Panel address must use https:// (http:// is allowed only for localhost).');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Panel address cannot contain credentials.');
  }

  return parsed.origin;
}

export function isSecurePanelUrl(panelUrl) {
  return typeof panelUrl === 'string' && panelUrl.toLowerCase().startsWith('https:');
}

// A request counts as external if it arrived from a non-private socket, came
// through any proxy/tunnel forwarding header, or targeted the public panel
// hostname. That keeps a LAN cloudflared container from slipping past the
// private-address check.
export function isExternalRequest(req, panelUrl = '') {
  if (!isPrivateAddress(req.socket?.remoteAddress)) return true;

  const headers = req.headers || {};
  for (const name of FORWARDING_HEADERS) {
    const val = headers[name];
    if (Array.isArray(val) ? val.some(v => String(v).trim() !== '') : String(val ?? '').trim() !== '') {
      return true;
    }
  }

  if (panelUrl) {
    try {
      const panelHost = new URL(panelUrl).host.toLowerCase();
      const reqHost = String(headers.host || '').trim().toLowerCase();
      if (reqHost && reqHost === panelHost) return true;
    } catch {
      // Ignore malformed stored URL
    }
  }

  return false;
}

// External state-changing requests must carry an Origin matching panelUrl.
export function originMatchesPanelUrl(req, panelUrl) {
  if (!panelUrl) return false;
  const origin = String(req.headers?.origin || '').trim();
  if (!origin) return false;
  try {
    return origin.toLowerCase() === new URL(panelUrl).origin.toLowerCase();
  } catch {
    return false;
  }
}

// -------------------------------------------------------------
// SIGNING KEY & SESSION COOKIES
// -------------------------------------------------------------

export function deriveSigningKey(botToken) {
  const token = String(botToken ?? '').trim();
  if (!token) return null;
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(token, 'utf8'),
    Buffer.alloc(0),
    Buffer.from(HKDF_INFO, 'utf8'),
    32
  );
  return Buffer.from(derived);
}

export function signSession(userId, signingKey, nowSec = Math.floor(Date.now() / 1000)) {
  if (!signingKey) return null;
  const payload = {
    v: 1,
    uid: String(userId),
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SEC
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', signingKey).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySession(cookieValue, signingKey, nowSec = Math.floor(Date.now() / 1000)) {
  if (!cookieValue || !signingKey || typeof cookieValue !== 'string') return null;

  const dot = cookieValue.indexOf('.');
  if (dot <= 0 || dot === cookieValue.length - 1 || cookieValue.indexOf('.', dot + 1) !== -1) {
    return null;
  }

  const body = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  const expected = crypto.createHmac('sha256', signingKey).update(body).digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (
    !payload ||
    payload.v !== 1 ||
    typeof payload.uid !== 'string' ||
    !payload.uid ||
    !Number.isFinite(payload.iat) ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    return null;
  }

  return {
    uid: payload.uid,
    iat: payload.iat,
    exp: payload.exp,
    shouldRenew: (nowSec - payload.iat) >= SESSION_RENEW_AFTER_SEC
  };
}

export function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

export function formatSessionCookie(value, { secure = false } = {}) {
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${secure ? '; Secure' : ''}`;
}

export function formatClearSessionCookie({ secure = false } = {}) {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

// -------------------------------------------------------------
// SINGLE-USE LINK TOKENS
// -------------------------------------------------------------

export function createTokenStore() {
  const tokens = new Map();

  function sweep(now) {
    for (const [key, entry] of tokens) {
      if (entry.expiresAt <= now) tokens.delete(key);
    }
  }

  return {
    mint(userId, now = Date.now()) {
      sweep(now);
      const token = crypto.randomBytes(32).toString('base64url');
      tokens.set(token, { userId: String(userId), expiresAt: now + TOKEN_TTL_MS });
      return token;
    },
    redeem(token, now = Date.now()) {
      sweep(now);
      if (!token || typeof token !== 'string') return null;
      const entry = tokens.get(token);
      if (!entry) return null;
      tokens.delete(token);
      if (entry.expiresAt <= now) return null;
      return entry;
    },
    clear() {
      tokens.clear();
    },
    get size() {
      return tokens.size;
    }
  };
}

export const defaultTokenStore = createTokenStore();
export const mintLinkToken = (userId, now) => defaultTokenStore.mint(userId, now);
export const redeemLinkToken = (token, now) => defaultTokenStore.redeem(token, now);
export const clearLinkTokens = () => defaultTokenStore.clear();

// -------------------------------------------------------------
// PANEL GUILD, ROLES & ACCESS CHECKS
// -------------------------------------------------------------

export function resolvePanelGuildSync(client, announcementsChannel) {
  if (!client || !announcementsChannel) return null;
  const channelId = String(announcementsChannel);

  const cached = client.channels?.cache?.get(channelId);
  if (cached?.guild) return cached.guild;

  const guilds = client.guilds?.cache?.values?.();
  if (guilds) {
    for (const guild of guilds) {
      if (guild.channels?.cache?.has(channelId)) return guild;
    }
  }
  return null;
}

export async function resolvePanelGuild(client, announcementsChannel) {
  const sync = resolvePanelGuildSync(client, announcementsChannel);
  if (sync) return sync;
  if (!client?.channels?.fetch || !announcementsChannel) return null;

  try {
    const channel = await client.channels.fetch(String(announcementsChannel));
    return channel?.guild || null;
  } catch (err) {
    // 10003 = Unknown Channel, 50001 = Missing Access -> unconfigured/unavailable
    if (err?.code === 10003 || err?.code === 50001) return null;
    throw err;
  }
}

export function listGuildRoles(guild) {
  if (!guild?.roles?.cache) return [];
  return [...guild.roles.cache.values()]
    .filter(r => r.id !== guild.id && !r.managed)
    .sort((a, b) => (b.position - a.position) || String(a.name).localeCompare(String(b.name)))
    .map(r => ({ id: String(r.id), name: String(r.name) }));
}

export function createMemberLookup(client) {
  return async function lookupMember(userId) {
    const settings = db.getSettings();
    if (!settings.announcementsChannel) {
      return { unavailable: true, reason: 'no_channel' };
    }
    if (!client || (typeof client.isReady === 'function' && !client.isReady())) {
      return { unavailable: true, reason: 'bot_offline' };
    }

    const guild = await resolvePanelGuild(client, settings.announcementsChannel);
    if (!guild) {
      return { unavailable: true, reason: 'no_guild' };
    }

    const guildRoles = new Map();
    if (guild.roles?.cache) {
      for (const role of guild.roles.cache.values()) {
        if (role.id !== guild.id) guildRoles.set(String(role.id), String(role.name));
      }
    }

    let member = null;
    try {
      const fetched = await guild.members.fetch({ user: String(userId), force: true });
      if (fetched) {
        member = {
          id: String(fetched.id || userId),
          displayName: fetched.displayName || fetched.nickname || fetched.user?.globalName || fetched.user?.username || 'Member',
          roles: [...(fetched.roles?.cache?.keys?.() || [])].map(String)
        };
      }
    } catch (err) {
      // 10007 = Unknown Member, 10013 = Unknown User -> definitely not in the server
      if (err?.code === 10007 || err?.code === 10013) {
        member = null;
      } else {
        throw err;
      }
    }

    return {
      member,
      guildName: guild.name || '',
      guildRoles
    };
  };
}

export function createAccessCache() {
  const entries = new Map();
  return {
    get(uid, now = Date.now()) {
      const entry = entries.get(String(uid));
      if (!entry) return null;
      if ((now - entry.checkedAt) >= ACCESS_CACHE_TTL_MS) {
        entries.delete(String(uid));
        return null;
      }
      return entry;
    },
    set(uid, result, now = Date.now()) {
      entries.set(String(uid), { ...result, checkedAt: now });
    },
    clear() {
      entries.clear();
    }
  };
}

function inspectGuildRoles(guildRoles, roleId) {
  if (guildRoles === undefined || guildRoles === null) {
    return { known: false, exists: true, name: null };
  }
  const target = String(roleId);
  if (guildRoles instanceof Map) {
    return { known: true, exists: guildRoles.has(target), name: guildRoles.get(target) || null };
  }
  if (guildRoles instanceof Set) {
    return { known: true, exists: guildRoles.has(target), name: null };
  }
  if (Array.isArray(guildRoles)) {
    const found = guildRoles.find(r => (typeof r === 'object' && r !== null ? String(r.id) === target : String(r) === target));
    return {
      known: true,
      exists: Boolean(found),
      name: typeof found === 'object' && found !== null ? (found.name || null) : null
    };
  }
  if (typeof guildRoles === 'object') {
    const exists = Object.prototype.hasOwnProperty.call(guildRoles, target);
    return { known: true, exists, name: exists ? (guildRoles[target] || null) : null };
  }
  return { known: false, exists: true, name: null };
}

export async function checkPanelAccess({
  userId,
  settings,
  lookupMember,
  cache = null,
  now = Date.now(),
  bypassCache = false
}) {
  const access = PANEL_ACCESS_VALUES.includes(settings?.panelAccess) ? settings.panelAccess : 'everyone';
  if (access === 'off') {
    return { allowed: false, reason: 'off' };
  }
  if (access === 'role' && !settings?.panelRoleId) {
    return { allowed: false, reason: 'role_missing' };
  }

  const uid = String(userId);
  if (!bypassCache && cache) {
    const cached = cache.get(uid, now);
    if (cached) return cached;
  }

  if (typeof lookupMember !== 'function') {
    return { allowed: false, reason: 'unavailable' };
  }

  let lookup;
  try {
    lookup = await lookupMember(uid);
  } catch {
    // Fail closed: never grant access or cache transient Discord failures.
    return { allowed: false, reason: 'discord_error' };
  }

  if (!lookup || lookup.unavailable) {
    return { allowed: false, reason: lookup?.reason || 'unavailable' };
  }

  const guildName = lookup.guildName || '';
  const roleInfo = access === 'role' ? inspectGuildRoles(lookup.guildRoles, settings.panelRoleId) : null;
  if (access === 'role' && roleInfo.known && !roleInfo.exists) {
    return { allowed: false, reason: 'role_missing', guildName };
  }

  if (!lookup.member) {
    const denied = { allowed: false, reason: 'not_member', displayName: null, guildName };
    cache?.set(uid, denied, now);
    return denied;
  }

  const displayName = lookup.member.displayName || 'Member';
  const memberRoles = lookup.member.roles instanceof Set
    ? lookup.member.roles
    : new Set((lookup.member.roles || []).map(String));

  if (access === 'everyone') {
    const ok = { allowed: true, reason: 'ok', displayName, guildName };
    cache?.set(uid, ok, now);
    return ok;
  }

  const hasRole = memberRoles.has(String(settings.panelRoleId));
  const outcome = hasRole
    ? { allowed: true, reason: 'ok', displayName, guildName }
    : { allowed: false, reason: 'missing_role', displayName, roleName: roleInfo.name, guildName };
  cache?.set(uid, outcome, now);
  return outcome;
}

export function describeAccessRule(settings, client = null) {
  const access = PANEL_ACCESS_VALUES.includes(settings?.panelAccess) ? settings.panelAccess : 'everyone';
  if (access === 'off') return 'off';
  if (access === 'everyone') return 'everyone';
  if (!settings?.panelRoleId) return 'off — no role selected';
  const guild = resolvePanelGuildSync(client, settings.announcementsChannel);
  const role = guild?.roles?.cache?.get(String(settings.panelRoleId));
  return role ? `role: ${role.name}` : `role: ${settings.panelRoleId}`;
}
