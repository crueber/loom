/* Unit tests for web/js/html.js — the pure HTML string builders.
 * These are the strings the server ships into innerHTML, so escaping and
 * the data-* hooks the delegated handlers rely on are the contract. */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bhandleHTML,
  blockHTML,
  blocksHTML,
  cardHTML,
  todoItemHTML,
  todoListHTML,
} from 'loom/html';

test('bhandleHTML renders only for persisted block ids and escapes them', () => {
  assert.equal(
    bhandleHTML('c1', 'b1'),
    '<span class="bhandle" draggable="true" data-bcard="c1" data-bid="b1" title="Drag to move">⠿</span>',
  );
  // New (unsaved) blocks have no id: no drag handle, so drag state always
  // keys on a real block id.
  assert.equal(bhandleHTML('c1', ''), '');
  assert.equal(bhandleHTML('c1', null), '');
  assert.match(bhandleHTML('c"1', 'b"1'), /data-bcard="c&quot;1" data-bid="b&quot;1"/);
});

test('blockHTML renders a note with markdown and its remove affordance', () => {
  const html = blockHTML({ id: 'n1', type: 'note', content: '**hi**' }, 'c1');
  assert.ok(html.startsWith('<div class="block note block-note" data-block="n1" title="Click to edit">'));
  assert.ok(html.includes(bhandleHTML('c1', 'n1')));
  assert.ok(html.includes('<strong>hi</strong>'));
  assert.ok(html.includes('<button class="rmblock" data-rmblock="n1"'));
  assert.ok(html.includes('title="Remove text"'));
  assert.ok(html.endsWith('</div>'));
});

test('blockHTML renders nothing for empty notes and unknown types without content', () => {
  assert.equal(blockHTML({ id: 'n1', type: 'note', content: '' }, 'c1'), '');
  assert.equal(blockHTML({ id: 'n1', type: 'note' }, 'c1'), '');
  assert.equal(blockHTML({ id: 'x1', type: 'image' }, 'c1'), '');
  assert.equal(blockHTML({ id: 'x1', type: 'cta' }, 'c1'), '');
  // A non-note block with content still renders as note text.
  assert.ok(blockHTML({ id: 'x1', type: 'caption', content: 'hey' }, 'c1').includes('hey'));
});

test('blockHTML escapes note text (no raw markup survives)', () => {
  const html = blockHTML({ id: 'n1', type: 'note', content: '<img src=x onerror=1>' }, 'c1');
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x onerror=1&gt;'));
});

test('blockHTML link shows favicon, host, title, edit and remove buttons', () => {
  const html = blockHTML(
    { id: 'l1', type: 'link', url: 'https://example.com/page', title: 'Example' },
    'c1',
  );
  assert.ok(html.startsWith('<div class="block block-link">'));
  assert.ok(html.includes(bhandleHTML('c1', 'l1')));
  assert.ok(html.includes('<a class="link" href="https://example.com/page">'));
  assert.ok(html.includes('<img src="/icons/example.com.ico"'));
  assert.ok(html.includes('data-letter="E"'));
  assert.ok(html.includes('<span class="t linktitle" data-linktitle="l1">Example</span>'));
  assert.ok(html.includes('<span class="u">example.com</span>'));
  assert.ok(html.includes('<button class="editblock" data-editlink="l1"'));
  assert.ok(html.includes('<button class="rmblock" data-rmblock="l1"'));
});

test('blockHTML link falls back to the URL when it has no title', () => {
  const html = blockHTML({ id: 'l1', type: 'link', url: 'https://example.com/x' }, 'c1');
  assert.ok(html.includes('data-linktitle="l1">https://example.com/x</span>'));

  // Non-URL strings skip the favicon and render a dead href.
  const odd = blockHTML({ id: 'l2', type: 'link', url: 'not a url' }, 'c1');
  assert.ok(!odd.includes('<img'));
  assert.ok(odd.includes('href="#"'));
  assert.equal(blockHTML({ id: 'l3', type: 'link', url: '' }, 'c1'), '');
});

