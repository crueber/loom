#!/usr/bin/env node
/* Headless DOM smoke test for Loom, driven over the Chrome DevTools
 * Protocol with Node's built-in WebSocket. No npm dependencies.
 *
 * scripts/dom-test.sh builds and starts the real server (scratch SQLite DB,
 * free port) and calls this file. The app is exercised the way a person
 * would: seeded board → real mouse clicks, key events and typing against a
 * fresh browser profile, then the resulting DOM + server state are checked.
 *
 * Usage (normally via scripts/dom-test.sh):
 *   node tests/dom/run.mjs --url http://127.0.0.1:PORT --chrome /path/to/chrome --tmp DIR
 *   node tests/dom/run.mjs --which-chrome     # print a chromium binary or nothing
 *
 * Exit codes: 0 pass (or SKIP with no chromium), 1 assertion/harness failure.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// ---- CLI ---------------------------------------------------------------
const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

// ---- chromium discovery ------------------------------------------------
const CHROME_NAMES = [
  'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable',
  'chrome', 'chrome-headless-shell', 'brave-browser', 'microsoft-edge',
];

function isExecutable(p) {
  try {
    return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.X_OK), true);
  } catch {
    return false;
  }
}

function fromPath() {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of CHROME_NAMES) {
    for (const dir of dirs) {
      const p = path.join(dir, name);
      if (isExecutable(p)) return p;
    }
  }
  return null;
}

// Playwright/puppeteer browser caches, newest first: useful on dev boxes
// and CI images where chromium is downloaded but not on PATH.
function fromBrowserCaches() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'puppeteer'),
    '/ms-playwright',
  ].filter(Boolean);
  const rels = {
    'chromium_headless_shell-': [
      'chrome-headless-shell-linux64/chrome-headless-shell',
      'chrome-headless-shell-mac-arm64/chrome-headless-shell',
      'chrome-headless-shell-mac-x64/chrome-headless-shell',
    ],
    'chromium-': [
      'chrome-linux64/chrome',
      'chrome-linux/chrome',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    ],
  };
  const found = [];
  for (const root of roots) {
    let entries;
    try { entries = fs.readdirSync(root); } catch { continue; }
    entries.sort().reverse();
    for (const entry of entries) {
      for (const [prefix, paths] of Object.entries(rels)) {
        if (!entry.startsWith(prefix)) continue;
        for (const rel of paths) found.push(path.join(root, entry, rel));
      }
    }
  }
  return found;
}

function findChrome() {
  const explicit = process.env.LOOM_CHROME || process.env.CHROME_PATH || process.env.CHROME;
  if (explicit && isExecutable(explicit)) return explicit;
  const onPath = fromPath();
  if (onPath) return onPath;
  return fromBrowserCaches().find(isExecutable) || null;
}

if (argv.includes('--which-chrome')) {
  const found = findChrome();
  if (found) console.log(found);
  process.exit(0);
}

// ---- small helpers -----------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ---- CDP client --------------------------------------------------------
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.sessionId = null;
    this.closed = false;
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('message', (ev) => this.onMessage(ev.data));
      ws.addEventListener('open', () => resolve(this), { once: true });
      ws.addEventListener('error', (ev) => reject(new Error('CDP websocket error: ' + (ev.message || 'unknown'))), { once: true });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: rej } of this.pending.values()) rej(new Error('CDP socket closed'));
        this.pending.clear();
      });
    });
  }

  onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message + ' (code ' + msg.error.code + ')'));
      else resolve(msg.result);
      return;
    }
    if (msg.method) {
      for (const fn of (this.listeners.get(msg.method) || []).slice()) {
        try { fn(msg.params, msg.sessionId); } catch { /* listener bugs must not kill the run */ }
      }
    }
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}, sessionId = this.sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    try { this.ws.close(); } catch { /* already gone */ }
  }
}

