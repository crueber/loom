/* Board tabs, navigation, board/column lifecycle, creation forms, and revalidation. */
import { api, applyBoard, boardById, curTree, esc, getBoardOrder, getPrefs, loadCache, normalizeTree, orderedBoards, removeTree, saveCache, setBoardOrder, setTree, treeOf } from 'loom/data';
import { confirmDialog, showError } from 'loom/dialogs';
import { boardEl, boardsEl, creatorEl, navLeft, navRight, topbarCtl } from 'loom/dom';
import { startEdit } from 'loom/editing';
import { animationsOn } from 'loom/layout';
import { isLoginRequired, removeColumnDOM, render } from 'loom/render';
import { openShare } from 'loom/settings';
import { state, ui } from 'loom/state';

// data.js emits 'loom:unauthorized' on 401/403: stop writes until a request succeeds.
var unauthorized = false;
var unauthorizedMsgShown = false;

window.addEventListener('loom:unauthorized', function () { unauthorized = true; });

export function isUnauthorized() { return unauthorized; }

function authRecovered() { unauthorized = false; unauthorizedMsgShown = false; }

function blockIfUnauthorized() {
  if (!unauthorized) return false;
  if (!unauthorizedMsgShown) {
    unauthorizedMsgShown = true;
    showError('Signed out', 'Your session ended — sign in again and retry.');
  }
  return true;
}

// Dynamic tabs: fit as many as the navbar holds; the rest collapse into ▾.
export const TAB_RIGHT_GAP = 24;

export function rightZoneLeft() {
  var right = document.getElementById('rightzone');
  if (!right) return null;
  var left = Infinity;
  Array.prototype.forEach.call(right.querySelectorAll('*'), function (el) {
    if (!el.offsetWidth || !el.offsetHeight) return;
    var x = el.getBoundingClientRect().left;
    if (x < left) left = x;
  });
  return left === Infinity ? null : left;
}

export function fitBoardTabs() {
  if (!boardsEl) return;
  var tabsEl = boardsEl.querySelector('.boardtabs');
  var wrap = boardsEl.querySelector('.boardmenu-wrap');
  var btns = tabsEl ? Array.prototype.slice.call(tabsEl.querySelectorAll('[data-board]')) : [];
  btns.forEach(function (b) { b.style.display = ''; });
  if (wrap) wrap.style.display = '';
  if (!btns.length) { if (wrap) wrap.style.display = 'none'; return; }
  // Hidden navbar (mobile panels) has no width to fit against.
  if (!boardsEl.offsetWidth) return;
  var zoneLeft = rightZoneLeft();
  if (zoneLeft === null) return;
  var limit = zoneLeft - TAB_RIGHT_GAP;
  var start = tabsEl.getBoundingClientRect().left;
  var addBtn = boardsEl.querySelector('.add-inline');
  var reserve = (wrap ? wrap.offsetWidth : 0) + (addBtn ? addBtn.offsetWidth : 0) + 12;
  var budget = limit - start - reserve;
  function tabW(b) { return b.offsetWidth + 6; }
  var shown = [], used = 0;
  btns.forEach(function (b) {
    var w = tabW(b);
    if (used + w <= budget) { used += w; shown.push(b); }
  });
  var active = null;
  btns.forEach(function (b) { if (b.classList.contains('active')) active = b; });
  if (active && shown.indexOf(active) < 0) {
    shown.push(active);
    for (var i = shown.length - 2; i >= 0; i--) {
      var total = 0;
      shown.forEach(function (b) { total += tabW(b); });
      if (total <= budget || shown.length <= 1) break;
      if (shown[i] !== active) shown.splice(i, 1);
    }
  }
  var shownIds = {};
  shown.forEach(function (b) { shownIds[b.dataset.board] = true; });
  btns.forEach(function (b) { if (!shownIds[b.dataset.board]) b.style.display = 'none'; });
  if (!wrap) return;
  if (shown.length >= btns.length) {
    if (ui.boardMenuOpen) ui.boardMenuOpen = false;
    wrap.style.display = 'none';
    return;
  }
  if (ui.boardMenuOpen) {
    // Menu lists the hidden boards only.
    Array.prototype.forEach.call(wrap.querySelectorAll('.boardmenu-row'), function (r) {
      var go = r.querySelector('[data-board]');
      if (go && shownIds[go.dataset.board]) r.remove();
    });
  }
}

