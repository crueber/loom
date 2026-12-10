/* Inline editing: notes, links, todos, and the keyboard/commit handlers. */
import { blockById, countTodoItems, esc, findCard, insertTodoAfter, removeTodoItem, saveCache, todoLoc, todoOrdinal } from 'loom/data';
import { boardEl } from 'loom/dom';
import { closeCreator } from 'loom/nav';
import { refreshCardDOM, render, syncCard } from 'loom/render';

export function startEdit(el, selectAll) {
  if (!el || el.isContentEditable) return;
  el.contentEditable = 'true';
  el.classList.add('editing');
  el.focus();
  try {
    var range = document.createRange();
    range.selectNodeContents(el);
    if (!selectAll) range.collapse(false);
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch (e) {}
}


export function editNoteRaw(noteEl, blk, selectAll) {
  if (noteEl && blk && typeof blk.content === 'string') {
    noteEl.textContent = blk.content;
  }
  startEdit(noteEl, selectAll);
}


export function editLinkTitle(titleEl, blk) {
  if (titleEl) {
    titleEl.textContent = (blk && blk.title) || (blk && blk.url) || '';
  }
  startEdit(titleEl, true);
}


export function autofillLinkTitle(cardId, url) {
  var ctrl = null, timer = null;
  try {
    if (window.AbortController) {
      ctrl = new AbortController();
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 5000);
    }
  } catch (e) {}
  function stop() { if (timer) { clearTimeout(timer); timer = null; } }
  fetch('/api/linkmeta?url=' + encodeURIComponent(url), ctrl ? { signal: ctrl.signal } : undefined)
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (meta) {
      stop();
      var title = meta && meta.title ? String(meta.title).trim() : '';
      if (!title) return;
      var card = findCard(cardId);
      if (!card) return;
      var blk = null;
      for (var i = card.blocks.length - 1; i >= 0; i--) {
        var b = card.blocks[i];
        if (b.type === 'link' && b.url === url) { blk = b; break; }
      }
      if (!blk || (blk.title || '') !== url) return;
      blk.title = title;
      saveCache();
      if (cardHasEditor(cardId)) return;
      refreshCardDOM(cardId);
      syncCard(card);
    })
    .catch(stop);
}


export function cardHasEditor(cardId) {
  var el = boardEl.querySelector('[data-card="' + cardId + '"]');
  var a = document.activeElement;
  if (!el || !a || !el.contains(a)) return false;
  return !!(a.isContentEditable || a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
}


export function commitLinkTitle(el) {
  var cardEl = el.closest && el.closest('[data-card]');
  if (!cardEl) return;
  var card = findCard(cardEl.dataset.card);
  if (!card) return;
  var text = (el.innerText || '').replace(/\s+/g, ' ').trim();
  var blk = blockById(card, el.dataset.linktitle);
  if (!blk || blk.type !== 'link') { refreshCardDOM(card.id); return; }
  if ((blk.title || '') === text) { refreshCardDOM(card.id); return; }
  blk.title = text;
  saveCache();
  refreshCardDOM(card.id);
  syncCard(card);
}


export function commitNote(el) {
  var cardEl = el.closest && el.closest('[data-card]');
  if (!cardEl) return;
  var card = findCard(cardEl.dataset.card);
  if (!card) return;
  var text = el.innerText.replace(/\n+$/, '');
  var blk = null;
  card.blocks.forEach(function (x) { if (x.id === (el.dataset.block || '') || (el.dataset.block === '' && !x.id)) blk = x; });
  if (!blk && el.dataset.block === '') {
    for (var i = card.blocks.length - 1; i >= 0; i--) {
      if (card.blocks[i].type === 'note' && !card.blocks[i].content) { blk = card.blocks[i]; break; }
    }
  }
  if (!blk) { refreshCardDOM(card.id); return; }
  if ((blk.content || '') === text) { refreshCardDOM(card.id); return; }
  blk.content = text;
  if (blk.type !== 'note' && text) blk.type = 'note';
  saveCache();
  refreshCardDOM(card.id);
  syncCard(card);
}


export function focusNote(cardId, blockId, selectAll) {
  var cardEl = boardEl.querySelector('[data-card="' + cardId + '"]');
  if (!cardEl) return;
  if (!blockId) {
    var dcard = findCard(cardId);
    var draft = null;
    if (dcard) {
      for (var di = dcard.blocks.length - 1; di >= 0; di--) {
        if (dcard.blocks[di].type === 'note' && !dcard.blocks[di].content) { draft = dcard.blocks[di]; break; }
      }
    }
    if (draft) {
      var ddiv = document.createElement('div');
      ddiv.className = 'block note editing';
      ddiv.dataset.block = draft.id || '';
      ddiv.title = 'Click to edit';
      ddiv.textContent = draft.content || '';
      var dbar = cardEl.querySelector('.cardbar');
      if (dbar) cardEl.insertBefore(ddiv, dbar);
      else cardEl.appendChild(ddiv);
      startEdit(ddiv, selectAll !== false);
      return;
    }
  }
  var target = blockId ? cardEl.querySelector('[data-block="' + blockId + '"]') : null;
  if (!target) {
    var notes = cardEl.querySelectorAll('.note');
    target = notes.length ? notes[notes.length - 1] : null;
  }
  if (!target) {
    var fcard = findCard(cardId);
    var fblk = (fcard && blockId) ? blockById(fcard, blockId) : null;
    if (!fblk && fcard) {
      for (var fi = fcard.blocks.length - 1; fi >= 0; fi--) {
        if (fcard.blocks[fi].type === 'note' && !fcard.blocks[fi].content) { fblk = fcard.blocks[fi]; break; }
      }
    }
    if (!fblk) { cardEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return; }
    var fdiv = document.createElement('div');
    fdiv.className = 'block note editing';
    fdiv.dataset.block = fblk.id || '';
    fdiv.title = 'Click to edit';
    fdiv.textContent = fblk.content || '';
    var fbar = cardEl.querySelector('.cardbar');
    if (fbar) cardEl.insertBefore(fdiv, fbar);
    else cardEl.appendChild(fdiv);
    startEdit(fdiv, selectAll !== false);
    return;
  }
  var c = findCard(cardId);
  editNoteRaw(target, c && blockById(c, target.dataset.block), selectAll !== false);
}


export function editTodoRaw(spanEl, item, selectAll) {
  if (spanEl) {
    spanEl.textContent = (item && typeof item.content === 'string') ? item.content : '';
  }
  startEdit(spanEl, selectAll);
}


export function commitTodo(el) {
  var cardEl = el.closest && el.closest('[data-card]');
  if (!cardEl) return;
  var card = findCard(cardEl.dataset.card);
  if (!card) return;
  var loc = todoLoc(card, el.dataset.todolist, el.dataset.todo);
  if (!loc || !loc.item) { refreshCardDOM(card.id); return; }
  var text = el.innerText.replace(/\n+$/, '');
  if (!text) {
    removeTodoItem(card, loc);
    saveCache();
    refreshCardDOM(card.id);
    syncCard(card);
    return;
  }
  if ((loc.item.content || '') === text) {
    try { el.textContent = text; } catch (e) {}
    return;
  }
  loc.item.content = text;
  saveCache();
  refreshCardDOM(card.id);
  syncCard(card);
}


export function focusTodoAt(cardId, ordinal, selectAll) {
  var cardEl = boardEl.querySelector('[data-card="' + cardId + '"]');
  if (!cardEl) return;
  var spans = cardEl.querySelectorAll('.todo-text');
  var target = spans.length ? spans[Math.max(0, Math.min(ordinal, spans.length - 1))] : null;
  if (!target) { cardEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return; }
  var c = findCard(cardId);
  var loc = c ? todoLoc(c, target.dataset.todolist, target.dataset.todo) : null;
  editTodoRaw(target, loc && loc.item, selectAll !== false);
}


export function askInCard(cardEl, label, placeholder) {
  closeCreator();
  return new Promise(function (resolve) {
    var box = document.createElement('div');
    box.className = 'composer';
    box.innerHTML = '<input type="text" placeholder="' + esc(placeholder || label) + '" aria-label="' + esc(label) + '">' +
      '<button data-ok>Add</button><button data-cancel aria-label="Cancel">✕</button>';
    cardEl.appendChild(box);
    var input = box.querySelector('input');
    input.focus();
    function done(val) { box.remove(); resolve(val); }
    box.querySelector('[data-ok]').addEventListener('click', function () { done(input.value.trim()); });
    box.querySelector('[data-cancel]').addEventListener('click', function () { done(null); });
    input.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') done(input.value.trim());
      else if (e.key === 'Escape') done(null);
    });
  });
}

