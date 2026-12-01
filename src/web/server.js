import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi, buildPublicSnapshot } from './api.js';
import {
  SESSION_COOKIE,
  isPrivateAddress,
  isExternalRequest,
  isSecurePanelUrl,
  originMatchesPanelUrl,
  deriveSigningKey,
  signSession,
  verifySession,
  parseCookies,
  formatSessionCookie,
  formatClearSessionCookie,
  defaultTokenStore,
  createAccessCache,
  createMemberLookup,
  checkPanelAccess,
  resolvePanelGuildSync,
  describeAccessRule
} from './auth.js';
import * as db from '../database.js';
import * as sources from '../bgg/sources.js';

export { isPrivateAddress };

// A dependency-free control panel for the bot, served by the same process.
//
// Why node:http and not Express: this container's whole job is to idle until a
// cron tick. Express plus its dependency tree is roughly 2 MB of resident
// memory and ~50 modules to keep patched, in exchange for routing sugar that
// three dozen lines cover here. The server holds no per-request state and no
// session store; the only long-lived allocations are a small cache of the
// static files, short-lived single-use login tokens, and a 60s member cache.

const ASSET_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MAX_BODY_BYTES = 256 * 1024;
// Geekgroup dumps are a few MB; this is the upload-only cap, not the JSON one.
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
const DEFAULT_DISPLAY_NAME = 'Game Night';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

// Read-once cache. In a running container these files never change, so the
// alternative is a disk hit on every page load for no benefit.
//
// Off outside production, because the first thing anyone customising this panel
// does is edit app.css and reload -- and a cache that survives the edit makes it
// look like the change did nothing. `npm run web` therefore picks up edits on
// refresh, while the shipped container still reads each file exactly once.
const CACHE_ASSETS = process.env.NODE_ENV === 'production';
const assetCache = new Map();

function readAsset(name) {
  if (CACHE_ASSETS && assetCache.has(name)) return assetCache.get(name);
  const full = path.join(ASSET_DIR, name);
  // Defence in depth: nothing builds `name` from user input today, and this
  // makes sure that stays true if a future route does.
  if (!full.startsWith(ASSET_DIR + path.sep)) return null;
  let entry;
  try {
    entry = { body: fs.readFileSync(full), type: MIME[path.extname(name)] || 'application/octet-stream' };
  } catch {
    // Cache the miss too, so a typo'd route cannot turn into a stat() per hit.
    entry = null;
  }
  if (CACHE_ASSETS) assetCache.set(name, entry);
  return entry;
}

// -------------------------------------------------------------
// AUTH PAGES (no inline script -- CSP keeps script-src 'self')
// -------------------------------------------------------------