test('blockHTML image prefers the thumbnail and links to the full image', () => {
  const html = blockHTML(
    { id: 'i1', type: 'image', thumb_url: '/images/t.png', image_url: '/images/f.png', alt: 'a "b"' },
    'c1',
  );
  assert.ok(html.startsWith('<div class="block block-img">'));
  assert.ok(html.includes('<a href="/images/f.png">'));
  assert.ok(html.includes('<img class="photo" src="/images/t.png"'));
  assert.ok(html.includes('alt="a &quot;b&quot;"'));
  assert.ok(html.includes('data-rmblock="i1"'));

  const fullOnly = blockHTML({ id: 'i2', type: 'image', image_url: '/images/f.png' }, 'c1');
  assert.ok(fullOnly.includes('src="/images/f.png"'));
  assert.ok(fullOnly.includes('href="/images/f.png"'));
});

test('todoItemHTML carries the list/item ids on every hook', () => {
  const block = { id: 'l1', type: 'todo' };
  const html = todoItemHTML(block, { id: 'i1', content: 'Milk', checked: false }, 'c1');
  assert.equal(
    html,
    '<li class="todo" data-todolist="l1" data-todo="i1">' +
      '<input type="checkbox" data-todolist="l1" data-todotoggle="i1" aria-label="Toggle todo">' +
      '<span class="todo-text" data-todolist="l1" data-todo="i1" title="Click to edit">Milk</span>' +
      '<button class="rmblock" data-todolist="l1" data-rmtodo="i1" title="Remove todo" aria-label="Remove todo">&times;</button></li>',
  );
});

test('todoItemHTML marks checked rows and shows a placeholder when empty', () => {
  const block = { id: 'l1', type: 'todo' };
  const done = todoItemHTML(block, { id: 'i1', content: 'Milk', checked: true }, 'c1');
  assert.ok(done.startsWith('<li class="todo done" data-todolist="l1" data-todo="i1">'));
  assert.ok(done.includes(' checked aria-label="Toggle todo">'));

  const draft = todoItemHTML(block, { id: 'i2', content: '', checked: false }, 'c1');
  assert.ok(draft.includes('<span class="todo-text" data-todolist="l1" data-todo="i2" title="Click to edit"><span class="todo-empty">Todo…</span></span>'));
});

test('todoItemHTML escapes item text', () => {
  const html = todoItemHTML({ id: 'l1' }, { id: 'i1', content: '<b>x</b>', checked: false }, 'c1');
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(!html.includes('<b>x</b>'));
});

test('todoListHTML wraps items in one <ul> that is also the drag target', () => {
  const block = {
    id: 'l1',
    type: 'todo',
    items: [
      { id: 'i1', content: 'one', checked: false },
      { id: 'i2', content: 'two', checked: true },
    ],
  };
  const html = todoListHTML(block, 'c1');
  assert.equal(
    html,
    '<ul class="todo-list block" data-block="l1">' + bhandleHTML('c1', 'l1') +
      todoItemHTML(block, block.items[0], 'c1') + todoItemHTML(block, block.items[1], 'c1') + '</ul>',
  );
  assert.equal((html.match(/<li /g) || []).length, 2);
});

test('todoListHTML renders legacy single-todo blocks as a one-row list', () => {
  const html = todoListHTML({ id: 'old', type: 'todo', content: 'legacy', checked: true }, 'c1');
  assert.equal((html.match(/<li /g) || []).length, 1);
  assert.ok(html.includes('data-todo="old"'));
  assert.ok(html.includes('legacy'));
  // A block id means the drag handle is present.
  assert.ok(html.includes('data-bid="old"'));
});

test('blockHTML delegates todo blocks to the list renderer', () => {
  const b = { id: 'l1', type: 'todo', items: [{ id: 'i1', content: 'x', checked: false }] };
  assert.equal(blockHTML(b, 'c1'), todoListHTML(b, 'c1'));
});

test('blocksHTML concatenates every rendered block in order', () => {
  const card = {
    id: 'c1',
    blocks: [
      { id: 'n1', type: 'note', content: 'note' },
      { id: 'l1', type: 'todo', items: [{ id: 'i1', content: 'todo', checked: false }] },
      { id: 'skip', type: 'note', content: '' },
    ],
  };
  assert.equal(
    blocksHTML(card),
    blockHTML(card.blocks[0], 'c1') + blockHTML(card.blocks[1], 'c1') + blockHTML(card.blocks[2], 'c1'),
  );
  assert.equal(blocksHTML({ id: 'c2', blocks: [] }), '');
});