export function insertNewline(t) {
  try {
    if (document.execCommand && document.execCommand('insertText', false, '\n')) return;
  } catch (e) {}
  try {
    var sel = window.getSelection();
    if (!sel.rangeCount) return;
    var range = sel.getRangeAt(0);
    range.deleteContents();
    var br = document.createTextNode('\n');
    range.insertNode(br);
    range.setStartAfter(br);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch (e) {}
}

document.addEventListener('keydown', function (e) {
  var t = e.target;
  if (!t || !t.isContentEditable) return;
  if (e.isComposing || e.keyCode === 229) return;
  if (t.classList && t.classList.contains('todo-text')) {
    if (e.key === 'Escape') { e.preventDefault(); t.dataset.cancel = '1'; t.blur(); return; }
    if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      insertNewline(t);
      return;
    }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      var cardElA = t.closest && t.closest('[data-card]');
      var cardA = cardElA && findCard(cardElA.dataset.card);
      if (!cardA) return;
      var ordA = todoOrdinal(cardA, t.dataset.todolist, t.dataset.todo);
      var totalA = countTodoItems(cardA);
      var nextA = e.key === 'ArrowUp' ? ordA - 1 : ordA + 1;
      if (nextA < 0 || nextA >= totalA) return;
      commitTodo(t);
      focusTodoAt(cardA.id, nextA, false);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      var cardElE = t.closest && t.closest('[data-card]');
      var cardE = cardElE && findCard(cardElE.dataset.card);
      if (!cardE) { t.blur(); return; }
      var locE = todoLoc(cardE, t.dataset.todolist, t.dataset.todo);
      if (!locE || !locE.item) { refreshCardDOM(cardE.id); try { t.blur(); } catch (e0) {} return; }
      var textE = t.innerText.replace(/\n+$/, '');
      if (!textE) {
        if (!locE.item.content) removeTodoItem(cardE, locE);
        saveCache(); refreshCardDOM(cardE.id); syncCard(cardE);
        try { t.blur(); } catch (e1) {}
        return;
      }
      locE.item.content = textE;
      var ordE = todoOrdinal(cardE, locE.block.id, locE.item.id);
      insertTodoAfter(locE);
      cardE.blocks.forEach(function (b, i) { b.position = i; });
      saveCache(); refreshCardDOM(cardE.id); syncCard(cardE);
      focusTodoAt(cardE.id, ordE + 1, true);
      return;
    }
    return;
  }
  // Escape sets a cancel flag: focusout restores from the model.
  if (e.key === 'Escape') {
    e.preventDefault();
    t.dataset.cancel = '1';
    t.blur();
  }
  else if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    insertNewline(t);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    t.blur();
  }
});