function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function renderAuthPage({ title, heading, bodyHtml, hintHtml = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light dark">
<title>${escHtml(title)}</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><text y='13' font-size='13'>&#127922;</text></svg>">
<style>
  :root {
    color-scheme: light dark;
    --bg: #f4f5f7;
    --panel: #ffffff;
    --panel-2: #f7f8fa;
    --line: #e2e5ea;
    --ink: #16191d;
    --ink-2: #4a515b;
    --ink-dim: #6b7480;
    --accent: #4f46e5;
    --accent-ink: #ffffff;
    --r-sm: 6px;
    --r-lg: 14px;
    --shadow: 0 1px 2px rgba(16, 24, 40, .05), 0 1px 3px rgba(16, 24, 40, .08);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #101216;
      --panel: #191c21;
      --panel-2: #1f2329;
      --line: #2c313a;
      --ink: #e9ecf1;
      --ink-2: #b6bdc8;
      --ink-dim: #8d96a3;
      --accent: #8b83ff;
      --accent-ink: #14121f;
      --shadow: none;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 1.5rem 1rem;
    background: var(--bg);
    color: var(--ink);
    font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main {
    width: 100%;
    max-width: 26rem;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow);
    padding: 1.5rem;
  }
  h1 {
    margin: 0 0 .5rem;
    font-size: 1.15rem;
    font-weight: 650;
    letter-spacing: -.01em;
  }
  p { margin: 0 0 1rem; color: var(--ink-2); }
  p:last-child { margin-bottom: 0; }
  .hint { font-size: .84rem; color: var(--ink-dim); margin-top: .85rem; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: .9em;
    background: var(--panel-2);
    border: 1px solid var(--line);
    border-radius: var(--r-sm);
    padding: .05rem .35rem;
    color: var(--ink);
  }
  .btn {
    display: inline-block;
    font: inherit;
    font-weight: 600;
    background: var(--accent);
    color: var(--accent-ink);
    border: 1px solid var(--accent);
    border-radius: var(--r-sm);
    padding: .5rem 1.1rem;
    cursor: pointer;
  }
  .btn:hover { filter: brightness(1.08); }
  .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
</head>
<body>
  <main>
    <h1>${escHtml(heading)}</h1>
    ${bodyHtml}
    ${hintHtml ? `<p class="hint">${hintHtml}</p>` : ''}
  </main>
</body>
</html>`;
}

function renderLoginPage({ displayName, token }) {
  return renderAuthPage({
    title: `Sign in — ${displayName}`,
    heading: displayName,
    bodyHtml: `<p>Press Continue to open the control panel.</p>
    <form method="POST" action="/login">
      <input type="hidden" name="t" value="${escHtml(token)}">
      <button type="submit" class="btn">Continue</button>
    </form>`,
    hintHtml: 'This link works once and signs you in for 30 days.'
  });
}

function renderLoginErrorPage({ displayName, message }) {
  return renderAuthPage({
    title: `Sign in — ${displayName}`,
    heading: displayName,
    bodyHtml: `<p>${escHtml(message)}</p>`
  });
}

function renderSignedOutPage({ displayName, guildName = '', reason = 'signed_out', roleName = null }) {
  let bodyHtml;
  let hintHtml = '';

  if (reason === 'discord_error') {
    bodyHtml = "<p>Can't reach Discord right now to check your access. Try again in a moment.</p>";
  } else if (reason === 'off') {
    bodyHtml = '<p>Remote access is currently turned off. Open the panel from your home network, or ask an admin to turn it on.</p>';
  } else if (reason === 'role_missing') {
    bodyHtml = "<p>Remote access is set to a Discord role that isn't configured or no longer exists. Pick a role from your home network.</p>";
  } else if (reason === 'missing_role') {
    const rolePart = roleName ? ` You need the <strong>${escHtml(roleName)}</strong> role` : '';
    const guildPart = rolePart && guildName ? ` in <strong>${escHtml(guildName)}</strong>` : '';
    bodyHtml = `<p>You don't have access to the panel.${rolePart}${guildPart}${rolePart ? '.' : ''}</p>`;
    if (guildName) {
      hintHtml = `Run <code>/panel</code> in <strong>${escHtml(guildName)}</strong> if your roles have changed.`;
    }
  } else if (reason === 'not_member') {
    bodyHtml = guildName
      ? `<p>You don't have access to the panel. You need to be a member of <strong>${escHtml(guildName)}</strong>.</p>`
      : "<p>You don't have access to the panel.</p>";
  } else {
    bodyHtml = guildName
      ? `<p>Open the panel from Discord: run <code>/panel</code> in <strong>${escHtml(guildName)}</strong>.</p>`
      : '<p>Open the panel from Discord: run <code>/panel</code> in your server.</p>';
    hintHtml = 'You can also use the Open panel button on an RSVP post.';
  }

  return renderAuthPage({
    title: displayName,
    heading: displayName,
    bodyHtml,
    hintHtml
  });
}

// -------------------------------------------------------------
// PLUMBING
// -------------------------------------------------------------

