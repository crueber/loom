/* Pure HTML string builders. No DOM access (Node-testable). */
import { esc, favicon, host, md, safeImgURL, safeLinkURL, todoItemsOf } from 'loom/data';

// One sink for every dynamic attribute value: escape quotes/angles so a
// hostile id or hostname cannot break out of its attribute.
function A(k, v) { return ' ' + k + '="' + esc(v) + '"'; }

// Round 5 item 2: block drag handle — the ONLY block-drag zone
// (card body drags the card, empty lane pans). Rendered only for
// server-persisted blocks (non-empty id) so drag state always keys
// on a real block id.
export function bhandleHTML(cardId, blockId) {
  if (!blockId) return '';
  return '<span class="bhandle" draggable="true"' + A('data-bcard', cardId) +
    A('data-bid', blockId) + ' title="Drag to move">⠿</span>';
}


export function blockHTML(b, cardId) {
  // One todo block = one checklist <ul>; see todoListHTML below.
  if (b.type === 'todo') {
    return todoListHTML(b, cardId);
  }
  if (b.type === 'link' && b.url) {
    var fav = favicon(b.url);
    var letter = (host(b.url).charAt(0) || '?').toUpperCase();
    var bid = b.id || '';
    // Item 7: small remove affordance on link blocks, persisted via card PATCH.
    // Link titles edit via the pencil (title span becomes editable).
    return '<div class="block block-link">' + bhandleHTML(cardId, b.id) +
      '<a class="link"' + A('href', safeLinkURL(b.url)) + '>' +
      (fav ? '<img' + A('src', fav) + ' alt="" loading="lazy" width="22" height="22"' +
        A('data-letter', letter) + '>' : '') +
      '<span><span class="t linktitle"' + A('data-linktitle', bid) + '>' +
      esc(b.title || b.url) + '</span><br><span class="u">' + esc(host(b.url)) + '</span></span></a>' +
      '<button class="editblock"' + A('data-editlink', bid) + ' title="Edit link title" aria-label="Edit link title">' + ICONS.note + '</button>' +
      '<button class="rmblock"' + A('data-rmblock', bid) + ' title="Remove link" aria-label="Remove link">&times;</button></div>';
  }
  if (b.type === 'image' && (b.thumb_url || b.image_url)) {
    var src = safeImgURL(b.thumb_url || b.image_url);
    var full = safeImgURL(b.image_url || b.thumb_url) || '#';
    var bid2 = b.id || '';
    // Item 7: small remove affordance on image blocks, persisted via card PATCH.
    // An unsafe target renders no src/href rather than the raw value.
    return '<div class="block block-img">' + bhandleHTML(cardId, b.id) + '<a' + A('href', full) + '>' +
      (src ? '<img class="photo"' + A('src', src) + A('alt', b.alt || '') +
        ' loading="lazy" decoding="async">' : '') +
      '</a><button class="rmblock"' + A('data-rmblock', bid2) + ' title="Remove image" aria-label="Remove image">&times;</button></div>';
  }
  // Empty notes render nothing (no placeholder affordance).
  if (b.type === 'note' || b.content) {
    if (!b.content) {
      return '';
    }
    var nb = b.id || '';
    // OSS-184: text blocks get the same × remove affordance as
    // link/image blocks, persisted via card PATCH.
    return '<div class="block note block-note"' + A('data-block', nb) + ' title="Click to edit">' +
      bhandleHTML(cardId, b.id) + md(b.content) +
      '<button class="rmblock"' + A('data-rmblock', nb) + ' title="Remove text" aria-label="Remove text">&times;</button></div>';
  }
  return '';
}


// Todo-list blocks: one block holds the whole checklist via its items
// array and renders as one <ul>. The checkbox toggles checked via card
// PATCH without entering edit mode; the text span edits inline. The <ul>
// itself carries .block + data-block so block drag-drop targets the list.
export function todoItemHTML(block, it, cardId) {
  void cardId;
  var label = it.content ? esc(it.content) : '<span class="todo-empty">Todo…</span>';
  var bid = block.id || '', iid = it.id || '';
  var tl = A('data-todolist', bid);
  return '<li class="todo' + (it.checked ? ' done' : '') + '"' + tl + A('data-todo', iid) + '>' +
    '<input type="checkbox"' + tl + A('data-todotoggle', iid) + (it.checked ? ' checked' : '') + ' aria-label="Toggle todo">' +
    '<span class="todo-text"' + tl + A('data-todo', iid) + ' title="Click to edit">' + label + '</span>' +
    '<button class="rmblock"' + tl + A('data-rmtodo', iid) + ' title="Remove todo" aria-label="Remove todo">&times;</button></li>';
}


export function todoListHTML(b, cardId) {
  return '<ul class="todo-list block"' + A('data-block', b.id || '') + '>' + bhandleHTML(cardId, b.id) +
    todoItemsOf(b).map(function (it) { return todoItemHTML(b, it, cardId); }).join('') + '</ul>';
}


// Each todo block renders its own <ul> checklist; no cross-block
// grouping (one block = one list; a second list needs + todo).
export function blocksHTML(card) {
  return card.blocks.map(function (b) { return blockHTML(b, card.id); }).join('');
}


export function cardHTML(card) {
  // A card with zero blocks (or blocks rendering to '') renders no
  // placeholder UI. Empty notes are created + focused via the toolbar.
  var inner = blocksHTML(card) || '';
  // Item 2: floating overlay toolbar (CSS absolute, no layout shift),
  // revealed on hover / focus-within / first tap (.showbar). Item 5:
  // Iconify-style inline SVG icons. Item 6: delete X far right with
  // red hover + title/aria-label. Item 10 handled in column lane below.
  return '<article class="card" draggable="true" tabindex="0"' + A('data-card', card.id) + '>' + inner +
    '<div class="cardbar" role="toolbar" aria-label="Card actions">' +
    '<button data-act="addlink" title="Add link" aria-label="Add link">' + ICONS.link + '</button>' +
    '<button data-act="addnote" title="Add note" aria-label="Add note">' + ICONS.note + '</button>' +
    '<button data-act="addtodo" title="Add todo" aria-label="Add todo">' + ICONS.todo + '</button>' +
    '<button data-act="addimg" title="Upload image" aria-label="Upload image">' + ICONS.img + '</button>' +
    '<button data-act="addimgurl" title="Add image URL" aria-label="Add image URL">' + ICONS.globe + '</button>' +
    '<button data-act="del" class="del" title="Delete card" aria-label="Delete card">' + ICONS.del + '</button></div></article>';
}

// Inline Iconify-style icons (item 5): hand-picked 16px outline SVGs in
// the spirit of the Iconify "link" sets (tabler/mdi lineage), inlined so
// there is no new runtime dep and the gzip budget holds. The + affordance
// for new card/board stays a text label (items 9/10) and is untouched.
export const ICONS = {
  link: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  note: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  img: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/></svg>',
  globe: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  del: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  todo: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="m9 12 2 2 4-4"/></svg>'
};
