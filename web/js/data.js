/* Pure data layer: formatting, markdown, model normalization, localStorage, and the JSON API. */
import { LS_BOARDORDER, LS_KEY, LS_OLD, LS_PREFS, LS_WIDTHS, state } from 'loom/state';

export function normBg(bg) { return bg || 'paper'; }

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

export function inlineFmt(h) {
  h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
  h = h.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  return h;
}

export function md(s) {
  var lines = esc(s == null ? '' : s).split('\n');
  var out = [];
  var inList = null;
  function closeList() {
    if (inList) { out.push(inList === 'ol' ? '</ol>' : '</ul>'); inList = null; }
  }
  function openList(kind) {
    if (inList === kind) return;
    closeList();
    out.push(kind === 'ol' ? '<ol class="md-list">' : '<ul class="md-list">');
    inList = kind;
  }
  lines.forEach(function (line) {
    var m3 = line.match(/^###\s+(.*)/);
    var m2 = line.match(/^##\s+(.*)/);
    var m1 = line.match(/^#\s+(.*)/);
    var mh = line.match(/^\s*([-*=])(?:\s*\1){2,}\s*$/);
    var ml = line.match(/^[-*]\s+(.*)/);
    var mo = line.match(/^\d+[.)]\s+(.*)/);
    if (mh) {
      closeList();
      out.push('<hr class="md-hr">');
    } else if (m3) {
      closeList();
      out.push('<h3 class="md-h3">' + inlineFmt(m3[1]) + '</h3>');
    } else if (m2) {
      closeList();
      out.push('<h2 class="md-h2">' + inlineFmt(m2[1]) + '</h2>');
    } else if (m1) {
      closeList();
      out.push('<h1 class="md-h1">' + inlineFmt(m1[1]) + '</h1>');
    } else if (ml) {
      openList('ul');
      out.push('<li>' + inlineFmt(ml[1]) + '</li>');
    } else if (mo) {
      openList('ol');
      out.push('<li>' + inlineFmt(mo[1]) + '</li>');
    } else {
      closeList();
      if (/^\s*$/.test(line)) out.push('');
      else out.push(inlineFmt(line) + '<br>');
    }
  });
  closeList();
  var html = out.join('');
  return html.replace(/(<br>)+$/g, '').replace(/^(<br>)+/g, '') || '';
}

// Strip C0 controls like browsers do, so a scheme check sees `java\tscript:` as javascript:.
function cleanURL(u) {
  return String(u == null ? '' : u).replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

// Links may be http(s)/mailto/tel, images http(s) or /images/; anything else renders dead.
var LINK_RE = /^(https?|mailto|tel):/i, IMG_RE = /^https?:/i;

export function safeLinkURL(u) { u = cleanURL(u); return LINK_RE.test(u) ? u : '#'; }

export function safeImgURL(u) {
  u = cleanURL(u);
  return IMG_RE.test(u) || u.indexOf('/images/') === 0 ? u : '';
}

export function favicon(url) {
  try {
    var h = new URL(cleanURL(url)).hostname.toLowerCase();
    // DNS charset only: a quote or angle bracket must never reach src.
    return /^[a-z0-9.-]{1,253}$/.test(h) ? '/icons/' + h + '.ico' : '';
  } catch (e) { return ''; }
}

export function host(url) {
  try { return new URL(cleanURL(url)).hostname; }
  catch (e) { return String(url == null ? '' : url); }
}

export function normalizeLinkURL(raw) {
  var u = cleanURL(raw);
  if (!u) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return LINK_RE.test(u) ? u : '#';
  return u.charAt(0) === '/' ? (u.charAt(1) === '/' ? 'https://' + u.replace(/^\/+/, '') : '#') : 'https://' + u;
}

// Column widths: localStorage only (no server prefs field). Returns {}.
export function getWidths() {
  try { return JSON.parse(localStorage.getItem(LS_WIDTHS) || '{}') || {}; }
  catch (e) { return {}; }
}

export function setWidth(id, px) {
  try {
    var w = getWidths();
    w[id] = px;
    localStorage.setItem(LS_WIDTHS, JSON.stringify(w));
  } catch (e) {}
}

export function clearWidth(id) {
  try {
    var w = getWidths();
    delete w[id];
    localStorage.setItem(LS_WIDTHS, JSON.stringify(w));
  } catch (e) {}
}

export function normalizeTree(tree) {
  if (!tree) return null;
  if (!tree.columns) tree.columns = [];
  if (!tree.cards) tree.cards = {};
  tree.columns.forEach(function (c) {
    if (!tree.cards[c.id]) tree.cards[c.id] = [];
  });
  Object.keys(tree.cards).forEach(function (k) {
    (tree.cards[k] || []).forEach(normalizeCardTodos);
  });
  return tree;
}

export function todoItemsOf(b) {
  if (b && Array.isArray(b.items) && b.items.length) return b.items;
  if (b && b.type === 'todo') {
    return [{ id: b.id || '', content: b.content || '', checked: !!b.checked }];
  }
  return [];
}

export function normalizeCardTodos(card) {
  if (!card || !Array.isArray(card.blocks)) return card;
  var out = [], run = [];
  function flush() {
    if (!run.length) return;
    if (run.length === 1) {
      var b = run[0];
      b.items = todoItemsOf(b);
      b.content = '';
      b.checked = false;
      out.push(b);
    } else {
      var merged = { id: (run[0] && run[0].id) || '', type: 'todo', position: 0, items: [] };
      run.forEach(function (x) {
        todoItemsOf(x).forEach(function (it) { merged.items.push(it); });
      });
      out.push(merged);
    }
    run = [];
  }
  card.blocks.forEach(function (b) {
    if (b.type === 'todo' && !(b.items && b.items.length)) run.push(b);
    else { flush(); out.push(b); }
  });
  flush();
  out.forEach(function (b, i) { b.position = i; });
  card.blocks = out;
  return card;
}

export function countTodoItems(card) {
  var n = 0;
  (card.blocks || []).forEach(function (b) {
    if (b.type === 'todo') n += todoItemsOf(b).length;
  });
  return n;
}

// Trust only the shape saveCache writes (boards array, plain trees map, current version).
function cacheOK(c) {
  return !!c && typeof c === 'object' && !Array.isArray(c) && Array.isArray(c.boards) &&
    !!c.trees && typeof c.trees === 'object' && !Array.isArray(c.trees) &&
    (c.version === undefined || c.version === 2) &&
    (c.boardId == null || typeof c.boardId === 'string') &&
    c.boards.every(function (b) { return !!b && typeof b === 'object' && !Array.isArray(b); }) &&
    Object.keys(c.trees).every(function (k) {
      return !!c.trees[k] && typeof c.trees[k] === 'object' && !Array.isArray(c.trees[k]);
    });
}

export function loadCache() {
  try {
    var c = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (cacheOK(c)) {
      Object.keys(c.trees).forEach(function (k) { c.trees[k] = normalizeTree(c.trees[k]); });
      return c;
    }
    // Migrate v1 single-tree cache.
    var v1 = JSON.parse(localStorage.getItem(LS_OLD) || 'null');
    if (v1 && v1.tree && typeof v1.tree === 'object' && !Array.isArray(v1.tree)) {
      var t = normalizeTree(v1.tree);
      if (t.board && t.board.id) {
        var trees = {};
        trees[t.board.id] = t;
        return { boards: Array.isArray(v1.boards) ? v1.boards : [], trees: trees, boardId: t.board.id };
      }
    }
  } catch (e) {}
  return null;
}

export function saveCache() {
  try { localStorage.setItem(LS_KEY, JSON.stringify({ version: 2, boards: state.boards, trees: state.trees, boardId: state.boardId })); }
  catch (e) {} // quota: never block paint on cache writes
}

// True for app API calls: the only fetch responses that carry per-user
// state. Assets, the manifest and the service worker must never be
// treated as session-bound.
export function isAPIRequest(input) {
  var u = typeof input === 'string' ? input : (input && input.url) || '';
  return u.indexOf('/api/') !== -1;
}

export function api(method, path, body) {
  return fetch(path, {
    method: method,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(function (r) {
    if (r.status === 401) {
      // Expired session: clear the local flag, notify the app, still reject the caller.
      if (state.auth) state.auth.authenticated = false;
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('loom:unauthorized'));
    }
    if (!r.ok) {
      var e = new Error('HTTP ' + r.status + ' ' + path);
      e.status = r.status;
      throw e;
    }
    if (r.status === 204) return null;
    return r.json();
  });
}

export function curTree() { return treeOf(state.boardId); }

export function treeOf(id) { return id ? state.trees[id] || null : null; }
export function setTree(id, tree) { if (id) state.trees[id] = tree; return tree; }
export function removeTree(id) { if (id) delete state.trees[id]; }
export function boardById(id) {
  for (var i = 0; i < state.boards.length; i++) {
    if (state.boards[i].id === id) return state.boards[i];
  }
  return null;
}

export function applyBoard(board) {
  if (!board || !board.id) return board;
  var known = boardById(board.id);
  if (known) { for (var k in board) if (Object.prototype.hasOwnProperty.call(board, k)) known[k] = board[k]; }
  var t = treeOf(board.id);
  if (t) {
    if (t.board) { for (var j in board) if (Object.prototype.hasOwnProperty.call(board, j)) t.board[j] = board[j]; }
    else t.board = board;
  }
  saveCache();
  return known || board;
}

export function tmpId() {
  return 'tmp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function getBoardOrder() {
  try { var a = JSON.parse(localStorage.getItem(LS_BOARDORDER) || '[]'); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}

export function setBoardOrder(ids) {
  try { localStorage.setItem(LS_BOARDORDER, JSON.stringify(ids)); } catch (e) {}
}

export function orderedBoards() {
  var order = getBoardOrder();
  var pos = {};
  order.forEach(function (id, i) { pos[id] = i; });
  return state.boards.slice().sort(function (a, b) {
    var pa = (a.id in pos) ? pos[a.id] : 1e9;
    var pb = (b.id in pos) ? pos[b.id] : 1e9;
    return pa - pb;
  });
}

export function findCard(id) {
  var tree = curTree();
  if (!tree) return null;
  var cols = tree.columns || [];
  for (var i = 0; i < cols.length; i++) {
    var cards = tree.cards[cols[i].id] || [];
    for (var j = 0; j < cards.length; j++) if (cards[j].id === id) return cards[j];
  }
  return null;
}

export function findCol(id) {
  var cols = (curTree() && curTree().columns) || [];
  for (var i = 0; i < cols.length; i++) if (cols[i].id === id) return cols[i];
  return null;
}

export function cardIsEmpty(card) {
  if (!card || !Array.isArray(card.blocks) || !card.blocks.length) return true;
  return card.blocks.every(function (b) {
    if (!b) return true;
    if (b.type === 'note') return !(b.content && String(b.content).trim());
    if (b.type === 'link') return !(b.url && String(b.url).trim());
    if (b.type === 'image') return !((b.thumb_url && String(b.thumb_url).trim()) || (b.image_url && String(b.image_url).trim()));
    if (b.type === 'todo') {
      // A checked box is content worth confirming even with no text.
      return todoItemsOf(b).every(function (it) {
        if (it && it.checked) return false;
        return !(it && it.content && String(it.content).trim());
      });
    }
    return !(b.content && String(b.content).trim());
  });
}

export function pushOrReplace(card, blk) {
  if (card.blocks.length === 1 && card.blocks[0].type === 'note' && !card.blocks[0].content) {
    blk.id = card.blocks[0].id || blk.id;
    blk.position = 0;
    card.blocks = [blk];
  } else {
    blk.position = card.blocks.length;
    card.blocks.push(blk);
  }
}

export function blockById(card, id) {
  if (!card) return null;
  for (var i = 0; i < card.blocks.length; i++) {
    if ((card.blocks[i].id || '') === (id || '')) return card.blocks[i];
  }
  return null;
}

export function todoLoc(card, blockId, itemId) {
  if (!card) return null;
  for (var i = 0; i < card.blocks.length; i++) {
    var b = card.blocks[i];
    if (b.type !== 'todo') continue;
    if ((blockId || '') !== '' && (b.id || '') !== (blockId || '')) continue;
    if (!Array.isArray(b.items) || !b.items.length) b.items = todoItemsOf(b);
    for (var j = 0; j < b.items.length; j++) {
      if ((b.items[j].id || '') === (itemId || '')) {
        return { block: b, index: i, item: b.items[j], itemIndex: j };
      }
    }
    if ((itemId || '') === '') {
      for (var k = b.items.length - 1; k >= 0; k--) {
        if (!b.items[k].content) return { block: b, index: i, item: b.items[k], itemIndex: k };
      }
    }
    if ((blockId || '') !== '' && (b.id || '') === (blockId || '')) {
      return { block: b, index: i, item: null, itemIndex: -1 };
    }
  }
  return null;
}

// Global item ordinal across all todo lists in a card (for focus).
export function todoOrdinal(card, blockId, itemId) {
  var n = 0;
  for (var i = 0; i < card.blocks.length; i++) {
    if (card.blocks[i].type !== 'todo') continue;
    var items = todoItemsOf(card.blocks[i]);
    for (var j = 0; j < items.length; j++) {
      if ((card.blocks[i].id || '') === (blockId || '') && (items[j].id || '') === (itemId || '')) return n;
      n++;
    }
  }
  return n;
}

export function removeTodoItem(card, loc) {
  // loc may name the list itself (itemIndex -1); a missing concrete row is a no-op.
  if (!card || !Array.isArray(card.blocks) || !loc || !loc.block || !Array.isArray(loc.block.items)) return;
  if (!(loc.itemIndex >= 0) || loc.itemIndex >= loc.block.items.length) return;
  loc.block.items.splice(loc.itemIndex, 1);
  if (!loc.block.items.length) {
    card.blocks.splice(loc.index, 1);
  }
  card.blocks.forEach(function (b, i) { b.position = i; });
}

export function insertTodoAfter(loc) {
  if (!loc || !loc.block || !Array.isArray(loc.block.items)) return null;
  var item = { id: tmpId(), content: '', checked: false };
  loc.block.items.splice(loc.itemIndex + 1, 0, item);
  return item;
}

export function freshBlocks(blocks) {
  var out;
  try { out = JSON.parse(JSON.stringify(blocks || [])); } catch (e) { out = []; }
  out.forEach(function (b, i) {
    b.id = '';
    b.position = i;
    if (Array.isArray(b.items)) b.items.forEach(function (it) { it.id = ''; });
  });
  return out;
}

export function sortedColsOf(tree) {
  return ((tree && tree.columns) || []).slice().sort(function (a, b) {
    return (a.position || 0) - (b.position || 0);
  });
}

export function sortedCardsOf(tree, colId) {
  return ((tree && tree.cards && tree.cards[colId]) || []).slice().sort(function (a, b) {
    return (a.position || 0) - (b.position || 0);
  });
}

export function normTheme(t) { return ['paper', 'honey', 'sage', 'sky', 'rose', 'slate'].indexOf(t) >= 0 ? t : 'paper'; }

export function normAnimations(a) { return a === false ? false : true; }

export function getPrefs() {
  try {
    var p = JSON.parse(localStorage.getItem(LS_PREFS) || '{}') || {};
    return { theme: normTheme(p.theme), language: 'en', animations: normAnimations(p.animations) };
  } catch (e) { return { theme: 'paper', language: 'en', animations: true }; }
}

export function setPrefs(p) {
  try { localStorage.setItem(LS_PREFS, JSON.stringify({ theme: normTheme(p && p.theme), language: 'en', animations: normAnimations(p && p.animations) })); } catch (e) {}
}