function send(res, status, type, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    // The panel loads no off-origin *code*, so lock that down rather than
    // leaving a schedule editor open to an injected script. Images are the one
    // exception: member avatars are served from BGG's CDN, and proxying them
    // would mean a cache directory to maintain for the sake of four thumbnails.
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://cf.geekdo-images.com https://cf.geekdo-static.com",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders
  });
  res.end(body);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(payload), extraHeaders);
}

function sendAsset(res, name, status = 200, extraHeaders = {}) {
  const asset = readAsset(name);
  if (!asset) return send(res, 404, 'text/plain; charset=utf-8', 'Not found', extraHeaders);
  return send(res, status, asset.type, asset.body, extraHeaders);
}

function sendRedirect(res, location, extraHeaders = {}) {
  res.writeHead(303, {
    Location: location,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders
  });
  res.end();
}

function readLimitedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (tooLarge) return;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(new Error('Request body too large.'));
      else resolve(Buffer.concat(chunks).toString('utf-8'));
    });
    req.on('error', reject);
  });
}

function readBody(req) {
  return readLimitedBody(req, MAX_BODY_BYTES).then(raw => {
    if (!raw.trim()) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error('Request body was not valid JSON.');
    }
  });
}

function readFormBody(req) {
  return readLimitedBody(req, MAX_BODY_BYTES).then(raw => new URLSearchParams(raw));
}

// -------------------------------------------------------------
// ROUTING
// -------------------------------------------------------------