export let fitT = null;

window.addEventListener('resize', function () {
  if (fitT) clearTimeout(fitT);
  fitT = setTimeout(function () { fitT = null; fitBoardTabs(); }, 150);
});

export function moveBoard(id, dir) {
  var ids = orderedBoards().map(function (b) { return b.id; });
  var i = ids.indexOf(id);
  var j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  ids.splice(i, 1);
  ids.splice(j, 0, id);
  setBoardOrder(ids);
  saveCache(); render();
}

// Delete board behind an explicit confirm; cancel is a no-op.
export function deleteBoard(id) {
  if (!id) return;
  var target = boardById(id);
  var title = target ? target.title : id;
  confirmDialog({ title: 'Delete board?', body: '<p>Delete board "' + esc(title) + '"? Its columns and cards go too. This cannot be undone.</p>', confirmLabel: 'Delete board', danger: true }).then(function (ok) {
    if (!ok) return;
    if (blockIfUnauthorized()) return;
    api('DELETE', '/api/boards/' + id).then(function () {
      authRecovered();
      state.boards = state.boards.filter(function (b) { return b.id !== id; });
      removeTree(id);
      try { setBoardOrder(getBoardOrder().filter(function (x) { return x !== id; })); } catch (e) {}
      if (state.boardId !== id) { saveCache(); render(); return; }
      var rest = orderedBoards();
      if (!rest.length) {
        state.boardId = null;
        try { history.pushState(null, '', location.pathname); } catch (e) {}
        saveCache(); render();
        return;
      }
      selectBoard(rest[0].id);
    }).catch(function () { showError('Delete failed', 'Nothing was removed.'); });
  });
}

// Delete column behind an explicit confirm; failure revalidates the view.
export function deleteColumn(id) {
  if (!id) return;
  var tree = curTree();
  var target = null;
  (tree && tree.columns || []).forEach(function (c) { if (c.id === id) target = c; });
  var title = target ? target.title : id;
  var n = (tree && tree.cards && tree.cards[id] || []).length;
  confirmDialog({ title: 'Delete column?', body: '<p>Delete column "' + esc(title) + '"? Its ' + n + (n === 1 ? ' card goes' : ' cards go') + ' too. This cannot be undone.</p>', confirmLabel: 'Delete column', danger: true }).then(function (ok) {
    if (!ok) return;
    if (blockIfUnauthorized()) return;
    var tree2 = curTree();
    var cols2 = (tree2 && tree2.columns) || [];
    var at = -1;
    cols2.forEach(function (c, i) { if (c.id === id) at = i; });
    var nb = at >= 0 ? (cols2[at + 1] || cols2[at - 1]) : null;
    if (tree2) {
      tree2.columns = (tree2.columns || []).filter(function (c) { return c.id !== id; });
      if (tree2.cards) delete tree2.cards[id];
    }
    saveCache();
    if (!removeColumnDOM(id)) render();
    // Keyboard focus follows the deletion to a neighbouring column title.
    var nt = nb && boardEl.querySelector('[data-coltitle="' + nb.id + '"]');
    if (nt) { nt.setAttribute('tabindex', '-1'); nt.focus(); }
    api('DELETE', '/api/columns/' + id).catch(function () { showError('Delete failed', 'Nothing was removed.'); revalidate(); });
  });
}

export function navOpen() { return document.body.dataset.leftopen === '1' || document.body.dataset.rightopen === '1'; }

export function setNav(which, open) {
  if (which === 'left') {
    if (open) delete document.body.dataset.rightopen;
    if (open) document.body.dataset.leftopen = '1'; else delete document.body.dataset.leftopen;
  } else {
    if (open) delete document.body.dataset.leftopen;
    if (open) document.body.dataset.rightopen = '1'; else delete document.body.dataset.rightopen;
  }
  if (navLeft) navLeft.setAttribute('aria-expanded', document.body.dataset.leftopen === '1' ? 'true' : 'false');
  if (navRight) navRight.setAttribute('aria-expanded', document.body.dataset.rightopen === '1' ? 'true' : 'false');
}

