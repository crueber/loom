/* Board-wide delegated interactions and global dismiss/commit handlers. */
import { api, blockById, cardIsEmpty, countTodoItems, curTree, findCard, findCol, normalizeLinkURL, pushOrReplace, removeTodoItem, saveCache, tmpId, todoLoc } from 'loom/data';
import { confirmDialog, safeImageURL, showError, toast } from 'loom/dialogs';
import { saveCard } from 'loom/dnd';
import { boardEl, boardsEl } from 'loom/dom';
import { askInCard, autofillLinkTitle, commitLinkTitle, commitNote, commitTodo, editLinkTitle, editNoteRaw, editTodoRaw, focusNote, focusTodoAt } from 'loom/editing';
import { todoListHTML } from 'loom/html';
import { closeColPop, foldColumn, openColMenu } from 'loom/layout';
import { closeNav, navOpen, openCreator, openInlineColForm, renameBoard, revalidate } from 'loom/nav';
import { refreshCardDOM, removeCardDOM, render, rendering, syncCard } from 'loom/render';
import { state, ui } from 'loom/state';

function focusEl(el) { if (el && el.focus) { try { el.focus(); } catch (e) {} } }
function focusCard(id) { focusEl(boardEl.querySelector('[data-card="' + id + '"]')); }

// Runtime a11y for markup owned by html/render: block handles and column
// titles become focusable controls without touching those modules. The
// title (not the h2) is the control so the nested ▾ menu button stays a
// real button for assistive tech.
function enhanceA11y() {
  boardEl.querySelectorAll('.bhandle:not([tabindex])').forEach(function (h) {
    h.tabIndex = 0;
    h.setAttribute('role', 'button');
    h.setAttribute('aria-label', 'Move block');
    h.title = 'Drag, or press Alt+Arrow keys to move';
  });
  boardEl.querySelectorAll('[data-coltitle]:not([tabindex])').forEach(function (t) {
    var h = t.closest('[data-colhead]');
    var col = h && findCol(h.dataset.colhead);
    t.tabIndex = 0;
    t.setAttribute('role', 'button');
    t.setAttribute('aria-expanded', col && col.collapsed ? 'false' : 'true');
  });
  boardEl.querySelectorAll('[data-colmenu]:not([aria-expanded])').forEach(function (b) { b.setAttribute('aria-expanded', 'false'); });
}
new MutationObserver(enhanceA11y).observe(boardEl, { childList: true, subtree: true });
enhanceA11y();

