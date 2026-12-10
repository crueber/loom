/* Unit tests for web/js/data.js — formatting/markdown, model normalization,
 * the board/tree/todo accessors, and the localStorage-backed order + cache.
 *
 * data.js touches localStorage lazily (inside functions), so a small
 * in-memory stub installed before each test is enough; no DOM needed. */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  api,
  applyBoard,
  boardById,
  cardIsEmpty,
  countTodoItems,
  esc,
  favicon,
  getPrefs,
  getWidths,
  insertTodoAfter,
  isAPIRequest,
  loadCache,
  md,
  normAnimations,
  normBg,
  normTheme,
  normalizeCardTodos,
  normalizeLinkURL,
  normalizeTree,
  orderedBoards,
  removeTodoItem,
  safeImgURL,
  safeLinkURL,
  saveCache,
  setBoardOrder,
  setPrefs,
  setTree,
  setWidth,
  clearWidth,
  todoItemsOf,
  todoLoc,
  todoOrdinal,
  treeOf,
  removeTree,
  inlineFmt,
  blockById,
  freshBlocks,
  pushOrReplace,
  sortedCardsOf,
  sortedColsOf,
} from 'loom/data';
import { LS_BOARDORDER, LS_KEY, LS_OLD, LS_WIDTHS, state } from 'loom/state';

