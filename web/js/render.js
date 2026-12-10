/* Board rendering and card-scoped DOM refresh. */
import { api, curTree, esc, findCard, getPrefs, getWidths, normBg, orderedBoards, saveCache, todoLoc } from 'loom/data';
import { showError } from 'loom/dialogs';
import { boardEl, boardsEl, creatorEl, topbarCtl, topbarEl } from 'loom/dom';
import { editTodoRaw } from 'loom/editing';
import { cardHTML } from 'loom/html';
import { BG_DEFAULT, state, ui } from 'loom/state';

export const hooks = { paintUserMenu: null, fitBoardTabs: null };
export function setPaintHooks(h) { hooks.paintUserMenu = h.paintUserMenu || null; hooks.fitBoardTabs = h.fitBoardTabs || null; }

// OSS-111: skip focusout commits fired by render()'s own innerHTML swap.
export let rendering = false;

export function render() {
  if (rendering) return;
  rendering = true;
  try {
    var ae = document.activeElement;
    if (ae && ae.isContentEditable && ae.blur) {
      try { ae.blur(); } catch (blurErr) {}
    }
    renderInner();
    if (hooks.paintUserMenu) hooks.paintUserMenu();
    // Dynamic tabs fit the navbar width (DOM-only measurement pass).
    if (hooks.fitBoardTabs) hooks.fitBoardTabs();
  } finally {
    rendering = false;
  }
}


export function isLoginRequired() {
  var a = state.auth || {};
  return !!(a.enabled && a.requireAuth && !a.authenticated);
}


// Column color is untrusted: hex only, applied through the CSSOM.
export const COL_FALLBACK = '#c9c4b6';
export function safeColor(c) {
  return typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : COL_FALLBACK;
}


export function renderInner() {
  if (isLoginRequired()) {
    if (topbarEl) topbarEl.style.display = 'none';
    if (creatorEl) creatorEl.innerHTML = '';
    if (topbarCtl) topbarCtl.innerHTML = '';
    if (boardsEl) boardsEl.innerHTML = '';
    boardEl.innerHTML = '<div class="emptyboard login-required"><h2>Login required</h2>' +
      '<p>This Loom requires login to view boards.</p>' +
      '<button class="primary" data-login>Login</button></div>';
    return;
  }
  if (topbarEl) topbarEl.style.display = '';
  // OSS-43: remember the strip scroll; innerHTML rebuilds would reset it.
  var prevStrip = boardEl.querySelector('.cols');
  var savedScroll = prevStrip ? prevStrip.scrollLeft : 0;
  var ordered = orderedBoards();
  boardsEl.innerHTML = '<span class="boardtabs">' + ordered.map(function (b) {
    return '<button data-board="' + b.id + '"' + (b.id === state.boardId ? ' class="active"' : '') +
      ' title="Open board (double-click to rename)">' + esc(b.title) + '</button>';
  }).join('') + '</span>' +
    '<span class="boardmenu-wrap"><button class="boardmenu-btn" data-boardmenu aria-haspopup="true" title="More boards">▾</button>' +
    (ui.boardMenuOpen ? '<div class="boardmenu" role="menu">' + ordered.map(function (b) {
      return '<div class="boardmenu-row' + (b.id === state.boardId ? ' current' : '') + '">' +
        '<button class="boardmenu-go" data-board="' + b.id + '" role="menuitem">' + esc(b.title) + '</button>' +
        '<button class="mv" data-boardup="' + b.id + '" title="Move up" aria-label="Move ' + esc(b.title) + ' up">↑</button>' +
        '<button class="mv" data-boarddown="' + b.id + '" title="Move down" aria-label="Move ' + esc(b.title) + ' down">↓</button></div>';
    }).join('') + '</div>' : '') + '</span>' +
    '<button class="add-inline" data-newboard title="New board">+ </button>';
  var tree = curTree();
  if (!tree) {
    document.body.dataset.bg = getPrefs().theme || BG_DEFAULT;
    topbarCtl.innerHTML = '';
    boardEl.innerHTML = state.boards.length
      ? '<div class="emptyboard"><p>Select a board above, or create one to start writing.</p></div>'
      : '<div class="emptyboard"><p>Welcome to Loom — create your first board to start writing.</p><button class="primary" data-newboard>＋ New board</button></div>';
    return;
  }
  var bg = normBg(tree.board.background);
  document.body.dataset.bg = bg;
  var widths = getWidths();
  var cols = tree.columns || [];
  var open = cols.filter(function (c) { return !c.collapsed; });
  var focus = open.length === 1 && cols.length > 1;
  var allFolded = cols.length > 0 && open.length === 0;
  topbarCtl.innerHTML =
    (cols.length ? '<button class="ghost compact" data-foldall>' + (allFolded ? 'Expand all' : 'Collapse all') + '</button>' : '');
  if (!cols.length) {
    boardEl.innerHTML = '<div class="emptyboard"><p>This board has no columns yet.</p><button class="primary" data-newcol>Add your first column</button></div>';
    return;
  }
  boardEl.innerHTML = '<div class="cols' + (focus ? ' focus' : '') + '">' + cols.map(function (col) {
    var cards = (tree.cards[col.id] || []).map(cardHTML).join('');
    var w = +widths[col.id];
    // Item 8: --colc is set via CSSOM after the swap (no style-string color).
    var style = (w > 0 && w < 10000 && !col.collapsed) ? 'width:' + w + 'px;flex-basis:' + w + 'px;' : '';
    return '<section class="column' + (col.collapsed ? ' collapsed' : '') + (focus && !col.collapsed ? ' reading' : '') + '" data-col="' + col.id + '" data-coldrag="' + col.id + '"' + (style ? ' style="' + style + '"' : '') + '>' +
      '<h2 draggable="true" data-colhead="' + col.id + '" title="' + (col.collapsed ? 'Expand' : 'Collapse') + '">' +
      '<span class="coltitle" data-coltitle="' + col.id + '" title="' + esc(col.title) + '">' + esc(col.title) + '</span>' +
      '<button class="colmenu-btn" data-colmenu="' + col.id + '" title="Column options" aria-label="Column options for ' + esc(col.title) + '" aria-haspopup="menu">▾</button>' +
      '<span class="resize" data-resize="' + col.id + '" title="Drag to resize; double-click to reset"></span></h2>' +
      // Item 10: explicit "+ add card" text label, not a bare +.
      '<div class="cards" data-cards="' + col.id + '">' + cards + '<button class="add-compact" data-add="' + col.id + '" title="Add card">+ add card</button></div></section>';
  }).join('') + '<button class="add-col-rail" data-newcol title="Add column"><span aria-hidden="true">+</span><span class="rail-label">add column</span></button></div>';
  var colors = {};
  cols.forEach(function (col) { colors[col.id] = safeColor(col.color); });
  Array.prototype.forEach.call(boardEl.querySelectorAll('section.column'), function (sec) {
    var c = colors[sec.dataset.col];
    if (c && sec.style) sec.style.setProperty('--colc', c);
  });
  if (savedScroll) {
    var strip = boardEl.querySelector('.cols');
    if (strip) strip.scrollLeft = savedScroll;
  }
  wireFavFallbacks();
}


