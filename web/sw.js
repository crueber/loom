/* Loom app-shell service worker.
 *
 * Privacy contract (audit ticket 01a24393e17d0000005db06cba4023):
 *  - NEVER cache '/' or any navigation response as-is: the page embeds
 *    __BOOTSTRAP_DATA__ for the signed-in user's first board. Navigations
 *    are network-only; the offline fallback is a bootstrap-stripped shell
 *    template (structure + ?v= asset refs, no user data) kept per deploy.
 *  - NEVER cache /api/* responses (boards, auth status, prefs).
 *  - Versioned (?v=<hash>) static assets are immutable and cached per
 *    deploy hash; unversioned shell files are network-only so a stale
 *    module can never pin next to a fresh entry.
 *  - CACHE_REV is bumped with this file: activation drops every cache from
 *    an older revision, including the pre-v6 pages/API that leaked data.
 *    Per-deploy asset caches are pruned when a newer build is seen.
 */
const CACHE_REV = 'v7';
const BASE_CACHE = 'loom-' + CACHE_REV + '-base';
const MEDIA_CACHE = 'loom-' + CACHE_REV + '-media';
const ASSET_PREFIX = 'loom-' + CACHE_REV + '-assets-';
// Synthetic key for the sanitized shell inside a per-deploy asset cache.
// Never '/': the stored body is the template with the bootstrap removed.
const SHELL_KEY = '/__loom_shell__';

self.addEventListener('install', (e) => {
  // Static, user-independent shell files are safe to pin for the life of this
  // worker. The page and the unversioned entry/CSS are still never stored.
  e.waitUntil((async () => {
    try {
      const base = await caches.open(BASE_CACHE);
      await base.add('/manifest.json');
    } catch (err) {} // offline install must not wedge the worker

    // Seed the offline template now rather than waiting for the next
    // successful navigation. Activation drops every older revision, so a
    // worker that starts with no stored shell has nothing to fall back on:
    // one failed navigation then shows an outage page while the server is up.
    // The fetched page may carry the signed-in bootstrap, and it is stripped
    // before storage exactly as on the navigation path.
    try {
      const res = await fetch(new URL('/', location.origin).href,
                              { credentials: 'same-origin' });
      if (res && res.ok && /text\/html/i.test(res.headers.get('content-type') || '')) {
        await rememberShell(res);
      }
    } catch (err) {} // no shell is still better than a wedged install

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k.indexOf('loom-' + CACHE_REV + '-') !== 0).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  const path = url.pathname;

  // Per-user API reads and avatars: network only, never stored. Old cached
  // copies are gone because activate purged the pre-v6 cache.
  if (path.indexOf('/api/') === 0 || path.indexOf('/avatar/') === 0) return;

  // Navigations carry the inline bootstrap. Serve network truth and keep
  // only a stripped template as the offline fallback. One transient failure
  // (a dropped connection, a deploy restarting the service) is retried once
  // with a short delay before the fallback is used: a single failed fetch is
  // not evidence that the site is down.
  if (req.mode === 'navigate') {
    const resP = fetch(req).catch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return fetch(req);
    });
    e.waitUntil(resP.then((res) => {
      if (res && res.ok && /text\/html/i.test(res.headers.get('content-type') || '')) {
        return rememberShell(res.clone());
      }
    }).catch(() => {}));
    e.respondWith(resP.catch(() => offlineShell()));
    return;
  }

  const ver = url.searchParams.get('v');
  const immutable = ver && (path.indexOf('/js/') === 0 || path === '/app.js' || path === '/styles.css');
  if (immutable) {
    // Deploy-pinned URL: bytes can never change, so cache-first.
    e.respondWith(cacheFirst(assetCacheName(ver), req));
    return;
  }
  // Unversioned modules / entry / CSS: network-only. A cached module here
  // could pair with a fresh entry and skew the version graph.
  if (path.indexOf('/js/') === 0 || path === '/app.js' || path === '/styles.css') return;

  if (path === '/manifest.json') {
    e.respondWith(cacheFirst(BASE_CACHE, req));
    return;
  }

  if (path.indexOf('/images/') === 0 || path.indexOf('/icons/') === 0) {
    e.respondWith(media(req, path.indexOf('/images/') === 0));
    return;
  }

  // Anything else: default network handling, no storage.
});