// ---- localStorage stub -------------------------------------------------
function installStorage() {
  const map = new Map();
  globalThis.localStorage = {
    getItem(k) {
      k = String(k);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    get length() { return map.size; },
  };
  return map;
}

function reset() {
  installStorage();
  state.boards = [];
  state.trees = {};
  state.boardId = null;
}

beforeEach(reset);

// ---- escaping + markdown ----------------------------------------------
test('esc escapes every HTML-significant character and coerces values', () => {
  assert.equal(esc(''), '');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(0), '0');
  assert.equal(esc('a&b<c>d"e\'f'), 'a&amp;b&lt;c&gt;d&quot;e&#39;f');
  assert.equal(esc('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
});

test('inlineFmt: code, https links, bold, italic', () => {
  assert.equal(inlineFmt('`x`'), '<code>x</code>');
  assert.equal(inlineFmt('**b**'), '<strong>b</strong>');
  assert.equal(inlineFmt('*i*'), '<em>i</em>');
  assert.equal(inlineFmt('a *i* b'), 'a <em>i</em> b');
  assert.equal(inlineFmt('[Loom](https://example.com/p)'), '<a href="https://example.com/p">Loom</a>');
  // Only explicit http(s) links become anchors (esc() already ran markup out).
  assert.equal(inlineFmt('[rel](/p)'), '[rel](/p)');
  // Asterisks inside a word are not emphasis.
  assert.equal(inlineFmt('a*b*c'), 'a*b*c');
});

test('md: headings, lists, rules, paragraphs, and escaping', () => {
  assert.equal(md(''), '');
  assert.equal(md(null), '');
  assert.equal(md('# H1'), '<h1 class="md-h1">H1</h1>');
  assert.equal(md('## H2'), '<h2 class="md-h2">H2</h2>');
  assert.equal(md('### H3'), '<h3 class="md-h3">H3</h3>');
  assert.equal(md('# **Bold**'), '<h1 class="md-h1"><strong>Bold</strong></h1>');
  assert.equal(md('- a\n- b'), '<ul class="md-list"><li>a</li><li>b</li></ul>');
  assert.equal(md('* a\n* b'), '<ul class="md-list"><li>a</li><li>b</li></ul>');
  assert.equal(md('1. one\n2. two'), '<ol class="md-list"><li>one</li><li>two</li></ol>');
  assert.equal(md('1) one'), '<ol class="md-list"><li>one</li></ol>');
  assert.equal(md('---'), '<hr class="md-hr">');
  assert.equal(md('***'), '<hr class="md-hr">');
  assert.equal(md(' === '), '<hr class="md-hr">');
  // Switching list kind closes the previous list.
  assert.equal(
    md('- a\n1. b'),
    '<ul class="md-list"><li>a</li></ul><ol class="md-list"><li>b</li></ol>',
  );
  // A heading ends a list.
  assert.equal(
    md('- a\n## H'),
    '<ul class="md-list"><li>a</li></ul><h2 class="md-h2">H</h2>',
  );
  // Plain lines join with <br>; leading/trailing breaks are trimmed.
  assert.equal(md('a\nb'), 'a<br>b');
  assert.equal(md('\n\na'), 'a');
  assert.equal(md('<b>x</b>'), '&lt;b&gt;x&lt;/b&gt;');
  // Escaping happens before inline marks, so raw HTML cannot survive.
  assert.equal(md('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
});

test('normalizeLinkURL keeps only the supported link schemes', () => {
  assert.equal(normalizeLinkURL(null), '');
  assert.equal(normalizeLinkURL(''), '');
  assert.equal(normalizeLinkURL('   '), '');
  assert.equal(normalizeLinkURL('example.com/page'), 'https://example.com/page');
  assert.equal(normalizeLinkURL('  example.com  '), 'https://example.com');
  assert.equal(normalizeLinkURL('//example.com/x'), 'https://example.com/x');
  assert.equal(normalizeLinkURL('https://example.com/x'), 'https://example.com/x');
  assert.equal(normalizeLinkURL('HTTP://EXAMPLE.COM'), 'HTTP://EXAMPLE.COM');
  assert.equal(normalizeLinkURL('http://example.com'), 'http://example.com');
  assert.equal(normalizeLinkURL('mailto:a@b.example'), 'mailto:a@b.example');
  assert.equal(normalizeLinkURL('tel:+15551234'), 'tel:+15551234');
  // Everything outside the allowlist is rejected to a dead '#'.
  assert.equal(normalizeLinkURL('ftp://example.com/f'), '#');
  assert.equal(normalizeLinkURL('javascript:alert(1)'), '#');
  assert.equal(normalizeLinkURL('JaVaScRiPt:alert(1)'), '#');
  assert.equal(normalizeLinkURL('data:text/html,<script>alert(1)</script>'), '#');
  assert.equal(normalizeLinkURL('vbscript:msgbox(1)'), '#');
  assert.equal(normalizeLinkURL('blob:https://example.com/x'), '#');
  // Control characters are stripped the way the browser strips them.
  assert.equal(normalizeLinkURL('java\tscript:alert(1)'), '#');
  assert.equal(normalizeLinkURL('javascript\n:alert(1)'), '#');
  // A single leading slash is a site path, not a link target.
  assert.equal(normalizeLinkURL('/local/path'), '#');
});

test('safeLinkURL renders only http(s)/mailto/tel targets', () => {
  assert.equal(safeLinkURL('https://example.com/x'), 'https://example.com/x');
  assert.equal(safeLinkURL('http://example.com/x'), 'http://example.com/x');
  assert.equal(safeLinkURL('mailto:a@b.example'), 'mailto:a@b.example');
  assert.equal(safeLinkURL('tel:+15551234'), 'tel:+15551234');
  assert.equal(safeLinkURL('javascript:alert(1)'), '#');
  assert.equal(safeLinkURL('data:text/html,x'), '#');
  assert.equal(safeLinkURL('vbscript:msgbox(1)'), '#');
  assert.equal(safeLinkURL('//evil.example/x'), '#');
  assert.equal(safeLinkURL('/local/path'), '#');
  assert.equal(safeLinkURL('not a url'), '#');
  assert.equal(safeLinkURL(''), '#');
  assert.equal(safeLinkURL(null), '#');
});

test('safeImgURL allows http(s) and site-relative /images/ only', () => {
  assert.equal(safeImgURL('https://example.com/i.png'), 'https://example.com/i.png');
  assert.equal(safeImgURL('http://example.com/i.png'), 'http://example.com/i.png');
  assert.equal(safeImgURL('/images/t.png'), '/images/t.png');
  assert.equal(safeImgURL('javascript:alert(1)'), '');
  assert.equal(safeImgURL('data:image/png;base64,AAA'), '');
  assert.equal(safeImgURL('vbscript:msgbox(1)'), '');
  assert.equal(safeImgURL('//evil.example/i.png'), '');
  assert.equal(safeImgURL('/other/t.png'), '');
  assert.equal(safeImgURL('/icons/example.com.ico'), '');
  assert.equal(safeImgURL('images/t.png'), '');
  assert.equal(safeImgURL(''), '');
  assert.equal(safeImgURL(null), '');
});

test('favicon refuses hostnames outside the DNS charset (no quotes)', () => {
  assert.equal(favicon('https://example.com/x'), '/icons/example.com.ico');
  assert.equal(favicon('not a url'), '');
  assert.equal(favicon('https://exa"mple.com/x'), '');
  assert.equal(favicon('https://exa<mple.com/x'), '');
});

// ---- tree / todo normalization ---------------------------------------
test('normalizeTree fills columns/cards and normalizes todos', () => {
  assert.equal(normalizeTree(null), null);

  const tree = normalizeTree({ board: { id: 'b1' }, columns: [{ id: 'c1' }] });
  assert.deepEqual(tree.columns, [{ id: 'c1' }]);
  assert.deepEqual(tree.cards, { c1: [] });

  const legacy = normalizeTree({
    board: { id: 'b1' },
    columns: [{ id: 'c1' }],
    cards: {
      c1: [{ id: 'k1', blocks: [{ id: 'a', type: 'todo', content: 'one', checked: true }] }],
    },
  });
  const items = legacy.cards.c1[0].blocks[0].items;
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'a');
  assert.equal(items[0].content, 'one');
  assert.equal(items[0].checked, true);
});

test('todoItemsOf exposes the items array, or wraps a legacy single todo', () => {
  const items = [{ id: 'i1', content: 'a' }];
  assert.equal(todoItemsOf({ type: 'todo', items }), items);
  assert.deepEqual(todoItemsOf({ type: 'todo', id: 't1', content: 'c', checked: true }), [
    { id: 't1', content: 'c', checked: true },
  ]);
  assert.deepEqual(todoItemsOf({ type: 'note', content: 'x' }), []);
  assert.deepEqual(todoItemsOf(null), []);
  assert.deepEqual(todoItemsOf({ type: 'todo', items: [] }), [
    { id: '', content: '', checked: false },
  ]);
});

test('normalizeCardTodos merges consecutive legacy todos into one list block', () => {
  const card = normalizeCardTodos({
    id: 'k1',
    blocks: [
      { id: 'n1', type: 'note', content: 'hi', position: 0 },
      { id: 'a', type: 'todo', content: 'one', checked: true, position: 1 },
      { id: 'b', type: 'todo', content: 'two', checked: false, position: 2 },
      { id: 'n2', type: 'note', content: 'bye', position: 3 },
      { id: 'c', type: 'todo', content: 'three', position: 4 },
    ],
  });
  assert.equal(card.blocks.length, 4);
  assert.deepEqual(card.blocks.map((b) => b.type), ['note', 'todo', 'note', 'todo']);
  assert.deepEqual(card.blocks.map((b) => b.position), [0, 1, 2, 3]);

  const merged = card.blocks[1];
  assert.equal(merged.id, 'a');
  assert.deepEqual(merged.items, [
    { id: 'a', content: 'one', checked: true },
    { id: 'b', content: 'two', checked: false },
  ]);

  // A lone legacy todo becomes an items list and drops its scalar fields.
  const single = card.blocks[3];
  assert.equal(single.content, '');
  assert.equal(single.checked, false);
  assert.deepEqual(single.items, [{ id: 'c', content: 'three', checked: false }]);
});

test('normalizeCardTodos leaves modern todo blocks and blockless cards alone', () => {
  const items = [{ id: 'i1', content: 'a', checked: false }];
  const card = { id: 'k1', blocks: [{ id: 't1', type: 'todo', position: 0, items }] };
  assert.equal(normalizeCardTodos(card), card);
  assert.equal(card.blocks[0].items, items);

  const noBlocks = { id: 'k2' };
  assert.equal(normalizeCardTodos(noBlocks), noBlocks);
  assert.equal(normalizeCardTodos(null), null);
});

test('countTodoItems sums every todo block in the card', () => {
  assert.equal(countTodoItems({}), 0);
  assert.equal(
    countTodoItems({
      blocks: [
        { type: 'note', content: 'x' },
        { type: 'todo', items: [{}, {}, {}] },
        { type: 'todo', id: 't2', content: 'legacy' },
      ],
    }),
    4,
  );
});

// ---- todo locating / editing helpers ---------------------------------
function todoCard() {
  return {
    id: 'k1',
    blocks: [
      { id: 'n1', type: 'note', content: 'x', position: 0 },
      {
        id: 'l1',
        type: 'todo',
        position: 1,
        items: [
          { id: 'i1', content: 'one', checked: false },
          { id: 'i2', content: 'two', checked: true },
          { id: 'i3', content: '', checked: false },
        ],
      },
      { id: 'n2', type: 'note', content: 'y', position: 2 },
      { id: 'l2', type: 'todo', position: 3, items: [{ id: 'i4', content: 'four', checked: false }] },
    ],
  };
}

test('todoLoc finds (block, item) pairs and reports their indices', () => {
  const card = todoCard();
  const loc = todoLoc(card, 'l1', 'i2');
  assert.equal(loc.block, card.blocks[1]);
  assert.equal(loc.index, 1);
  assert.equal(loc.item, card.blocks[1].items[1]);
  assert.equal(loc.itemIndex, 1);

  assert.equal(todoLoc(card, 'l2', 'i4').itemIndex, 0);
  assert.equal(todoLoc(null, 'l1', 'i1'), null);
  assert.equal(todoLoc(card, 'missing', 'i1'), null);
});

test('todoLoc with no item id targets the last empty row or the list itself', () => {
  const card = todoCard();
  const empty = todoLoc(card, '', '');
  assert.equal(empty.item.id, 'i3');
  assert.equal(empty.itemIndex, 2);

  const list = todoLoc(card, 'l1', 'nope');
  assert.equal(list.block, card.blocks[1]);
  assert.equal(list.item, null);
  assert.equal(list.itemIndex, -1);
});

test('todoLoc materializes items for a legacy single-todo block', () => {
  const card = { id: 'k1', blocks: [{ id: 'old', type: 'todo', content: 'legacy', checked: true }] };
  const loc = todoLoc(card, 'old', 'old');
  assert.ok(loc);
  assert.equal(loc.item.id, 'old');
  assert.equal(loc.item.content, 'legacy');
  assert.equal(loc.item.checked, true);
  assert.deepEqual(card.blocks[0].items, [{ id: 'old', content: 'legacy', checked: true }]);
});

test('todoOrdinal counts items across all todo lists in the card', () => {
  const card = todoCard();
  assert.equal(todoOrdinal(card, 'l1', 'i1'), 0);
  assert.equal(todoOrdinal(card, 'l1', 'i2'), 1);
  assert.equal(todoOrdinal(card, 'l1', 'i3'), 2);
  assert.equal(todoOrdinal(card, 'l2', 'i4'), 3);
  // Unknown coordinates report the end of the list (clamped focus target).
  assert.equal(todoOrdinal(card, 'l9', 'zz'), 4);
});

test('removeTodoItem drops one row, or the whole block when it empties', () => {
  const card = todoCard();
  removeTodoItem(card, { block: card.blocks[1], index: 1, itemIndex: 1 });
  assert.deepEqual(card.blocks[1].items.map((i) => i.id), ['i1', 'i3']);

  const last = card.blocks[3];
  removeTodoItem(card, { block: last, index: 3, itemIndex: 0 });
  assert.deepEqual(card.blocks.map((b) => b.id), ['n1', 'l1', 'n2']);
  assert.deepEqual(card.blocks.map((b) => b.position), [0, 1, 2]);
});

test('insertTodoAfter creates an empty client-minted draft after the row', () => {
  const card = todoCard();
  const item = insertTodoAfter({ block: card.blocks[1], itemIndex: 1 });
  assert.equal(card.blocks[1].items.length, 4);
  assert.equal(card.blocks[1].items[2], item);
  assert.equal(item.content, '');
  assert.equal(item.checked, false);
  assert.match(item.id, /^tmp-/);
  assert.notEqual(insertTodoAfter({ block: card.blocks[1], itemIndex: 3 }).id, item.id);
  assert.equal(insertTodoAfter(null), null);
  assert.equal(insertTodoAfter({ block: {} }), null);
});

// ---- board / tree / cache accessors ----------------------------------
test('treeOf/setTree/removeTree guard empty ids and share one map', () => {
  assert.equal(treeOf(null), null);
  assert.equal(treeOf(''), null);
  assert.equal(treeOf('b1'), null);

  const t = { board: { id: 'b1' }, columns: [], cards: {} };
  assert.equal(setTree('b1', t), t);
  assert.equal(treeOf('b1'), t);
  // No id: returns the tree but stores nothing.
  assert.equal(setTree('', t), t);
  assert.deepEqual(Object.keys(state.trees), ['b1']);

  removeTree('b1');
  assert.equal(treeOf('b1'), null);
  removeTree('missing');
  removeTree(null);
});

test('boardById reads the current boards list', () => {
  assert.equal(boardById('b1'), null);
  state.boards = [{ id: 'b1', title: 'One' }, { id: 'b2', title: 'Two' }];
  assert.equal(boardById('b2'), state.boards[1]);
  assert.equal(boardById('nope'), null);
  assert.equal(boardById(null), null);
});

test('applyBoard updates the known board in place and the tree copy', () => {
  state.boards = [{ id: 'b1', title: 'Old', background: 'paper' }];
  state.trees = { b1: { board: { id: 'b1', title: 'Old', background: 'paper' }, columns: [], cards: {} } };
  state.boardId = 'b1';

  const before = state.boards[0];
  const out = applyBoard({ id: 'b1', title: 'New', background: 'honey' });

  assert.equal(out, before, 'returns the existing object so open dialogs see updates');
  assert.equal(before.title, 'New');
  assert.equal(before.background, 'honey');
  assert.equal(state.trees.b1.board.title, 'New');
  assert.equal(state.trees.b1.board.background, 'honey');

  const cache = JSON.parse(localStorage.getItem(LS_KEY));
  assert.equal(cache.trees.b1.board.title, 'New');
  assert.equal(cache.boards[0].title, 'New');
});

test('applyBoard attaches a missing tree board and ignores id-less boards', () => {
  assert.equal(applyBoard(null), null);
  const noId = {};
  assert.equal(applyBoard(noId), noId, 'id-less board is a passthrough');
  const board = { id: 'b2', title: 'T' };
  assert.equal(applyBoard(board), board);

  state.trees = { b2: { columns: [], cards: {} } };
  applyBoard(board);
  assert.equal(state.trees.b2.board, board);
});

test('orderedBoards applies the localStorage override, keeping server order', () => {
  state.boards = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(orderedBoards().map((b) => b.id), ['a', 'b', 'c']);

  setBoardOrder(['c']);
  assert.equal(localStorage.getItem(LS_BOARDORDER), '["c"]');
  assert.deepEqual(orderedBoards().map((b) => b.id), ['c', 'a', 'b']);

  // Stale ids are ignored; unlisted boards stay in server order after them.
  setBoardOrder(['gone', 'b']);
  assert.deepEqual(orderedBoards().map((b) => b.id), ['b', 'a', 'c']);

  setBoardOrder([]);
  assert.deepEqual(orderedBoards().map((b) => b.id), ['a', 'b', 'c']);
});

test('orderedBoards tolerates corrupt order storage', () => {
  state.boards = [{ id: 'a' }];
  localStorage.setItem(LS_BOARDORDER, '{not json');
  assert.deepEqual(orderedBoards().map((b) => b.id), ['a']);
  localStorage.setItem(LS_BOARDORDER, '{"a":1}');
  assert.deepEqual(orderedBoards().map((b) => b.id), ['a']);
});

// ---- preferences, widths, card helpers --------------------------------
test('prefs normalize theme and animations', () => {
  assert.deepEqual(getPrefs(), { theme: 'paper', language: 'en', animations: true });
  setPrefs({ theme: 'sage', animations: false });
  assert.deepEqual(getPrefs(), { theme: 'sage', language: 'en', animations: false });
  setPrefs({ theme: 'bogus' });
  assert.deepEqual(getPrefs(), { theme: 'paper', language: 'en', animations: true });
  assert.equal(normTheme('slate'), 'slate');
  assert.equal(normTheme(''), 'paper');
  assert.equal(normAnimations(undefined), true);
  assert.equal(normAnimations(false), false);
  assert.equal(normBg(''), 'paper');
  assert.equal(normBg('rose'), 'rose');
});

test('column widths persist per id and clear individually', () => {
  assert.deepEqual(getWidths(), {});
  setWidth('c1', 380);
  setWidth('c2', 420);
  assert.deepEqual(getWidths(), { c1: 380, c2: 420 });
  clearWidth('c1');
  assert.deepEqual(getWidths(), { c2: 420 });
  assert.equal(JSON.parse(localStorage.getItem(LS_WIDTHS)).c2, 420);
});

test('cardIsEmpty treats blank notes/links/todos as no content', () => {
  assert.equal(cardIsEmpty(null), true);
  assert.equal(cardIsEmpty({}), true);
  assert.equal(cardIsEmpty({ blocks: [] }), true);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'note', content: '   ' }] }), true);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'note', content: 'hi' }] }), false);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'note', content: '' }, { type: 'link', url: '' }] }), true);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'link', url: 'https://x.example' }] }), false);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'image', thumb_url: '/images/t' }] }), false);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'todo', items: [{ content: '' }] }] }), true);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'todo', items: [{ content: '', checked: true }] }] }), false);
  assert.equal(cardIsEmpty({ blocks: [{ type: 'todo', items: [{ content: 'x' }] }] }), false);
});