// ---- browser plumbing --------------------------------------------------
async function waitForDevTools(port, child, stderrTail) {
  const deadline = Date.now() + 30000;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('chromium exited early (code ' + child.exitCode + ')\n' + stderrTail.join(''));
    }
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/version', { cache: 'no-store' });
      if (res.ok) {
        const info = await res.json();
        if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl;
      }
      lastErr = 'HTTP ' + res.status;
    } catch (err) {
      lastErr = err.message;
    }
    await sleep(100);
  }
  throw new Error('chromium DevTools never answered on port ' + port + ' (' + lastErr + ')\n' + stderrTail.join(''));
}

async function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
  for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(50);
  if (child.exitCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
  }
}

// ---- HTTP seed ---------------------------------------------------------
async function http(base, method, apiPath, body) {
  const res = await fetch(base + apiPath, {
    method,
    cache: 'no-store',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(method + ' ' + apiPath + ' -> HTTP ' + res.status + ': ' + text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}

function countCards(tree) {
  return Object.values(tree.cards || {}).reduce((n, cards) => n + (cards ? cards.length : 0), 0);
}

// The server seeds one Home board on a fresh DB (1 column, 1 card). Fill it
// out to 5 columns / 10 cards so first paint has a realistic board.
async function seed(base) {
  const boards = await http(base, 'GET', '/api/boards');
  assert(Array.isArray(boards) && boards.length > 0, 'server exposed no boards');
  const home = boards.find((b) => b.title === 'Home') || boards[0];
  let tree = await http(base, 'GET', '/api/boards/' + home.id);

  while (tree.columns.length < 5) {
    const n = tree.columns.length;
    await http(base, 'POST', '/api/boards/' + home.id + '/columns', {
      title: 'Column ' + (n + 1),
      color: ['#4c8dff', '#4d7831', '#a96800', '#6b3d7d', '#c0392b'][n % 5],
    });
    tree = await http(base, 'GET', '/api/boards/' + home.id);
  }

  let total = countCards(tree);
  for (let i = 0; total < 10; i++) {
    const col = tree.columns[i % tree.columns.length];
    await http(base, 'POST', '/api/columns/' + col.id + '/cards', {
      blocks: [{ type: 'note', content: 'Seeded card ' + (total + 1) }],
    });
    total++;
  }

  tree = await http(base, 'GET', '/api/boards/' + home.id);
  assert(tree.columns.length === 5, 'seed: expected 5 columns, got ' + tree.columns.length);
  assert(countCards(tree) === 10, 'seed: expected 10 cards, got ' + countCards(tree));
  return { boardId: home.id, tree };
}

// ---- main --------------------------------------------------------------
async function main() {
  const base = (arg('url') || process.env.LOOM_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
  const chrome = arg('chrome') || findChrome();
  if (!chrome) {
    console.log('SKIP: no chromium binary found (set LOOM_CHROME to one)');
    return 0;
  }

  const keep = !!process.env.LOOM_KEEP;
  const tmpRoot = arg('tmp') || fs.mkdtempSync(path.join(os.tmpdir(), 'loom-dom-'));
  fs.mkdirSync(tmpRoot, { recursive: true });
  const profile = path.join(tmpRoot, 'chrome-profile');
  fs.rmSync(profile, { recursive: true, force: true });

  console.log('chromium: ' + chrome);
  console.log('server:   ' + base);

  const debugPort = await freePort();
  const headlessShell = /headless[-_]shell/i.test(path.basename(chrome));
  const chromeArgs = [
    '--remote-debugging-port=' + debugPort,
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-sync',
    '--mute-audio',
    '--no-sandbox',
    '--window-size=1400,900',
  ];
  if (!headlessShell) chromeArgs.push('--headless=new');
  chromeArgs.push('about:blank');

  const stderrTail = [];
  const child = spawn(chrome, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  child.stderr.on('data', (buf) => {
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      stderrTail.push(line.trim() + '\n');
      if (stderrTail.length > 60) stderrTail.shift();
    }
  });

  let cdp = null;
  const exceptions = [];
  const consoleErrors = [];
  const netErrors = [];

  const takeScreenshot = async (name) => {
    if (!cdp) return null;
    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(tmpRoot, name + '.png');
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      return file;
    } catch {
      return null;
    }
  };

  try {
    const wsUrl = await waitForDevTools(debugPort, child, stderrTail);
    cdp = await new Cdp(wsUrl).open();

    // Attach to the page Chromium already opened (about:blank) instead of
    // creating a new target: a Target.createTarget document keeps the
    // browser-process timeOrigin, so performance.now() at first paint
    // includes browser startup (measured: seconds, not milliseconds).
    // Navigating the existing page resets timeOrigin at navigation start.
    const { targetInfos } = await cdp.send('Target.getTargets', {}, null);
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('chromium exposed no page target');
    const { sessionId } = await cdp.send(
      'Target.attachToTarget',
      { targetId: pageTarget.targetId, flatten: true },
      null,
    );
    cdp.sessionId = sessionId;

    // ---- assertion / interaction helpers (bound to the session) --------
    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error('page exception: ' + ((d.exception && d.exception.description) || d.text));
      }
      return r.result ? r.result.value : undefined;
    };

    const waitFor = async (expression, label, timeout = 8000) => {
      const deadline = Date.now() + timeout;
      let last;
      while (Date.now() < deadline) {
        try { last = await evaluate(expression); } catch (err) { last = 'eval error: ' + err.message; }
        if (last) return last;
        await sleep(50);
      }
      throw new Error('timeout after ' + timeout + 'ms waiting for ' + label + ' (last: ' + JSON.stringify(last) + ')');
    };

    const rectOf = async (selector) => {
      const r = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const b = el.getBoundingClientRect();
        if (!b.width || !b.height) return null;
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      })()`);
      if (!r) throw new Error('no clickable element for ' + selector);
      return r;
    };

    const mouse = (type, x, y, extra) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'none', buttons: 0, ...extra });

    const clickAt = async (x, y, clickCount = 1) => {
      await mouse('mouseMoved', x, y);
      await mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount });
      await mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount });
      await sleep(90);
    };

    const click = async (selector) => {
      const { x, y } = await rectOf(selector);
      await clickAt(x, y);
    };

    // Chrome's synthetic clickCount=2 does not reliably produce a
    // dblclick under CDP in this setup (verified), so click once for
    // focus and dispatch the dblclick the app's delegated handler listens
    // for. The click-away below stays a real mouse event.
    const dblclick = async (selector) => {
      const { x, y } = await rectOf(selector);
      await clickAt(x, y, 1);
      await evaluate(
        'document.querySelector(' + JSON.stringify(selector) + ')' +
        '.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))',
      );
    };

    // Real click on neutral chrome: blurs whatever inline editor is open
    // without touching a handler (used for click-away commits).
    const clickAway = async () => {
      const { x, y } = await rectOf('#topbar .brand');
      await clickAt(x, y);
    };

    const typeText = (text) => cdp.send('Input.insertText', { text });
    const pressEnter = async () => {
      const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      await sleep(90);
    };

    const screenshot = async (name) => {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const file = path.join(tmpRoot, name + '.png');
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        return file;
      } catch {
        return null;
      }
    };

    // ---- instrumentation ----------------------------------------------
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      exceptions.push(((d.exception && (d.exception.description || d.exception.value)) || d.text || 'uncaught exception') + (d.url ? ' @ ' + d.url + ':' + d.lineNumber : ''));
    });
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'assert') {
        consoleErrors.push((p.type === 'assert' ? 'console.assert: ' : 'console.error: ') + (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' '));
      }
    });
    cdp.on('Log.entryAdded', (p) => {
      const e = p.entry || {};
      if (e.level !== 'error') return;
      if (e.source === 'network') netErrors.push(e.text + (e.url ? ' ' + e.url : ''));
      else consoleErrors.push(e.source + ': ' + e.text);
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1400, height: 900, deviceScaleFactor: 1, mobile: false,
    });

    // ---- seed + load ---------------------------------------------------
    const seeded = await seed(base);
    const boardId = seeded.boardId;

    let loaded;
    const onLoad = new Promise((resolve) => { loaded = resolve; });
    cdp.on('Page.loadEventFired', () => loaded());

    console.log('\n[1] first render');
    await cdp.send('Page.navigate', { url: base + '/' });
    await Promise.race([onLoad, sleep(15000)]);
    await waitFor('typeof window.__LOOM_FIRST_PAINT_MS === "number"', '__LOOM_FIRST_PAINT_MS');

    const first = await waitFor(
      `(() => {
        const cols = document.querySelectorAll('section.column[data-col]').length;
        const cards = document.querySelectorAll('.card').length;
        return cols === 5 && cards === 10 ? { cols, cards, paint: window.__LOOM_FIRST_PAINT_MS } : null;
      })()`,
      '5 columns / 10 cards',
    );
    console.log('  ok: 5 columns / 10 cards, first paint ' + first.paint + 'ms');

    const firstCol = await evaluate("document.querySelector('section.column[data-col]').dataset.col");
    assert(firstCol, 'no first column');

    console.log('\n[1b] block drag handle geometry');
    const hg = await evaluate(`(() => {
      const card = document.querySelector('.card');
      const h = card && card.querySelector('.bhandle');
      if (!h) return null;
      const c = card.getBoundingClientRect(), b = h.getBoundingClientRect();
      const content = card.querySelector('.block-link a.link, .block-note, .todo-list');
      const f = content ? content.getBoundingClientRect() : null;
      return {
        inside: b.left >= c.left - 0.5 && b.right <= c.right + 0.5 &&
                b.top >= c.top - 0.5 && b.bottom <= c.bottom + 0.5,
        w: b.width, h: b.height, gap: f ? f.left - b.right : null,
        pe: getComputedStyle(h).pointerEvents,
      };
    })()`);
    assert(hg, 'no block drag handle rendered');
    assert(hg.inside, 'block drag handle escapes the card bounds');
    assert(hg.w >= 24 && hg.h >= 24, 'block drag handle target is smaller than 24x24');
    assert(hg.pe === 'auto', 'block drag handle is not pointer-interactive');
    if (hg.gap !== null) assert(hg.gap >= 0, 'block drag handle overlaps block content');
    console.log('  ok: handle ' + hg.w + 'x' + hg.h + ' inside the card, gap ' + hg.gap + 'px');

    console.log('\n[1c] offline shell');
    // The worker seeds a bootstrap-stripped template at install; an offline
    // navigation must render it instead of a 5xx. Regression for 2026-12-05.
    await waitFor(
      `navigator.serviceWorker.ready.then(() => caches.keys()).then(async (keys) => {
        for (const k of keys) {
          const c = await caches.open(k);
          if ((await c.keys()).some((r) => r.url.endsWith('/__loom_shell__'))) return true;
        }
        return false;
      })`,
      'offline shell cached', 15000,
    );
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await cdp.send('Page.reload');
    await sleep(1500);
    const offline = await evaluate('({ text: document.body.innerText, ready: document.readyState })');
    assert(offline.ready === 'complete', 'offline reload did not finish: ' + offline.ready);
    assert(!/Service Unavailable|\b503\b/.test(offline.text), 'offline reload showed an outage page: ' + offline.text.slice(0, 120));
    assert(/Welcome to Loom|Login required|create your first board/i.test(offline.text), 'offline reload did not render the app shell: ' + offline.text.slice(0, 120));
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await cdp.send('Page.reload');
    await waitFor('document.querySelectorAll(".card").length === 10', 'cards after offline round-trip', 15000);
    console.log('  ok: offline reload renders the cached shell, online reload restores cards');

    console.log('\n[2] add card');
    await click('.cards[data-cards="' + firstCol + '"] [data-add="' + firstCol + '"]');
    await waitFor(
      `document.querySelectorAll('.cards[data-cards=${JSON.stringify(firstCol)}] .card').length === 4`,
      'new card in first column',
    );
    // The new note is focused for typing; click away so the next step
    // starts from a committed, non-editing card.
    await clickAway();
    await sleep(200);
    assert(
      await evaluate("document.querySelectorAll('.card').length === 11"),
      'expected 11 cards after add-card',
    );
    const cardId = await evaluate(
      `[...document.querySelectorAll('.cards[data-cards=${JSON.stringify(firstCol)}] .card')].at(-1).dataset.card`,
    );
    assert(cardId, 'new card has no data-card id');
    console.log('  ok: 11 cards, new card ' + cardId);

    console.log('\n[3] todo: add, type, Enter chain, checkbox');
    await click('[data-card="' + cardId + '"] [data-act="addtodo"]');
    await waitFor(
      "document.activeElement && document.activeElement.classList.contains('todo-text')",
      'todo text editor focused',
    );
    await typeText('Milk');
    await waitFor(
      "document.activeElement && document.activeElement.textContent === 'Milk'",
      'Milk landed in the focused todo row',
    );
    await pressEnter();
    await waitFor(
      `document.querySelectorAll('[data-card=${JSON.stringify(cardId)}] li.todo').length === 2`,
      'second todo row after Enter',
    );
    assert(
      await evaluate("document.activeElement && document.activeElement.classList.contains('todo-text')"),
      'Enter did not move focus to the next todo row',
    );
    await typeText('Bread');
    await waitFor(
      "document.activeElement && document.activeElement.textContent === 'Bread'",
      'Bread landed in the focused todo row',
    );
    await pressEnter();
    await typeText('Eggs');
    await waitFor(
      "document.activeElement && document.activeElement.textContent === 'Eggs'",
      'Eggs landed in the focused todo row',
    );
    await pressEnter();
    // Enter on the empty draft row ends editing and drops the draft.
    await pressEnter();
    await waitFor(
      `document.querySelectorAll('[data-card=${JSON.stringify(cardId)}] li.todo').length === 3`,
      'three committed todo rows',
    );
    const todoTexts = await evaluate(
      `[...document.querySelectorAll('[data-card=${JSON.stringify(cardId)}] li.todo .todo-text')].map((e) => e.textContent)`,
    );
    assert(
      JSON.stringify(todoTexts) === JSON.stringify(['Milk', 'Bread', 'Eggs']),
      'todo texts after Enter chain: ' + JSON.stringify(todoTexts),
    );

    await click('[data-card="' + cardId + '"] li.todo input[data-todotoggle]');
    await waitFor(
      "document.querySelector('[data-card=" + JSON.stringify(cardId) + "] li.todo.done') !== null",
      'first todo rendered done',
    );
    const checkedCount = await evaluate(
      `document.querySelectorAll('[data-card=${JSON.stringify(cardId)}] li.todo.done').length`,
    );
    assert(checkedCount === 1, 'expected exactly 1 checked todo, got ' + checkedCount);
    console.log('  ok: Milk / Bread / Eggs, first row checked');

    console.log('\n[4] board rename via real click-away');
    const tabSelector = '#boards [data-board="' + boardId + '"]';
    await evaluate(`(() => {
      window.__ev = [];
      const rec = (n) => (e) => window.__ev.push(n + ':' + (e.target.closest && e.target.closest('[data-board]') ? 'tab' : (e.target.id || e.target.tagName)));
      document.addEventListener('click', rec('click'), true);
      document.addEventListener('dblclick', rec('dbl'), true);
    })()`);
    await dblclick(tabSelector);
    try {
      await waitFor(
        "document.activeElement && document.activeElement.isContentEditable && document.activeElement.dataset.boardrename",
        'board tab inline editor',
      );
    } catch (err) {
      const diag = await evaluate(`(() => {
        const t = document.querySelector(${JSON.stringify(tabSelector)});
        return {
          ev: window.__ev,
          active: { tag: document.activeElement.tagName, cls: String(document.activeElement.className), editable: document.activeElement.isContentEditable },
          editors: document.querySelectorAll('[contenteditable="true"]').length,
          tab: t ? { tag: t.tagName, editable: t.isContentEditable, rename: t.dataset.boardrename || null } : null,
        };
      })()`);
      throw new Error(err.message + '\n  diag: ' + JSON.stringify(diag));
    }
    await typeText('Renamed Board');
    assert(
      (await evaluate("document.activeElement.innerText")).trim() === 'Renamed Board',
      'typed rename did not replace the selected tab text',
    );
    await clickAway(); // real mouse event, not element.blur()
    await waitFor(
      `document.querySelector(${JSON.stringify(tabSelector)}) && document.querySelector(${JSON.stringify(tabSelector)}).textContent.trim() === 'Renamed Board'`,
      'renamed tab rendered',
    );
    assert(
      (await evaluate('document.activeElement.isContentEditable')) === false,
      'click-away left an inline editor focused',
    );
    await waitFor(
      `(async () => {
        const r = await fetch('/api/boards/' + ${JSON.stringify(boardId)}, { cache: 'no-store' });
        if (!r.ok) return false;
        const t = await r.json();
        return t.board.title === 'Renamed Board';
      })()`,
      'rename persisted to the server',
    );
    console.log('  ok: tab renamed by click-away, server has the new title');

    console.log('\n[5] board background swatch');
    await click('#usermenu-btn');
    await waitFor("document.querySelector('.usermenu-pop .swatches [data-bg]') !== null", 'board theme swatches');
    await click('.usermenu-pop .swatches [data-bg="sage"]');
    await waitFor("document.body.dataset.bg === 'sage'", 'sage background applied');
    await waitFor(
      `(async () => {
        const r = await fetch('/api/boards/' + ${JSON.stringify(boardId)}, { cache: 'no-store' });
        if (!r.ok) return false;
        const t = await r.json();
        return t.board.background === 'sage';
      })()`,
      'background persisted to the server',
    );
    console.log('  ok: body[data-bg=sage], server has background sage');

    console.log('\n[6] Settings dialog');
    if (!(await evaluate("document.querySelector('#usermenu-pop').hasAttribute('hidden') === false"))) {
      await click('#usermenu-btn');
    }
    await waitFor("document.querySelector('.usermenu-pop [data-um-settings]') !== null", 'Settings menu item');
    await click('.usermenu-pop [data-um-settings]');
    await waitFor("document.querySelector('.dlg-ov .dlg.settings-wide') !== null", 'Settings dialog');
    const settingsBoardName = await evaluate(
      "document.querySelector('.dlg-ov [data-board-name]') && document.querySelector('.dlg-ov [data-board-name]').value",
    );
    assert(settingsBoardName === 'Renamed Board', 'Settings board name = ' + JSON.stringify(settingsBoardName));
    const sections = await evaluate("document.querySelectorAll('.dlg-ov [data-sec]').length");
    assert(sections === 4, 'expected 4 Settings sections, got ' + sections);
    await click('.dlg-ov [data-dlg-close]');
    await waitFor("document.querySelector('.dlg-ov') === null", 'Settings dialog closed');
    console.log('  ok: Settings opened with 4 sections and the renamed board');

    console.log('\n[7] console exceptions');
    const visibleNet = netErrors.length;
    if (visibleNet) {
      // Favicon fetches for seeded links legitimately 404; the app swaps in
      // a letter tile. Network noise is reported, not failed on.
      console.log('  note: ' + visibleNet + ' network error log entr' + (visibleNet === 1 ? 'y' : 'ies') + ' (ignored)');
    }
    if (exceptions.length || consoleErrors.length) {
      throw new Error(
        'console exceptions: ' + exceptions.length + ', console errors: ' + consoleErrors.length +
        '\n  ' + exceptions.concat(consoleErrors).join('\n  '),
      );
    }
    console.log('  ok: zero uncaught exceptions and zero console errors');

    console.log('\nPASS: all DOM checks passed');
    return 0;
  } catch (err) {
    console.log('\nFAIL: ' + err.message);
    if (exceptions.length) console.log('uncaught exceptions:\n  ' + exceptions.join('\n  '));
    if (consoleErrors.length) console.log('console errors:\n  ' + consoleErrors.join('\n  '));
    if (cdp) {
      const shot = await takeScreenshot('failure');
      if (shot) console.log('screenshot: ' + shot);
    }
    if (stderrTail.length) console.log('chromium stderr (tail):\n  ' + stderrTail.slice(-8).join('  '));
    return 1;
  } finally {
    if (cdp) cdp.close();
    await killTree(child);
    if (!keep) fs.rmSync(profile, { recursive: true, force: true });
  }
}

const code = await main();
process.exitCode = code;