boardEl.addEventListener('click', function (e) {
  var t = e.target;
  if (ui.panMovedAt && Date.now() - ui.panMovedAt < 350) return;
  if (t.closest && t.closest('.bhandle')) return;
  if (t.closest && t.closest('[data-login]')) { window.location.href = '/api/auth/login'; return; }
  if (t.closest && t.closest('[data-newboard]')) { openCreator('board'); return; }
  if (t.closest && t.closest('[data-newcol]')) { openInlineColForm(); return; }
  var cmBtn = t.closest && t.closest('[data-colmenu]');
  if (cmBtn) {
    if (e.stopPropagation) e.stopPropagation();
    openColMenu(cmBtn);
    return;
  }
  var head = t.closest && t.closest('[data-colhead]');
  if (head && !(t.closest && t.closest('[data-resize]')) && !(t.isContentEditable)) {
    var hCol = findCol(head.dataset.colhead);
    if (hCol) {
      foldColumn(head.dataset.colhead, !hCol.collapsed);
      return;
    }
  }
  var collapsedSec = t.closest && t.closest('section.column.collapsed');
  if (collapsedSec) {
    foldColumn(collapsedSec.dataset.col, false);
    return;
  }
  if (t.dataset && t.dataset.add) {
    var addCol = t.dataset.add;
    api('POST', '/api/columns/' + addCol + '/cards', { blocks: [{ type: 'note', content: '' }] })
      .then(function (card) {
        var tree2 = curTree();
        if (!tree2) return;
        tree2.cards[addCol] = (tree2.cards[addCol] || []).concat([card]);
        saveCache(); render();
        focusNote(card.id, (card.blocks[0] && card.blocks[0].id) || '', true);
      }).catch(function () { showError('Could not add card', 'The card was not created.'); });
    return;
  }
  var rmt = t.closest && t.closest('[data-rmtodo]');
  if (rmt) {
    var cardElM = rmt.closest('[data-card]');
    var cardM = cardElM && findCard(cardElM.dataset.card);
    if (cardM) {
      var locM = todoLoc(cardM, rmt.dataset.todolist, rmt.dataset.rmtodo);
      if (locM && locM.item) {
        var rmItems = locM.block.items.slice();
        var rmBlock = locM.block, rmBlockIdx = locM.index;
        removeTodoItem(cardM, locM);
        saveCache();
        refreshCardDOM(cardM.id);
        saveCard(cardM, 'Could not remove todo').then(function () { focusCard(cardM.id); });
        toast('Removed todo.', 'Undo', function () {
          rmBlock.items = rmItems;
          if (cardM.blocks.indexOf(rmBlock) < 0) cardM.blocks.splice(rmBlockIdx, 0, rmBlock);
          cardM.blocks.forEach(function (b, i) { b.position = i; });
          saveCache();
          refreshCardDOM(cardM.id);
          saveCard(cardM, 'Could not restore todo').then(function () { focusCard(cardM.id); });
        });
      }
    }
    return;
  }
  var elb = t.closest && t.closest('[data-editlink]');
  if (elb) {
    var cardElL = elb.closest && elb.closest('[data-card]');
    var cardL = cardElL && findCard(cardElL.dataset.card);
    if (cardL) {
      var blkL = blockById(cardL, elb.dataset.editlink);
      var titleEl = cardElL.querySelector('[data-linktitle="' + elb.dataset.editlink + '"]');
      if (blkL && titleEl) editLinkTitle(titleEl, blkL);
    }
    return;
  }
  // Reversible delete: Undo is announced via the toast's aria-live region.
  var rm = t.closest && t.closest('[data-rmblock]');
  if (rm) {
    var cardElR = rm.closest('[data-card]');
    var cardR = cardElR && findCard(cardElR.dataset.card);
    var rmBid = rm.dataset.rmblock || '';
    if (cardR) {
      var rmIdx = -1;
      cardR.blocks.forEach(function (b, i) { if ((b.id || '') === rmBid) rmIdx = i; });
      if (rmIdx >= 0) {
        var rmBlk = cardR.blocks.splice(rmIdx, 1)[0];
        cardR.blocks.forEach(function (b, i) { b.position = i; });
        saveCache();
        refreshCardDOM(cardR.id);
        saveCard(cardR, 'Could not remove block').then(function () { focusCard(cardR.id); });
        var rmKind = rmBlk.type === 'todo' ? 'checklist' : rmBlk.type === 'image' ? 'image' : rmBlk.type === 'link' ? 'link' : 'text';
        toast('Removed ' + rmKind + '.', 'Undo', function () {
          cardR.blocks.splice(rmIdx, 0, rmBlk);
          cardR.blocks.forEach(function (b, i) { b.position = i; });
          saveCache();
          refreshCardDOM(cardR.id);
          saveCard(cardR, 'Could not restore block').then(function () { focusCard(cardR.id); });
        });
      }
    }
    return;
  }
  var note = t.closest && t.closest('.note[data-block]');
  if (note && !note.isContentEditable && !(t.tagName === 'A')) {
    var cardEl0 = note.closest('[data-card]');
    var card0 = cardEl0 && findCard(cardEl0.dataset.card);
    if (card0) {
      if (note.dataset.block === '' && !card0.blocks.length) {
        card0.blocks.push({ id: '', type: 'note', content: '', position: 0 });
        saveCache(); render();
        focusNote(card0.id, '', true);
      } else {
        editNoteRaw(note, blockById(card0, note.dataset.block), false);
      }
    }
    return;
  }
  var todo = t.closest && t.closest('.todo-text[data-todo]');
  if (todo && !todo.isContentEditable) {
    var cardElT = todo.closest('[data-card]');
    var cardT = cardElT && findCard(cardElT.dataset.card);
    if (cardT) {
      var locT = todoLoc(cardT, todo.dataset.todolist, todo.dataset.todo);
      if (locT && locT.item) editTodoRaw(todo, locT.item, false);
      else render();
    }
    return;
  }
  var cardTap = t.closest && t.closest('[data-card]');
  if (cardTap && !cardTap.classList.contains('showbar') &&
      window.matchMedia && matchMedia('(hover: none)').matches &&
      !(t.closest && (t.closest('[data-act]') || t.closest('a') || t.closest('button') || (t.isContentEditable)))) {
    cardTap.classList.add('showbar');
    return;
  }
  var bar = t.closest && t.closest('[data-act]');
  if (!bar) return;
  var cardEl = t.closest('[data-card]');
  var card = cardEl && findCard(cardEl.dataset.card);
  if (!card) return;
  var act = bar.dataset.act;
  if (act === 'del') {
    var doDeleteCard = function () {
      var prevCard = cardEl.previousElementSibling;
      while (prevCard && !(prevCard.matches && prevCard.matches('[data-card]'))) prevCard = prevCard.previousElementSibling;
      var lane = cardEl.closest('[data-cards]');
      var colHead = boardEl.querySelector('[data-coltitle="' + (lane ? lane.dataset.cards : '') + '"]');
      Object.keys(curTree().cards).forEach(function (k) {
        curTree().cards[k] = curTree().cards[k].filter(function (c) { return c.id !== card.id; });
      });
      saveCache();
      if (!removeCardDOM(card.id)) render();
      focusEl(prevCard && prevCard.isConnected ? prevCard : colHead);
      api('DELETE', '/api/cards/' + card.id).catch(function () {
        showError('Delete failed', 'The card was restored.');
        revalidate();
      });
    };
    if (cardIsEmpty(card)) { doDeleteCard(); return; }
    confirmDialog({ title: 'Delete card?', body: '<p>Delete this card and its blocks? This cannot be undone.</p>', confirmLabel: 'Delete card', danger: true }).then(function (ok) {
      if (!ok) return;
      doDeleteCard();
    });
  } else if (act === 'addlink') {
    askInCard(cardEl, 'Link URL', 'Paste link URL or host…').then(function (raw) {
      var url = normalizeLinkURL(raw);
      if (!url) return;
      var blk = { id: '', type: 'link', url: url, title: url, position: card.blocks.length };
      pushOrReplace(card, blk);
      var synced = syncCard(card);
      render();
      if (synced && synced.then) synced.then(function () { autofillLinkTitle(card.id, url); });
      else autofillLinkTitle(card.id, url);
    });
  } else if (act === 'addnote') {
    card.blocks.push({ id: tmpId(), type: 'note', content: '', position: card.blocks.length });
    saveCache();
    focusNote(card.id, '', true);
  } else if (act === 'addtodo') {
    var nb = { id: tmpId(), type: 'todo', position: card.blocks.length, items: [{ id: tmpId(), content: '', checked: false }] };
    card.blocks.push(nb);
    saveCache();
    (function () {
      var cel = boardEl.querySelector('[data-card="' + card.id + '"]');
      if (!cel) { render(); return; }
      var tmp = document.createElement('div');
      tmp.innerHTML = todoListHTML(nb, card.id);
      var bar = cel.querySelector('.cardbar');
      while (tmp.firstChild) cel.insertBefore(tmp.firstChild, bar);
    })();
    focusTodoAt(card.id, countTodoItems(card) - 1, true);
  } else if (act === 'addimg') {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/jpeg,image/png,image/gif';
    input.onchange = function () {
      if (!input.files.length) return;
      var fd = new FormData();
      fd.append('file', input.files[0]);
      fetch('/api/images', { method: 'POST', body: fd }).then(function (r) {
        if (!r.ok) throw new Error('upload failed');
        return r.json();
      }).then(function (up) {
        pushOrReplace(card, { id: '', type: 'image', image_url: up.url, thumb_url: up.thumb_url, position: card.blocks.length });
        syncCard(card); render();
      }).catch(function () { showError('Image upload failed', 'Only jpeg/png/gif images, max 12MB.'); });
    };
    input.click();
  } else if (act === 'addimgurl') {
    askInCard(cardEl, 'Image URL', 'Paste image URL…').then(function (src) {
      if (!src) return;
      var img = safeImageURL(src);
      if (!img) { toast('Image URL must start with http://, https:// or /images/.'); return; }
      pushOrReplace(card, { id: '', type: 'image', image_url: img, position: card.blocks.length });
      syncCard(card); render();
    });
  }
});


