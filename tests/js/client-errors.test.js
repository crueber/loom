/* Unit tests for the client error-handling helpers in web/js/render.js and
 * web/js/settings.js.
 *
 * Those modules are DOM-coupled (they import dom.js, attach delegated
 * listeners at module load), so this file installs a minimal document/window
 * stub first and then dynamic-imports them — the bare `loom/<name>` specifiers
 * resolve through tests/js/resolve.mjs exactly like the browser import map.
 * Only behaviour that is worth pinning lives here: color validation for the
 * column accent (CSS-injection guard) and last-write-wins prefs sequencing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// ---- minimal DOM/browser stubs -----------------------------------------
function fakeEl() {
  return {
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild() {},
    insertBefore() {},
    remove() {},
    replaceWith() {},
    contains() { return false; },
    focus() {},
    blur() {},
    isConnected: false,
    offsetWidth: 0,
    offsetHeight: 0,
    innerHTML: '',
    textContent: '',
  };
}

const windowTarget = new EventTarget();
globalThis.window = Object.assign(windowTarget, {
  matchMedia: undefined,
  location: { hash: '', search: '', pathname: '/' },
  history: { pushState() {} },
});
// The board element needs to hand back the rendered <section class="column">
// nodes so the color post-pass can be observed.
const sections = [];
const boardElStub = fakeEl();
boardElStub.querySelectorAll = function (sel) { return sel === 'section.column' ? sections : []; };
globalThis.document = {
  getElementById(id) { return id === 'board' ? boardElStub : fakeEl(); },
  createElement() { return fakeEl(); },
  addEventListener() {},
  removeEventListener() {},
  querySelector() { return null; },
  querySelectorAll() { return []; },
  body: fakeEl(),
  activeElement: null,
};
globalThis.location = globalThis.window.location;
globalThis.history = globalThis.window.history;

const storage = new Map();
globalThis.localStorage = {
  getItem(k) { k = String(k); return storage.has(k) ? storage.get(k) : null; },
  setItem(k, v) { storage.set(String(k), String(v)); },
  removeItem(k) { storage.delete(String(k)); },
  clear() { storage.clear(); },
};

// fetch stub: every call is queued so a test can settle responses in any
// order (out-of-order PUTs are the whole point).
let pending = [];
globalThis.fetch = function (url, opts) {
  return new Promise(function (resolve) {
    pending.push({
      url: url,
      opts: opts,
      respond(payload, ok, status) {
        resolve({
          ok: ok !== false,
          status: status || 200,
          json() { return Promise.resolve(payload); },
        });
      },
    });
  });
};

const render = await import('loom/render');
const settings = await import('loom/settings');
const data = await import('loom/data');
const { state } = await import('loom/state');

// ---- safeColor ----------------------------------------------------------
test('safeColor accepts hex literals and rejects style fragments', () => {
  assert.equal(render.safeColor('#4c8dff'), '#4c8dff');
  assert.equal(render.safeColor('#abc'), '#abc');
  assert.equal(render.safeColor('#00838F'), '#00838F');
  assert.equal(render.safeColor('#11223344'), '#11223344');
  assert.equal(render.safeColor('#12345'), '#12345');

  // Any non-hex value falls back — no ';', 'url(', quotes or keywords get
  // through to style.setProperty.
  assert.equal(render.safeColor('red;background:url(//evil)'), render.COL_FALLBACK);
  assert.equal(render.safeColor('url(//evil)'), render.COL_FALLBACK);
  assert.equal(render.safeColor(''), render.COL_FALLBACK);
  assert.equal(render.safeColor(undefined), render.COL_FALLBACK);
  assert.equal(render.safeColor('#12'), render.COL_FALLBACK);
  assert.equal(render.safeColor('#123456789'), render.COL_FALLBACK);
  assert.equal(render.safeColor({}), render.COL_FALLBACK);
});

// ---- prefs sequencing ---------------------------------------------------
test('prefs: an older PUT response never overwrites a newer selection', async () => {
  state.auth = { enabled: true, authenticated: true };
  pending = [];
  const p1 = settings.savePrefs({ theme: 'sky', language: 'en', animations: true }, null);
  const p2 = settings.savePrefs({ theme: 'rose', language: 'en', animations: true }, null);
  assert.equal(pending.length, 2, 'both saves hit the API');

  // Newest response lands first, then the stale one arrives late.
  pending[1].respond({ theme: 'rose', language: 'en', animations: true });
  assert.equal(await p2, true);
  assert.equal(data.getPrefs().theme, 'rose');
  pending[0].respond({ theme: 'sky', language: 'en', animations: true });
  assert.equal(await p1, false, 'stale generation reports no write-back');
  assert.equal(data.getPrefs().theme, 'rose', 'stale response is ignored');
});

test('prefs: signed out saves stay local (no API call)', async () => {
  state.auth = { enabled: true, authenticated: false };
  pending = [];
  const ok = await settings.savePrefs({ theme: 'sage', language: 'en', animations: false }, null);
  assert.equal(ok, false);
  assert.equal(pending.length, 0);
  assert.equal(data.getPrefs().theme, 'sage');
});

test('prefs: loom:unauthorized stops further PUTs', async () => {
  state.auth = { enabled: true, authenticated: true };
  windowTarget.dispatchEvent(new Event('loom:unauthorized'));
  pending = [];
  const ok = await settings.savePrefs({ theme: 'honey', language: 'en', animations: true }, null);
  assert.equal(ok, false);
  assert.equal(pending.length, 0, 'no mutation attempted after a 401 signal');
  assert.equal(data.getPrefs().theme, 'honey', 'the local selection still applies');
});