export function favFallback(img) {
  if (!img || img.tagName !== 'IMG' || !img.dataset || !img.dataset.letter || !img.isConnected) return;
  var s = document.createElement('span');
  s.className = 'fav-fallback';
  s.textContent = img.dataset.letter;
  img.replaceWith(s);
}

document.addEventListener('error', function (e) { favFallback(e.target); }, true);

// Favicon fallback: a failed icon <img> becomes a letter tile.
export function wireFavFallbacks(root) {
  (root || boardEl).querySelectorAll('img[data-letter]').forEach(function (img) {
    img.addEventListener('error', function () { favFallback(img); });
  });
}


export function refreshCardDOM(cardId) {
  if (!cardId || rendering) return false;
  var card = findCard(cardId);
  var oldEl = cardId ? boardEl.querySelector('[data-card="' + cardId + '"]') : null;
  if (!card || !oldEl) { render(); return false; }
  rendering = true;
  try {
    var ae = document.activeElement;
    if (ae && oldEl.contains(ae) && ae.isContentEditable && ae.blur) {
      try { ae.blur(); } catch (blurErr) {}
    }
    var tmp = document.createElement('div');
    tmp.innerHTML = cardHTML(card);
    var freshEl = tmp.firstChild;
    if (!freshEl) { render(); return false; }
    oldEl.replaceWith(freshEl);
    wireFavFallbacks(freshEl);
  } finally {
    rendering = false;
  }
  return true;
}


// Delete paths touch only the affected card DOM so other favicons survive.
export function removeCardDOM(cardId) {
  var el = cardId ? boardEl.querySelector('[data-card="' + cardId + '"]') : null;
  if (!el) return false;
  el.remove();
  return true;
}

export function removeColumnDOM(colId) {
  var sec = colId ? boardEl.querySelector('section[data-col="' + colId + '"]') : null;
  if (!sec) return false;
  sec.remove();
  return boardEl.querySelectorAll('section[data-col]').length > 0;
}


// Optimistic PATCH; a failed save is surfaced instead of implied.
var syncErr = null;

export function syncCard(card) {
  saveCache();
  return api('PATCH', '/api/cards/' + card.id, card).then(function (fresh) {
    Object.assign(card, fresh);
    syncErr = null;
    saveCache(); refreshCardPreservingTodoFocus(card.id);
    return true;
  }).catch(function (err) {
    if (syncErr !== card.id) {
      syncErr = card.id;
      showError('Not saved', 'That card change did not reach the server (' +
        (err && err.message || 'network error') + '). It is still on screen.');
    }
    return false;
  });
}


export function refreshCardPreservingTodoFocus(cardId) {
  var a = document.activeElement;
  var memo = null;
  if (a && a.isContentEditable && a.isConnected && a.classList &&
      a.classList.contains('todo-text') && a.dataset && a.dataset.todo) {
    var ce = a.closest && a.closest('[data-card]');
    if (ce && ce.dataset.card) {
      memo = { cardId: ce.dataset.card, list: a.dataset.todolist || '', item: a.dataset.todo };
    }
  }
  refreshCardDOM(cardId);
  if (!memo) return;
  var cardEl = boardEl.querySelector('[data-card="' + memo.cardId + '"]');
  if (!cardEl) return;
  var spans = cardEl.querySelectorAll('.todo-text');
  for (var i = 0; i < spans.length; i++) {
    if ((spans[i].dataset.todo || '') === memo.item &&
        (spans[i].dataset.todolist || '') === memo.list) {
      var c = findCard(memo.cardId);
      var loc = c ? todoLoc(c, memo.list, memo.item) : null;
      if (loc && loc.item) editTodoRaw(spans[i], loc.item, false);
      return;
    }
  }
}