test('pushOrReplace reuses a lone empty note, otherwise appends', () => {
  const empty = { id: 'k1', blocks: [{ id: 'n1', type: 'note', content: '' }] };
  pushOrReplace(empty, { id: '', type: 'link', url: 'https://x.example' });
  assert.equal(empty.blocks.length, 1);
  assert.equal(empty.blocks[0].type, 'link');
  assert.equal(empty.blocks[0].id, 'n1');
  assert.equal(empty.blocks[0].position, 0);

  const filled = { id: 'k2', blocks: [{ id: 'n2', type: 'note', content: 'hi' }] };
  pushOrReplace(filled, { id: 'b2', type: 'note', content: '' });
  assert.equal(filled.blocks.length, 2);
  assert.equal(filled.blocks[1].position, 1);
});

test('blockById matches by id and treats missing ids as empty string', () => {
  const card = { blocks: [{ id: '', type: 'note' }, { id: 'b1', type: 'note' }] };
  assert.equal(blockById(card, ''), card.blocks[0]);
  assert.equal(blockById(card, 'b1'), card.blocks[1]);
  assert.equal(blockById(card, 'zz'), null);
  assert.equal(blockById(null, 'b1'), null);
});

test('freshBlocks deep-copies and clears ids/positions for copy-move', () => {
  const src = [{ id: 'b1', type: 'todo', position: 2, items: [{ id: 'i1', content: 'a' }] }];
  const out = freshBlocks(src);
  assert.notEqual(out, src);
  assert.equal(out[0].id, '');
  assert.equal(out[0].position, 0);
  assert.equal(out[0].items[0].id, '');
  assert.equal(out[0].items[0].content, 'a');
  assert.equal(src[0].id, 'b1', 'source untouched');
  assert.deepEqual(freshBlocks(null), []);
});