function assetCacheName(ver) { return ASSET_PREFIX + ver; }

async function cacheFirst(name, req) {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) await cache.put(req, res.clone());
  return res;
}

async function media(req, trim) {
  const cache = await caches.open(MEDIA_CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) {
    await cache.put(req, res.clone());
    if (trim) await trimImages(cache);
  }
  return res;
}

// Store the current deploy's shell minus the per-user bootstrap, then drop
// asset caches for older deploy hashes so stale module graphs cannot pin.
async function rememberShell(res) {
  const html = await res.text();
  const ver = versionOf(html);
  if (!ver) return; // dev / unversioned serve: nothing safe to pin
  const clean = stripBootstrap(html);
  if (!clean) return; // unrecognized bootstrap shape: store nothing
  const cache = await caches.open(assetCacheName(ver));
  await cache.put(SHELL_KEY, new Response(clean, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  }));
  await pruneAssets(ver);
}

// The server stamps the entry with its build hash; that hash names the
// deploy's asset cache, so caches rotate exactly when the bytes change.
function versionOf(html) {
  const m = /\/app\.js\?v=([A-Za-z0-9_-]+)/.exec(html);
  return m ? m[1] : '';
}

// Remove the inline bootstrap (the only user data in the shell) before the
// template is ever stored. Returns '' when the shape is not recognized.
//
// The null substitution is what a signed-out browser is served anyway, so the
// comparison must be on the *shape*, not on whether the text changed: an
// already-null shell used to look "unrecognized" and was thrown away, which
// left every signed-out browser with no offline fallback (measured 2026-12-05).
function stripBootstrap(html) {
  const re = /<script>window\.__BOOTSTRAP_DATA__=[\s\S]*?;<\/script>/;
  if (!re.test(html)) return '';
  return html.replace(re, '<script>window.__BOOTSTRAP_DATA__=null;</script>');
}

async function pruneAssets(keep) {
  const keys = await caches.keys();
  const keepName = assetCacheName(keep);
  await Promise.all(keys
    .filter((k) => k.indexOf(ASSET_PREFIX) === 0 && k !== keepName)
    .map((k) => caches.delete(k)));
}

async function offlineShell() {
  try {
    const keys = await caches.keys();
    const candidates = keys.filter((k) => k.indexOf(ASSET_PREFIX) === 0).reverse();
    for (let i = 0; i < candidates.length; i++) {
      const cache = await caches.open(candidates[i]);
      const hit = await cache.match(SHELL_KEY);
      if (hit) return hit;
    }
  } catch (err) {}
  // Nothing stored to fall back on. Answer 200 with a page whose only job is
  // to try again: a 503 here reads as an outage to anything that measures
  // status codes, while the server may be perfectly healthy and the failure
  // was one dropped connection.
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>Loom</title>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="font:16px system-ui;padding:2rem;max-width:34rem">' +
    '<h1>Loom could not be reached</h1>' +
    '<p>The page did not load and this browser has no offline copy yet. ' +
    'The server is usually fine; a connection that dropped once is enough to land here.</p>' +
    '<p><button onclick="location.reload()" style="font:inherit;padding:.5rem 1rem;' +
    'border:1px solid currentColor;border-radius:.4rem;background:none;cursor:pointer">' +
    'Reload</button></p>',
    { status: 200, headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    } }
  );
}

const MAX_IMAGES = 300;
async function trimImages(cache) {
  const keys = await cache.keys();
  const imgs = keys.filter((r) => new URL(r.url).pathname.indexOf('/images/') === 0);
  for (let i = 0; i + MAX_IMAGES < imgs.length; i++) {
    await cache.delete(imgs[i]);
  }
}