async function route(req, res, ctx) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (pathname === '/healthz') {
    return sendJson(res, 200, { ok: true });
  }

  // --- public, unauthenticated, safe to proxy to the internet ---
  //
  // The snapshot route matches on the suffix so it answers whether or not the
  // reverse proxy in front of it rewrites the path prefix. Getting that wrong
  // is the classic way a proxied page ends up showing an empty table.
  if (req.method === 'GET' && pathname.endsWith('/schedule.json')) {
    return send(res, 200, 'application/json; charset=utf-8',
      JSON.stringify(buildPublicSnapshot(), null, 2),
      { 'Cache-Control': 'public, max-age=60' });
  }
  if (req.method === 'GET' && (pathname === '/public' || pathname.endsWith('/public/index.html'))) {
    return sendAsset(res, 'public.html');
  }
  // Matched on the suffix for the same reason the snapshot is: the public page
  // is the one thing here meant to sit behind a reverse proxy, and its script
  // has to load whether or not the proxy rewrites the path prefix.
  if (req.method === 'GET' && pathname.endsWith('/public.js')) {
    return sendAsset(res, 'public.js');
  }

  const settings = db.getSettings();
  const displayName = settings.displayName || DEFAULT_DISPLAY_NAME;
  const panelGuild = resolvePanelGuildSync(ctx.deps.client, settings.announcementsChannel);
  const panelGuildName = panelGuild?.name || '';
  const allowRemote = String(process.env.WEB_ALLOW_REMOTE).toLowerCase() === 'true';
  const external = isExternalRequest(req, settings.panelUrl);

  // --- sign-in link redemption & sign-out ---
  // GET /login never consumes the token so Discord's link previewer and browser
  // prefetches cannot burn a single-use link before the person taps Continue.
  if (pathname === '/login') {
    if (req.method === 'GET') {
      const token = url.searchParams.get('t') || '';
      return send(res, 200, 'text/html; charset=utf-8', renderLoginPage({ displayName, token }));
    }
    if (req.method === 'POST') {
      let params;
      try {
        params = await readFormBody(req);
      } catch (err) {
        return send(res, 400, 'text/html; charset=utf-8', renderLoginErrorPage({ displayName, message: err.message }));
      }
      const token = params.get('t') || '';
      const redeemed = ctx.tokenStore.redeem(token);
      if (!redeemed) {
        return send(res, 400, 'text/html; charset=utf-8', renderLoginErrorPage({
          displayName,
          message: 'This link has expired. Run /panel in Discord for a new one.'
        }));
      }
      if (!ctx.signingKey) {
        return send(res, 503, 'text/html; charset=utf-8', renderLoginErrorPage({
          displayName,
          message: "Remote access isn't available right now."
        }));
      }

      const access = await checkPanelAccess({
        userId: redeemed.userId,
        settings,
        lookupMember: ctx.lookupMember,
        cache: ctx.accessCache,
        bypassCache: true
      });
      if (!access.allowed) {
        const status = access.reason === 'discord_error' ? 503 : 403;
        return send(res, status, 'text/html; charset=utf-8', renderSignedOutPage({
          displayName,
          guildName: access.guildName || panelGuildName,
          reason: access.reason,
          roleName: access.roleName
        }));
      }

      const cookieValue = signSession(redeemed.userId, ctx.signingKey);
      return sendRedirect(res, '/', {
        'Set-Cookie': formatSessionCookie(cookieValue, { secure: isSecurePanelUrl(settings.panelUrl) })
      });
    }
  }

  if (pathname === '/logout' && req.method === 'POST') {
    if (!allowRemote && external && !originMatchesPanelUrl(req, settings.panelUrl)) {
      return sendJson(res, 403, { error: 'Cross-site request blocked: Origin does not match the configured panel address.' });
    }
    return sendRedirect(res, '/', {
      'Set-Cookie': formatClearSessionCookie({ secure: isSecurePanelUrl(settings.panelUrl) })
    });
  }

  // --- everything below is the control panel ---
  let session = null;
  const extraHeaders = {};

  if (!allowRemote && external) {
    let denyReason = null;
    let denyGuild = panelGuildName;
    let denyRole = null;

    if (!ctx.signingKey) {
      denyReason = 'unavailable';
    } else {
      const cookies = parseCookies(req.headers.cookie);
      const verified = verifySession(cookies[SESSION_COOKIE], ctx.signingKey);
      if (!verified) {
        denyReason = 'signed_out';
      } else {
        const access = await checkPanelAccess({
          userId: verified.uid,
          settings,
          lookupMember: ctx.lookupMember,
          cache: ctx.accessCache,
          bypassCache: false
        });
        if (!access.allowed) {
          denyReason = access.reason;
          denyGuild = access.guildName || panelGuildName;
          denyRole = access.roleName || null;
        } else {
          session = { uid: verified.uid, displayName: access.displayName || 'Member' };
          if (verified.shouldRenew) {
            const fresh = signSession(verified.uid, ctx.signingKey);
            extraHeaders['Set-Cookie'] = formatSessionCookie(fresh, {
              secure: isSecurePanelUrl(settings.panelUrl)
            });
          }
        }
      }
    }

    if (denyReason) {
      const isDiscordErr = denyReason === 'discord_error';
      const status = isDiscordErr ? 503 : 401;
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return sendJson(
          res,
          status,
          isDiscordErr
            ? { error: "Can't reach Discord right now. Try again in a moment." }
            : { error: 'Sign in required. Run /panel in Discord for a new link.', signedOut: true }
        );
      }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return send(res, status, 'text/html; charset=utf-8', renderSignedOutPage({
          displayName,
          guildName: denyGuild,
          reason: denyReason,
          roleName: denyRole
        }));
      }
      return send(res, status, 'text/plain; charset=utf-8',
        isDiscordErr ? "Can't reach Discord right now." : 'Sign in required.');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD' && !originMatchesPanelUrl(req, settings.panelUrl)) {
      return sendJson(res, 403, {
        error: 'Cross-site request blocked: Origin does not match the configured panel address.'
      });
    }
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    return sendAsset(res, 'admin.html', 200, extraHeaders);
  }
  // search.js is imported by app.js as an ES module, and imported again by the
  // Discord command layer, so both surfaces rank search results identically.
  if (req.method === 'GET' &&
      (pathname === '/app.css' || pathname === '/app.js' || pathname === '/search.js')) {
    return sendAsset(res, pathname.slice(1), 200, extraHeaders);
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        if (req.method === 'POST' && pathname === '/api/games/import-upload') {
          body = {
            file: url.searchParams.get('file') || '',
            text: await readLimitedBody(req, MAX_IMPORT_BYTES)
          };
        } else {
          body = await readBody(req);
        }
      } catch (err) {
        return sendJson(res, 400, { error: err.message }, extraHeaders);
      }
    }
    const result = await handleApi({
      method: req.method,
      segments: pathname.split('/').filter(Boolean).slice(1),
      body,
      deps: ctx.apiDeps,
      session,
      external: !allowRemote && external
    });
    return sendJson(res, result.status, result.payload, extraHeaders);
  }

  return send(res, 404, 'text/plain; charset=utf-8', 'Not found', extraHeaders);
}

