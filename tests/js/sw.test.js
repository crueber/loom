/* Service-worker privacy contract (ticket 01a24393e17d0000005db06cba4023).
 *
 * web/sw.js is a classic worker script, not a module, so it is loaded in a
 * vm sandbox with fake caches/fetch/self and its real listeners are
 * dispatched. This proves the behaviour the browser relies on:
 *   - '/' (inline bootstrap) and /api/* are never stored,
 *   - the stored offline template has the bootstrap stripped,
 *   - versioned assets cache per deploy hash; unversioned ones pass through,
 *   - activation purges pre-v6 caches (the ones that held user pages/API).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../../web/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://loom.test';
const BASE = 'loom-v7-base';
const ASSET = 'loom-v7-assets-abc123';
const SECRET = 'TOP-SECRET-BOARD';

function urlKey(req) {
  return typeof req === 'string' ? new URL(req, ORIGIN).href : req.url;
}

function sandbox(handler) {
  const store = new Map();
  const calls = [];
  let route = handler;
  const fetchStub = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push(url);
    return route(url);
  };
  const cacheFor = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const m = store.get(name);
    return {
      match: async (req) => {
        const hit = m.get(urlKey(req));
        return hit ? hit.clone() : undefined;
      },
      put: async (req, res) => { m.set(urlKey(req), res.clone()); },
      add: async (u) => {
        const res = await fetchStub(u);
        if (!res.ok) throw new Error('add ' + u);
        m.set(urlKey(u), res);
      },
      keys: async () => [...m.keys()].map((url) => ({ url })),
      delete: async (req) => m.delete(urlKey(req)),
    };
  };
  const caches = {
    open: async (name) => cacheFor(name),
    keys: async () => [...store.keys()],
    delete: async (name) => store.delete(name),
  };
  const listeners = {};
  const ctx = {
    self: {
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    location: { origin: ORIGIN },
    caches,
    fetch: fetchStub,
    Response,
    URL,
    console,
    setTimeout,
    clearTimeout,
    };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return {
    store,
    calls,
    listeners,
    setHandler: (fn) => { route = fn; },
  };
}

function dispatch(env, request) {
  const out = { responded: false, response: undefined, waited: [] };
  env.listeners.fetch({
    request,
    respondWith: (p) => { out.responded = true; out.response = p; },
    waitUntil: (p) => { out.waited.push(p); },
  });
  return out;
}

function storedText(env, cacheName, requestURL) {
  const cache = env.store.get(cacheName);
  const res = cache.get(new URL(requestURL, ORIGIN).href);
  return res.text();
}

const PAGE = '<!doctype html><html><head>' +
  '<link rel="stylesheet" href="/styles.css?v=abc123"></head><body>' +
  '<script>window.__BOOTSTRAP_DATA__={"board":{"id":"b1","title":"' + SECRET + '"}};</script>' +
  '<script type="module" src="/app.js?v=abc123"></script></body></html>';

test('install precaches the manifest and seeds the offline template', async () => {
  const env = sandbox(async (url) => {
    if (/\/manifest\.json$/.test(url)) return new Response('{}');
    return new Response(PAGE, { headers: { 'Content-Type': 'text/html' } });
  });
  let install;
  env.listeners.install({ waitUntil: (p) => { install = p; } });
  await install;
  const base = env.store.get(BASE);
  assert.ok(base, 'base cache created');
  assert.deepEqual([...base.keys()], [new URL('/manifest.json', ORIGIN).href]);
  assert.ok(!env.calls.some((u) => /\/app\.js|\/styles\.css/.test(u)), 'no entry/CSS prefetch');

  const template = await storedText(env, ASSET, '/__loom_shell__');
  assert.ok(template.includes('/app.js?v=abc123'), 'offline template seeded at install');
  assert.ok(!template.includes(SECRET), 'bootstrap stripped before storage');
  assert.ok(!env.store.get(ASSET).has(ORIGIN + '/'), 'the page itself is never stored');
});

test('a failed navigation is retried once before the fallback', async () => {
  let calls = 0;
  const env = sandbox(async () => {
    calls += 1;
    if (calls === 1) throw new Error('dropped');
    return new Response(PAGE, { headers: { 'Content-Type': 'text/html' } });
  });
  const ev = dispatch(env, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' });
  const res = await ev.response;
  assert.equal(res.status, 200, 'the retry served the real page');
  assert.equal(calls, 2, 'exactly one retry');
  assert.ok((await res.text()).includes('__BOOTSTRAP_DATA__'), 'network page, not the fallback');
});

test('with nothing cached the fallback is a 200 page that offers a reload', async () => {
  const env = sandbox(async () => { throw new Error('offline'); });
  const ev = dispatch(env, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' });
  const res = await ev.response;
  const body = await res.text();
  assert.equal(res.status, 200, 'no 503: a status code is not an outage signal');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(body.includes('location.reload()'), 'offers a reload');
});

test('activate purges caches from the old user-bearing revision', async () => {
  const env = sandbox(async () => new Response('ok'));
  env.store.set('loom-shell-v5', new Map());
  env.store.set(BASE, new Map());
  let activate;
  env.listeners.activate({ waitUntil: (p) => { activate = p; } });
  await activate;
  assert.ok(!env.store.has('loom-shell-v5'), 'legacy cache deleted');
  assert.ok(env.store.has(BASE), 'current cache kept');
});

test('navigation never stores the page; offline template has no bootstrap', async () => {
  const env = sandbox(async () => new Response(PAGE, { headers: { 'Content-Type': 'text/html' } }));
  const ev = dispatch(env, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' });
  assert.ok(ev.responded);
  const res = await ev.response;
  assert.equal(res.status, 200, 'online response served');
  await Promise.all(ev.waited);

  for (const [name, cache] of env.store) {
    assert.ok(!cache.has(ORIGIN + '/'), name + ' must not cache /');
  }
  const template = await storedText(env, ASSET, '/__loom_shell__');
  assert.ok(!template.includes(SECRET), 'bootstrap payload stripped');
  assert.ok(template.includes('window.__BOOTSTRAP_DATA__=null'), 'explicit null bootstrap');
  assert.ok(template.includes('/app.js?v=abc123'), 'versioned asset refs kept for offline');
});

test('offline navigation serves the stripped template, never a user page', async () => {
  const env = sandbox(async () => new Response(PAGE, { headers: { 'Content-Type': 'text/html' } }));
  const online = dispatch(env, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' });
  await online.response;
  await Promise.all(online.waited);

  env.setHandler(async () => { throw new Error('offline'); });
  const offline = dispatch(env, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' });
  const res = await offline.response;
  const body = await res.text();
  assert.ok(!body.includes(SECRET));
  assert.ok(body.includes('window.__BOOTSTRAP_DATA__=null'));
});

test('a signed-out shell (bootstrap already null) is still stored', async () => {
  const anon = '<!doctype html><html><head></head><body>' +
    '<script>window.__BOOTSTRAP_DATA__=null;</script>' +
    '<script type="module" src="/app.js?v=abc123"></script></body></html>';
  const env = sandbox(async () => new Response(anon, { headers: { 'Content-Type': 'text/html' } }));
  const ev = dispatch(env, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' });
  await ev.response;
  await Promise.all(ev.waited);
  const template = await storedText(env, ASSET, '/__loom_shell__');
  assert.ok(template.includes('/app.js?v=abc123'), 'anonymous shell is a usable fallback');
});

test('an unrecognized page shape is never stored as a template', async () => {
  const html = '<!doctype html><html><body>unexpected shell</body></html>';
  const env = sandbox(async () => new Response(html, { headers: { 'Content-Type': 'text/html' } }));
  const ev = dispatch(env, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' });
  await ev.response;
  await Promise.all(ev.waited);
  assert.equal(env.store.size, 0, 'nothing cached when the bootstrap cannot be stripped');
});

test('api reads pass through the network and are never stored', async () => {
  const env = sandbox(async () => new Response('{"boards":["private"]}'));
  for (const path of ['/api/boards', '/api/auth/status', '/api/me/prefs']) {
    const ev = dispatch(env, { method: 'GET', mode: 'cors', url: ORIGIN + path });
    assert.equal(ev.responded, false, path + ' is network-only');
  }
});

test('versioned assets cache-first per deploy; unversioned assets pass through', async () => {
  const env = sandbox(async () => new Response('export const x = 1'));
  const first = dispatch(env, { method: 'GET', mode: 'cors', url: ORIGIN + '/js/x.js?v=abc123' });
  await first.response;
  const before = env.calls.length;
  const second = dispatch(env, { method: 'GET', mode: 'cors', url: ORIGIN + '/js/x.js?v=abc123' });
  await second.response;
  assert.equal(env.calls.length, before, 'second versioned load came from cache');

  for (const path of ['/js/x.js', '/app.js', '/styles.css']) {
    const ev = dispatch(env, { method: 'GET', mode: 'cors', url: ORIGIN + path });
    assert.equal(ev.responded, false, path + ' unversioned must not be pinned');
  }
});