test('sortedColsOf/sortedCardsOf sort by position without mutating', () => {
  const tree = {
    columns: [{ id: 'c2', position: 1 }, { id: 'c1', position: 0 }],
    cards: { c1: [{ id: 'k2', position: 1 }, { id: 'k1', position: 0 }] },
  };
  assert.deepEqual(sortedColsOf(tree).map((c) => c.id), ['c1', 'c2']);
  assert.equal(tree.columns[0].id, 'c2', 'input order untouched');
  assert.deepEqual(sortedCardsOf(tree, 'c1').map((c) => c.id), ['k1', 'k2']);
  assert.deepEqual(sortedCardsOf(tree, 'missing'), []);
  assert.deepEqual(sortedColsOf(null), []);
  assert.deepEqual(sortedCardsOf(null, 'c1'), []);
});

// ---- cache shape validation ------------------------------------------
test('loadCache rejects caches that do not match the v2 shape', () => {
  const bad = [
    { boards: 'nope', trees: {} },
    { boards: [], trees: [] },
    { boards: [], trees: {}, version: 99 },
    { boards: [], trees: { b1: 'x' } },
    { boards: [null], trees: {} },
    { boards: [], trees: {}, boardId: 7 },
    [],
  ];
  bad.forEach((c) => {
    localStorage.setItem(LS_KEY, JSON.stringify(c));
    assert.equal(loadCache(), null, JSON.stringify(c));
  });

  // A valid v2 cache comes back with its trees normalized.
  localStorage.setItem(LS_KEY, JSON.stringify({
    version: 2,
    boards: [{ id: 'b1', title: 'One' }],
    boardId: 'b1',
    trees: { b1: { board: { id: 'b1' }, columns: [{ id: 'c1' }] } },
  }));
  const c = loadCache();
  assert.equal(c.boardId, 'b1');
  assert.deepEqual(c.trees.b1.cards, { c1: [] });

  // Older v2 caches predate the version field and stay readable.
  localStorage.setItem(LS_KEY, JSON.stringify({ boards: [], trees: {} }));
  assert.deepEqual(loadCache(), { boards: [], trees: {} });
});

