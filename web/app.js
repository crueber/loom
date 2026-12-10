'use strict';

import { loadCache, normalizeTree } from 'loom/data';
import { boardFromURL, fitBoardTabs, revalidate } from 'loom/nav';
import { authHint, paintUserMenu, refreshAuth } from 'loom/account';
import { render, setPaintHooks } from 'loom/render';
import { applyPrefsAnimations } from 'loom/settings';
import { state } from 'loom/state';

import 'loom/account';
import 'loom/dialogs';
import 'loom/dnd';
import 'loom/editing';
import 'loom/interactions';
import 'loom/layout';
import 'loom/nav';
import 'loom/render';
import 'loom/settings';

setPaintHooks({ paintUserMenu: paintUserMenu, fitBoardTabs: fitBoardTabs });

var boot = window.__BOOTSTRAP_DATA__;
var cached = loadCache();
var hint = authHint();
var painted = false;

function hasBoards(c) {
  return !!(c && (c.boardId || Object.keys(c.trees || {}).length || (c.boards || []).length));
}
// Signed-in hint or withheld bootstrap: prove the session before painting.
var unproven = !!(cached && hasBoards(cached) &&
  (hint ? (hint.enabled && hint.uid) : !(boot && boot.board)));

function hydrate(c) {
  if (c && (c.boardId || Object.keys(c.trees || {}).length)) {
    state.boards = c.boards || [];
    state.trees = c.trees || {};
    state.boardId = c.boardId || Object.keys(state.trees)[0] || null;
  } else if (boot && boot.board) {
    var seed = normalizeTree(boot);
    state.boards = [{ id: seed.board.id, title: seed.board.title }];
    state.trees = {};
    state.trees[seed.board.id] = seed;
    state.boardId = seed.board.id;
  }
}

function paintBoard() {
  var deep0 = boardFromURL();
  if (deep0) state.boardId = deep0;
  applyPrefsAnimations();
  render();
  markPaint();
}

function markPaint() {
  if (painted) return;
  painted = true;
  if (window.performance && performance.now) {
    window.__LOOM_FIRST_PAINT_MS = Math.round(performance.now() * 10) / 10;
  }
}

function scheduleRevalidate() {
  if (window.requestIdleCallback) requestIdleCallback(revalidate);
  else setTimeout(revalidate, 0);
}

function paintGate(mode) {
  var board = document.getElementById('board');
  var boards = document.getElementById('boards');
  var ctl = document.getElementById('boardctl');
  if (boards) boards.innerHTML = '';
  if (ctl) ctl.innerHTML = '';
  if (!board) return;
  if (mode === 'failed') {
    board.innerHTML = '<div class="emptyboard auth-gate"><h2>Can’t verify your session</h2>' +
      '<p>Loom could not confirm who is signed in, so cached boards stay hidden.</p>' +
      '<button class="primary" data-auth-retry>Retry</button></div>';
    var retry = board.querySelector('[data-auth-retry]');
    if (retry) retry.addEventListener('click', function () { paintGate('checking'); verifySession(); });
  } else {
    board.innerHTML = '<div class="emptyboard auth-gate" aria-live="polite"><h2>Verifying your session…</h2>' +
      '<p>Checking sign-in before showing any cached boards.</p></div>';
  }
  paintUserMenu();
  markPaint();
}

function verifySession() {
  refreshAuth({ deferRender: true }).then(function (s) {
    if (!s) { paintGate('failed'); return; }
    hydrate(loadCache());
    paintBoard();
    scheduleRevalidate();
  });
}

if (unproven) {
  state.boards = [];
  state.trees = {};
  state.boardId = null;
  paintGate('checking');
  verifySession();
} else {
  hydrate(cached);
  paintBoard();
  refreshAuth();
  scheduleRevalidate();
}
