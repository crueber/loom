#!/usr/bin/env node
// Renders scripts/social-card/og-card.html to a 1200x630 PNG via Obscura CDP
// and writes docs/social-preview.png (the GitHub repo social preview).
//
//   node scripts/social-card/render.mjs [out.png]
//
// Same pipeline as the Passage/Weave/Fathom cards: no npm dependencies, the
// source HTML is the design, and the image is reproducible from the tree.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const HTML_PATH = path.join(__dirname, 'og-card.html');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'docs', 'social-preview.png'));

fs.mkdirSync(path.dirname(OUT), { recursive: true });

function resolveObscura() {
  if (process.env.OBSCURA_BIN) return process.env.OBSCURA_BIN;
  for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const p = path.join(d, 'obscura');
    if (fs.existsSync(p)) return p;
  }
  const fallback = path.join(os.homedir(), '.local', 'bin', 'obscura');
  return fs.existsSync(fallback) ? fallback : 'obscura';
}

function findFreePort() {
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

async function waitHTTP(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for ' + url);
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message + ' (' + msg.error.code + ')'));
        else resolve(msg.result);
      } else if (msg.method) {
        this.waiters = this.waiters.filter((w) => !w(msg));
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
  waitEvent(method, sessionId, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((f) => f !== handler);
        reject(new Error('Timeout waiting for ' + method));
      }, timeoutMs);
      const handler = (msg) => {
        if (msg.method === method && (!sessionId || msg.sessionId === sessionId)) {
          clearTimeout(timer);
          resolve(msg.params);
          return true;
        }
        return false;
      };
      this.waiters.push(handler);
    });
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function capture(cdp, sessionId, url) {
  const loaded = cdp.waitEvent('Page.loadEventFired', sessionId, 15000);
  const nav = await cdp.send('Page.navigate', { url }, sessionId);
  if (nav.errorText) throw new Error('Navigation error for ' + url + ': ' + nav.errorText);
  await loaded;
  await cdp.send('Runtime.evaluate', {
    expression: 'document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))',
    awaitPromise: true,
  }, sessionId);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  return Buffer.from(data, 'base64');
}

const cdpPort = await findFreePort();
const obscura = spawn(resolveObscura(), ['--allow-private-network', 'serve', '-p', String(cdpPort), '--quiet'], {
  stdio: ['ignore', 'ignore', 'inherit'],
});

let cdp;
let httpSrv;
let exitCode = 0;

try {
  const ver = await waitHTTP('http://127.0.0.1:' + cdpPort + '/json/version');
  cdp = new CDPClient(ver.webSocketDebuggerUrl);
  await cdp.connect();

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1200, height: 630, deviceScaleFactor: 1, mobile: false,
  }, sessionId);

  let png;
  try {
    png = await capture(cdp, sessionId, pathToFileURL(HTML_PATH).href);
  } catch (fileErr) {
    // Some builds restrict file://; serve this directory over loopback so the
    // bundled fonts resolve as they do from disk.
    const types = { '.html': 'text/html; charset=utf-8', '.woff2': 'font/woff2' };
    httpSrv = http.createServer((req, res) => {
      const rel = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'og-card.html';
      const file = path.resolve(__dirname, rel);
      if (!file.startsWith(__dirname + path.sep)) { res.writeHead(404); res.end(); return; }
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
      });
    });
    await new Promise((resolve) => httpSrv.listen(0, '127.0.0.1', resolve));
    png = await capture(cdp, sessionId, 'http://127.0.0.1:' + httpSrv.address().port + '/og-card.html');
  }

  fs.writeFileSync(OUT, png);
  console.log('rendered:', path.relative(ROOT, OUT), '(' + png.length + ' bytes)');
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  cdp?.close();
  httpSrv?.close();
  obscura.kill('SIGTERM');
  process.exit(exitCode);
}