test('loadCache migrates a v1 cache only when its tree names a board', () => {
  localStorage.setItem(LS_OLD, JSON.stringify({
    boards: [{ id: 'b1', title: 'One' }],
    tree: { board: { id: 'b1' }, columns: [] },
  }));
  const c = loadCache();
  assert.equal(c.boardId, 'b1');
  assert.deepEqual(c.trees.b1.cards, {});
  assert.equal(c.boards[0].id, 'b1');

  localStorage.setItem(LS_OLD, JSON.stringify({ tree: 'x' }));
  assert.equal(loadCache(), null);
  localStorage.setItem(LS_OLD, JSON.stringify({ tree: { columns: [] } }));
  assert.equal(loadCache(), null);
});

test('saveCache writes the current cache version', () => {
  state.boards = [{ id: 'b1' }];
  state.trees = { b1: { board: { id: 'b1' }, columns: [], cards: {} } };
  state.boardId = 'b1';
  saveCache();
  assert.equal(JSON.parse(localStorage.getItem(LS_KEY)).version, 2);
});

test('removeTodoItem ignores a loc with no concrete row', () => {
  const card = todoCard();
  const block = card.blocks[1];
  const before = block.items.map((i) => i.id);

  removeTodoItem(card, { block, index: 1, itemIndex: -1 });
  assert.deepEqual(block.items.map((i) => i.id), before);
  assert.equal(card.blocks.length, 4);

  removeTodoItem(card, { block, index: 1, itemIndex: 99 });
  assert.deepEqual(block.items.map((i) => i.id), before);

  removeTodoItem(card, null);
  removeTodoItem(card, { block: null });
  removeTodoItem(card, { block: {} });
  assert.equal(card.blocks.length, 4);
});