export function closeNav() { setNav('left', false); setNav('right', false); }

if (navLeft) navLeft.addEventListener('click', function () {
  setNav('left', document.body.dataset.leftopen !== '1');
});

if (navRight) navRight.addEventListener('click', function () {
  setNav('right', document.body.dataset.rightopen !== '1');
});


// Header inline creator (replaces prompt()); new columns auto-focus.
export function openCreator(kind) {
  closeCreator();
  var box = document.createElement('div');
  box.className = 'creatorform';
  box.innerHTML = '<input type="text" placeholder="' + (kind === 'board' ? 'Board name…' : 'Column name…') + '" aria-label="' +
    (kind === 'board' ? 'New board name' : 'New column name') + '">' +
    '<button data-ok>Create</button><button data-cancel aria-label="Cancel">✕</button>';
  creatorEl.appendChild(box);
  var input = box.querySelector('input');
  input.focus();
  function done(commit) {
    var val = input.value.trim();
    box.remove();
    if (!commit || !val) return;
    if (kind === 'board') {
      var tree0 = curTree();
      var bg0 = (tree0 && tree0.board && tree0.board.background) || getPrefs().theme || undefined;
      api('POST', '/api/boards', bg0 ? { title: val, background: bg0 } : { title: val }).then(function (nb) {
        authRecovered();
        state.boards.push(nb);
        setTree(nb.id, normalizeTree({ board: nb, columns: [], cards: {} }));
        selectBoard(nb.id);
      }).catch(function () {
        showError('Create failed', 'The board was not created. Check the connection and try again.');
      });
    } else if (state.boardId) {
      api('POST', '/api/boards/' + state.boardId + '/columns', { title: val, color: '#4c8dff' }).then(function (col) {
        authRecovered();
        var tree = curTree();
        if (tree) {
          tree.columns = (tree.columns || []).concat([col]);
          tree.cards[col.id] = [];
          saveCache(); render();
          // Auto-focus the new column title for immediate rename.
          setTimeout(function () {
            var el = boardEl.querySelector('[data-coltitle="' + col.id + '"]');
            if (el) startEdit(el, true);
          }, 0);
        }
        revalidate();
      }).catch(function () {
        showError('Create failed', 'The column was not created. Check the connection and try again.');
      });
    }
  }
  box.querySelector('[data-ok]').addEventListener('click', function () { done(true); });
  box.querySelector('[data-cancel]').addEventListener('click', function () { done(false); });
  input.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') done(true);
    else if (e.key === 'Escape') done(false);
  });
}

export function openInlineColForm() {
  closeCreator();
  closeInlineColForm();
  var strip = boardEl.querySelector('.cols');
  var rail = boardEl.querySelector('.add-col-rail');
  var form = document.createElement('div');
  form.className = 'inline-col-form';
  form.innerHTML = '<input type="text" placeholder="Column name…" aria-label="New column name">' +
    '<button data-ok>Create</button><button data-cancel aria-label="Cancel">✕</button>';
  if (strip) strip.insertBefore(form, rail || null);
  else { creatorEl.appendChild(form); }
  var input = form.querySelector('input');
  input.focus();
  var cancelled = false;
  function done(commit) {
    var val = input.value.trim();
    var go = commit && val && state.boardId;
    form.remove();
    if (!go) return;
    api('POST', '/api/boards/' + state.boardId + '/columns', { title: val, color: '#4c8dff' }).then(function (col) {
      authRecovered();
      var tree = curTree();
      if (tree) {
        tree.columns = (tree.columns || []).concat([col]);
        tree.cards[col.id] = [];
        saveCache(); render();
        // Auto-focus the new column title for immediate rename.
        setTimeout(function () {
          var el = boardEl.querySelector('[data-coltitle="' + col.id + '"]');
          if (el) startEdit(el, true);
        }, 0);
      }
      revalidate();
    }).catch(function () {
      showError('Create failed', 'The column was not created. Check the connection and try again.');
    });
  }
  form.querySelector('[data-ok]').addEventListener('click', function () { done(true); });
  form.querySelector('[data-cancel]').addEventListener('click', function () { done(false); });
  input.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') done(true);
    else if (e.key === 'Escape') { cancelled = true; done(false); }
  });
  input.addEventListener('blur', function () {
    // Commit on blur only if a name was typed; Escape cancels outright.
    setTimeout(function () { if (!cancelled && form.isConnected) done(!!input.value.trim()); }, 0);
  });
}