test('cardHTML renders the article plus the six card actions', () => {
  const card = { id: 'k1', blocks: [{ id: 'n1', type: 'note', content: 'hi' }] };
  const html = cardHTML(card);
  assert.ok(html.startsWith('<article class="card" draggable="true" tabindex="0" data-card="k1">'));
  assert.ok(html.includes('<div class="cardbar" role="toolbar" aria-label="Card actions">'));
  for (const act of ['addlink', 'addnote', 'addtodo', 'addimg', 'addimgurl', 'del']) {
    assert.ok(html.includes('data-act="' + act + '"'), 'missing card action ' + act);
  }
  assert.equal((html.match(/data-act="/g) || []).length, 6);
  assert.ok(html.includes('<strong>') === false);
  assert.ok(html.includes(blockHTML(card.blocks[0], 'k1')));
  assert.ok(html.endsWith('</article>'));
});

test('cardHTML renders no block markup for an empty card but keeps the toolbar', () => {
  const html = cardHTML({ id: 'k2', blocks: [] });
  assert.ok(html.includes('data-card="k2">'));
  assert.equal((html.match(/data-act="/g) || []).length, 6);
  assert.ok(html.includes('<svg'), 'inline icons are used, no image assets');
});

// ---- URL/favicon injection regressions --------------------------------
test('blockHTML never emits a quote-bearing favicon src', () => {
  const html = blockHTML({ id: 'l1', type: 'link', url: 'https://exa"mple.com/x' }, 'c1');
  assert.ok(!html.includes('<img'), 'favicon() refuses a quoted hostname');
  assert.ok(html.includes('href="https://exa&quot;mple.com/x"'));
  assert.ok(html.includes('<span class="u">exa&quot;mple.com</span>'));
  assert.ok(!html.includes('src="'));
});

test('blockHTML renders javascript:/data:/vbscript: links as a dead href', () => {
  const urls = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'java\tscript:alert(1)',
  ];
  urls.forEach((url) => {
    const html = blockHTML({ id: 'l1', type: 'link', url }, 'c1');
    assert.ok(html.includes('href="#"'), url);
    assert.ok(!html.includes('href="' + url), url);
    assert.ok(!html.includes('<img'), url);
  });
});

test('blockHTML keeps mailto: and tel: links', () => {
  assert.ok(blockHTML({ id: 'l1', type: 'link', url: 'mailto:a@b.example' }, 'c1')
    .includes('href="mailto:a@b.example"'));
  assert.ok(blockHTML({ id: 'l2', type: 'link', url: 'tel:+15551234' }, 'c1')
    .includes('href="tel:+15551234"'));
});

test('blockHTML drops unsafe image targets but keeps http(s) and /images/', () => {
  const bad = blockHTML(
    { id: 'i1', type: 'image', thumb_url: 'javascript:alert(1)', image_url: 'data:image/png;base64,AAA' },
    'c1',
  );
  assert.ok(!bad.includes('src="'));
  assert.ok(bad.includes('href="#"'));

  ['//evil.example/x.png', '/other/x.png', 'vbscript:msgbox(1)', '/icons/x.ico'].forEach((url) => {
    const html = blockHTML({ id: 'i2', type: 'image', thumb_url: url }, 'c1');
    assert.ok(!html.includes('src="'), url);
    assert.ok(html.includes('href="#"'), url);
  });

  assert.ok(blockHTML({ id: 'i3', type: 'image', thumb_url: '/images/t.png' }, 'c1')
    .includes('src="/images/t.png"'));
  assert.ok(blockHTML({ id: 'i4', type: 'image', thumb_url: 'https://cdn.example/i.png' }, 'c1')
    .includes('src="https://cdn.example/i.png"'));
});

test('cardHTML escapes a quoted card id out of its attribute', () => {
  const html = cardHTML({ id: 'k"onmouseover="x', blocks: [] });
  assert.ok(html.includes('data-card="k&quot;onmouseover=&quot;x"'));
  assert.ok(!html.includes('k"onmouseover'));
});