// ---- api 401 session expiry ------------------------------------------
test('api rejects 401, clears auth, and dispatches loom:unauthorized', async () => {
  const realFetch = globalThis.fetch;
  const realWindow = globalThis.window;
  const events = [];
  globalThis.window = { dispatchEvent(e) { events.push(e.type); } };
  state.auth = { enabled: true, authenticated: true };

  try {
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    await assert.rejects(api('GET', '/api/boards'), (err) => {
      assert.equal(err.status, 401);
      assert.match(err.message, /HTTP 401 \/api\/boards/);
      return true;
    });
    assert.equal(state.auth.authenticated, false);
    assert.deepEqual(events, ['loom:unauthorized']);

    // Other failures reject with their status but do not fire the event.
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    await assert.rejects(api('GET', '/api/boards'), (err) => err.status === 500);
    assert.deepEqual(events, ['loom:unauthorized']);
  } finally {
    globalThis.fetch = realFetch;
    globalThis.window = realWindow;
    delete state.auth;
  }
});


test('isAPIRequest guards only app API calls', () => {
  assert.equal(isAPIRequest('/api/auth/status'), true);
  assert.equal(isAPIRequest('/api/boards/abc'), true);
  assert.equal(isAPIRequest({ url: 'https://loom.example.com/api/me/prefs' }), true);
  assert.equal(isAPIRequest('/manifest.json'), false);
  assert.equal(isAPIRequest('/app.js?v=abc'), false);
  assert.equal(isAPIRequest('/sw.js'), false);
  assert.equal(isAPIRequest({ url: 'https://example.com/x' }), false);
  assert.equal(isAPIRequest(null), false);
});