boardEl.addEventListener('change', function (e) {
  var t = e.target;
  if (!t || !t.dataset || t.dataset.todotoggle === undefined) return;
  var cardEl = t.closest && t.closest('[data-card]');
  var card = cardEl && findCard(cardEl.dataset.card);
  if (!card) return;
  var loc = todoLoc(card, t.dataset.todolist, t.dataset.todotoggle);
  if (!loc || !loc.item || !!loc.item.checked === t.checked) return;
  if (!(loc.item.content && String(loc.item.content).trim())) {
    try { t.checked = !!loc.item.checked; } catch (e) {}
    removeTodoItem(card, loc);
    saveCache();
    refreshCardDOM(card.id);
    syncCard(card);
    return;
  }
  loc.item.checked = t.checked;
  syncCard(card);
});

document.addEventListener('keydown', function (e) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') { closeColPop(); if (ui.boardMenuOpen) { ui.boardMenuOpen = false; render(); } if (navOpen()) { closeNav(); } }
}, true);

boardsEl.addEventListener('click', function (e) {
  if (!(e.target.closest && e.target.closest('[data-board]'))) return;
  var tries = 4;
  function settle() {
    var active = boardsEl.querySelector('[data-board].active');
    var a = document.activeElement;
    if (active && (!a || a === document.body || a.isConnected === false)) focusEl(active);
    if (tries--) setTimeout(settle, 150);
  }
  setTimeout(settle, 0);
});