export function closeInlineColForm() {
  var f = boardEl.querySelector && boardEl.querySelector('.inline-col-form');
  if (f) f.remove();
}

export function closeCreator() { creatorEl.innerHTML = ''; }


// ---- Deep-linkable boards: #/b/<id> (back/forward via hashchange) ----
export function boardFromURL() {
  var m = (location.hash || '').match(/^#\/b\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  try {
    var q = new URLSearchParams(location.search).get('board');
    if (q) return q;
  } catch (e) {}
  return null;
}

export function pushBoardURL(id) {
  var want = '#/b/' + id;
  if (location.hash !== want) {
    try { history.pushState(null, '', want); }
    catch (e) { location.hash = want; }
  }
}

window.addEventListener('hashchange', function () {
  var id = boardFromURL();
  if (id && id !== state.boardId && state.boards.some(function (b) { return b.id === id; })) selectBoard(id, true);
});

window.addEventListener('popstate', function () {
  var id = boardFromURL();
  if (id && id !== state.boardId && state.boards.some(function (b) { return b.id === id; })) selectBoard(id, true);
});


boardsEl.addEventListener('click', function (e) {
  var nb = e.target.closest && e.target.closest('[data-newboard]');
  if (nb) { openCreator('board'); return; }
  // Round 4 item 6: overflow menu toggle + reorder controls.
  var menu = e.target.closest && e.target.closest('[data-boardmenu]');
  if (menu) { ui.boardMenuOpen = !ui.boardMenuOpen; render(); return; }
  var up = e.target.closest && e.target.closest('[data-boardup]');
  if (up) { e.stopPropagation(); moveBoard(up.dataset.boardup, -1); return; }
  var down = e.target.closest && e.target.closest('[data-boarddown]');
  if (down) { e.stopPropagation(); moveBoard(down.dataset.boarddown, 1); return; }
  var b = e.target.closest && e.target.closest('[data-board]');
  if (b) {
    if (ui.boardMenuOpen) ui.boardMenuOpen = false;
    closeNav(); // OSS-85: collapse the mobile board panel on select.
    selectBoard(b.dataset.board);
  }
});

boardsEl.addEventListener('dblclick', function (e) {
  var b = e.target.closest && e.target.closest('[data-board]');
  if (!b) return;
  b.dataset.boardrename = b.dataset.board;
  startEdit(b, true);
});


topbarCtl.addEventListener('click', function (e) {
  var t = e.target;
  // OSS-50: board share dialog (visibility + members, owner-managed).
  if (t.closest && t.closest('[data-share]')) { openShare(); return; }
  // Board background swatches (scoped: body also carries data-bg).
  var sw = t.closest && t.closest('.swatches [data-bg]');
  if (sw) { setBoardBackground(sw.dataset.bg); return; }
  if (t.closest && t.closest('[data-foldall]')) {
    var tr = curTree();
    if (!tr) return;
    if (blockIfUnauthorized()) return;
    var anyOpen = (tr.columns || []).some(function (c) { return !c.collapsed; });
    var patches = (tr.columns || []).map(function (c) {
      c.collapsed = anyOpen;
      return api('PATCH', '/api/columns/' + c.id, c);
    });
    // Any rejected fold restores the saved layout instead of lying.
    Promise.all(patches).then(authRecovered).catch(function () {
      showError('Fold not saved', 'The collapse state did not reach the server; restoring the saved layout.');
      revalidate();
    });
    saveCache();
    if (animationsOn()) {
      (tr.columns || []).forEach(function (c) {
        var s = boardEl.querySelector('section.column[data-col="' + c.id + '"]');
        if (s) s.classList.toggle('collapsed', c.collapsed);
      });
      if (ui.foldTimer) { try { clearTimeout(ui.foldTimer); } catch (e) {} }
      ui.foldTimer = setTimeout(function () { ui.foldTimer = null; render(); }, 200);
    } else {
      render();
    }
    return;
  }
});