// -------------------------------------------------------------
// LIFECYCLE
// -------------------------------------------------------------

// Libraries from before per-source files are rebuilt from their raw downloads
// once, here, rather than on the first request that happens to read one. Never
// fatal: the panel is more use running with an old collection than not at all.
function migrateCollection() {
  try {
    const result = sources.migrate(db.getAllPlayers());
    if (result.migrated) {
      console.log(`🎲 Rebuilt collection sources from the raw archive: ${result.sources.join(', ')}.`);
    }
  } catch (err) {
    console.error('❌ Collection source migration failed:', err.message);
  }
}

export function startWebServer(deps = {}) {
  // Before the port check: Discord's /games reads the collection whether or
  // not the panel is served.
  migrateCollection();

  const port = Number(process.env.WEB_PORT ?? 8120);
  if (!port) {
    console.log('🌐 Web control panel disabled (WEB_PORT=0).');
    return null;
  }

  // 0.0.0.0 inside the container is not the same thing as exposing it: Docker
  // publishes nothing you did not ask it to. Binding to loopback instead would
  // make the panel unreachable even from the machine running the container,
  // because the container's loopback is its own.
  const host = process.env.WEB_HOST || '0.0.0.0';

  const botToken = deps.botToken !== undefined ? deps.botToken : process.env.DISCORD_TOKEN;
  const signingKey = deps.signingKey ?? deriveSigningKey(botToken);
  const accessCache = deps.accessCache || createAccessCache();
  const tokenStore = deps.tokenStore || defaultTokenStore;
  const lookupMember = deps.lookupMember || createMemberLookup(deps.client);

  const apiDeps = {
    ...deps,
    onAccessSettingsChanged: () => {
      accessCache.clear();
      deps.onAccessSettingsChanged?.();
    }
  };
  const ctx = { deps, apiDeps, signingKey, accessCache, tokenStore, lookupMember };

  const server = http.createServer((req, res) => {
    route(req, res, ctx).catch(err => {
      console.error('Web request failed:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error.' });
      else res.end();
    });
  });

  // An idle keep-alive socket per browser tab is free; a slow-loris one is not.
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.error(`❌ Web control panel could not start: port ${port} is already in use.`);
      console.error('   Set WEB_PORT to a free port, or WEB_PORT=0 to turn the panel off.');
    } else {
      console.error('❌ Web control panel error:', err.message);
    }
  });

  server.listen(port, host, () => {
    console.log(`🌐 Web control panel listening on http://${host}:${port}`);
    console.log(`   • Control panel: http://localhost:${port}/`);
    console.log(`   • Public page:   http://localhost:${port}/public`);
    const settings = db.getSettings();
    if (settings.panelUrl) {
      console.log(`   • Remote access: ${settings.panelUrl} (${describeAccessRule(settings, deps.client)})`);
    }
    if (String(process.env.WEB_ALLOW_REMOTE).toLowerCase() === 'true') {
      console.warn('   ⚠️  WEB_ALLOW_REMOTE=true: the panel answers any address. Put auth in front of it.');
    }
  });

  return server;
}

export function stopWebServer(server) {
  if (!server) return;
  server.closeAllConnections?.();
  server.close();
}