document.addEventListener('focusout', function (e) {
  var t = e.target;
  if (!t || !t.isContentEditable) return;
  if (rendering) return;
  if (!t.isConnected) return;
  t.contentEditable = 'false';
  t.classList.remove('editing');
  try { window.getSelection().removeAllRanges(); } catch (err) {}
  // Escape cancels: restore from the model, never commit keystrokes.
  if (t.dataset.cancel) {
    delete t.dataset.cancel;
    var cEl = t.closest && t.closest('[data-card]');
    var cCard = cEl && findCard(cEl.dataset.card);
    if (t.classList && t.classList.contains('todo-text')) {
      if (cCard) {
        var locC = todoLoc(cCard, t.dataset.todolist, t.dataset.todo);
        if (locC && locC.item && !locC.item.content) {
          removeTodoItem(cCard, locC);
          saveCache(); syncCard(cCard);
          return;
        }
        if (locC && locC.item) { try { t.textContent = locC.item.content || ''; } catch (e) {} return; }
      }
      render();
      return;
    }
    if (cCard && t.classList && (t.classList.contains('note') || t.classList.contains('linktitle'))) { refreshCardDOM(cCard.id); return; }
    var cancelCol = t.dataset.coltitle;
    var cancelBoard = t.dataset.boardrename;
    delete t.dataset.boardrename;
    render();
    if (cancelCol) focusEl(boardEl.querySelector('[data-coltitle="' + cancelCol + '"]'));
    else if (cancelBoard) focusEl(boardsEl.querySelector('[data-board].active'));
    return;
  }
  if (t.dataset && t.dataset.boardrename) {
    var bid = t.dataset.boardrename;
    delete t.dataset.boardrename;
    renameBoard(bid, t.innerText.trim());
    focusEl(boardsEl.querySelector('[data-board].active'));
    return;
  }
  if (t.dataset && t.dataset.coltitle) {
    var col = findCol(t.dataset.coltitle);
    if (!col) return;
    var ct = t.innerText.trim();
    if (!ct || ct === col.title) { render(); focusEl(boardEl.querySelector('[data-coltitle="' + col.id + '"]')); return; }
    col.title = ct;
    saveCache(); render();
    focusEl(boardEl.querySelector('[data-coltitle="' + col.id + '"]'));
    api('PATCH', '/api/columns/' + col.id, col).catch(function () {
      showError('Rename failed', 'The column name was not saved.');
      revalidate();
    });
    return;
  }
  if (t.classList && t.classList.contains('note')) commitNote(t);
  if (t.classList && t.classList.contains('linktitle')) commitLinkTitle(t);
  if (t.classList && t.classList.contains('todo-text')) commitTodo(t);
});