export function doImportV1() {
  var input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = function () {
    if (!input.files.length) return;
    var rd = new FileReader();
    rd.onload = function () {
      var raw = rd.result;
      try {
        var probe = JSON.parse(raw);
        if (!probe || !Array.isArray(probe.lists)) throw new Error('bad shape');
      } catch (err) {
        showError('Import failed', 'That file is not a Loom v1 export (missing "lists").');
        return;
      }
      fetch('/api/import/v1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (tree) {
          revalidate().then(function () {
            if (tree && tree.board) selectBoard(tree.board.id);
          });
        })
        .catch(function () { showError('Import failed', 'The server rejected the import. Nothing was changed.'); });
    };
    rd.readAsText(input.files[0]);
  };
  input.click();
}


export function selectBoard(id, fromNav) {
  if (!id) return;
  state.boardId = id;
  saveCache();
  if (!fromNav) pushBoardURL(id);
  var cached = treeOf(id);
  if (cached) render(); // instant paint from per-board cache
  api('GET', '/api/boards/' + id).then(function (tree) {
    authRecovered();
    setTree(id, normalizeTree(tree));
    if (state.boardId === id) { saveCache(); render(); }
  }).catch(function () {
    if (!treeOf(id)) {
      var legacy = loadCache();
      if (legacy && legacy.trees && legacy.trees[id]) { setTree(id, legacy.trees[id]); render(); }
    }
  });
}


export function revalidate() {
  if (isLoginRequired()) return Promise.resolve();
  return api('GET', '/api/boards').then(function (boards) {
    authRecovered();
    state.boards = boards || [];
    var known = {};
    state.boards.forEach(function (b) { known[b.id] = true; });
    var deep = boardFromURL();
    if (deep && known[deep]) {
      state.boardId = deep;
    } else if (!state.boardId || !known[state.boardId]) {
      state.boardId = state.boards.length ? state.boards[0].id : null;
    }
    if (!state.boardId) { saveCache(); render(); return; }
    return api('GET', '/api/boards/' + state.boardId).then(function (tree) {
      setTree(state.boardId, normalizeTree(tree));
      saveCache(); render();
    });
  }).catch(function () {});
}

// Background PATCH (optimistic; a rejected PATCH rolls the swatch back).
export function setBoardBackground(bgId) {
  var tree = curTree();
  if (!tree) return;
  if (blockIfUnauthorized()) return;
  var bid = tree.board.id;
  var prev = tree.board.background;
  tree.board.background = bgId;
  saveCache(); render();
  api('PATCH', '/api/boards/' + bid, { background: bgId }).then(function (b) {
    authRecovered();
    applyBoard(b); render();
  }).catch(function () {
    var t = treeOf(bid);
    if (t && t.board) t.board.background = prev;
    saveCache(); render();
    showError('Background not saved', 'The board kept its previous background. Check the connection and try again.');
  });
}

// Optimistic rename: resolves true when saved, false after rolling back.
var NOT_RENAMED = Promise.resolve(false);
export function renameBoard(bid, title, onError) {
  if (!bid) return NOT_RENAMED;
  if (!title) { render(); return NOT_RENAMED; }
  var known = boardById(bid);
  if (!known || title === known.title) { render(); return NOT_RENAMED; }
  if (blockIfUnauthorized()) return NOT_RENAMED;
  var prev = known.title;
  known.title = title;
  var tree = treeOf(bid);
  if (tree && tree.board) tree.board.title = title;
  saveCache(); render();
  return api('PATCH', '/api/boards/' + bid, { title: title }).then(function (b) {
    authRecovered();
    applyBoard(b); render();
    return true;
  }).catch(function (err) {
    known.title = prev;
    var t = treeOf(bid);
    if (t && t.board) t.board.title = prev;
    saveCache(); render();
    if (onError) onError(err);
    else showError('Rename failed', 'The board is still "' + prev + '". Check the connection and try again.');
    return false;
  });
}

// Leaving mobile width never strands an open panel.
if (window.matchMedia) {
  try {
    window.matchMedia('(min-width: 701px)').addEventListener('change', function (e) { if (e.matches) closeNav(); });
  } catch (err) {}
}
