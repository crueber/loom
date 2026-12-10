/* HTML5 drag-and-drop: cards, columns, blocks, and navbar copy/move. */
import { api, curTree, esc, findCard, findCol, freshBlocks, saveCache, sortedCardsOf, sortedColsOf } from 'loom/data';
import { closeDialog, dlgErr, openDialog, showError } from 'loom/dialogs';
import { boardEl, boardsEl } from 'loom/dom';
import { revalidate } from 'loom/nav';
import { refreshCardDOM, render, syncCard } from 'loom/render';
import { state } from 'loom/state';

export function saveCard(card, errTitle) {
  saveCache();
  return api('PATCH', '/api/cards/' + card.id, card).then(function (fresh) {
    Object.assign(card, fresh);
    saveCache();
    refreshCardDOM(card.id);
  }).catch(function () {
    showError(errTitle || 'Save failed', 'The server rejected the change; the board was refreshed.');
    return revalidate();
  });
}

function focusEl(el) { if (el && el.focus) { try { el.focus(); } catch (e) {} } }
function focusCard(id) { focusEl(boardEl.querySelector('[data-card="' + id + '"]')); }
function focusBlock(cardId, blockId) {
  focusEl(boardEl.querySelector('[data-card="' + cardId + '"] .bhandle[data-bid="' + blockId + '"]'));
}

var dragCard = null, dragCol = null, dragBlock = null;

document.addEventListener('dragstart', function (e) {
  var bh = e.target && e.target.closest ? e.target.closest('.bhandle') : null;
  if (!bh && e.clientX !== undefined && isFinite(e.clientX) && isFinite(e.clientY)) {
    try {
      var hit = document.elementFromPoint(e.clientX, e.clientY);
      bh = hit && hit.closest ? hit.closest('.bhandle') : null;
    } catch (err2) { bh = null; }
  }
  if (bh && bh.dataset.bid) {
    dragBlock = { card: bh.dataset.bcard, block: bh.dataset.bid };
    try { e.dataTransfer.setData('text/plain', 'block:' + dragBlock.card + ':' + dragBlock.block); e.dataTransfer.effectAllowed = 'move'; } catch (err) {}
    return;
  }
  var cardEl = e.target && e.target.closest ? e.target.closest('[data-card]') : null;
  if (cardEl && !dragCol) {
    if (e.target.isContentEditable) { e.preventDefault(); return; }
    dragCard = cardEl.dataset.card;
    try { e.dataTransfer.setData('text/plain', 'card:' + dragCard); e.dataTransfer.effectAllowed = 'move'; } catch (err) {}
    return;
  }
  var colHead = e.target && e.target.closest ? e.target.closest('h2') : null;
  var colSec = e.target && e.target.closest ? e.target.closest('[data-coldrag]') : null;
  if (colHead && colSec && colHead.closest('[data-coldrag]') === colSec) {
    if (e.target.isContentEditable || (e.target.closest && e.target.closest('button,input,label'))) return;
    dragCol = colSec.dataset.coldrag;
    try { e.dataTransfer.setData('text/plain', 'col:' + dragCol); e.dataTransfer.effectAllowed = 'move'; } catch (err) {}
    return;
  }
  if (colSec && !cardEl && !bh) { try { e.preventDefault(); } catch (err) {} }
});

document.addEventListener('dragend', function () { dragCard = null; dragCol = null; dragBlock = null; clearDropHints(); });

export function clearDropHints() {
  boardEl.querySelectorAll('.drop-hint,.drop-before,.drop-col-before,.drop-col-after,.drop-bbefore,.drop-bafter,.drop-bhint').forEach(function (el) {
    el.classList.remove('drop-hint', 'drop-before', 'drop-col-before', 'drop-col-after', 'drop-bbefore', 'drop-bafter', 'drop-bhint');
  });
}

boardEl.addEventListener('dragover', function (e) {
  if (!dragCard && !dragCol && !dragBlock) return;
  e.preventDefault();
  try { e.dataTransfer.dropEffect = 'move'; } catch (err) {}
  clearDropHints();
  if (dragBlock) {
    var cEl = e.target && e.target.closest ? e.target.closest('[data-card]') : null;
    var blkEl = e.target && e.target.closest ? e.target.closest('.block') : null;
    var tBid = null;
    if (blkEl) {
      var hh = blkEl.querySelector('.bhandle');
      tBid = (hh && hh.dataset.bid) || (blkEl.dataset && blkEl.dataset.block) || null;
    }
    if (blkEl && tBid && !(cEl && cEl.dataset.card === dragBlock.card && tBid === dragBlock.block)) {
      var rr = blkEl.getBoundingClientRect();
      blkEl.classList.add((e.clientY - rr.top) < rr.height / 2 ? 'drop-bbefore' : 'drop-bafter');
    }
    if (cEl) cEl.classList.add('drop-bhint');
    return;
  }
  if (dragCard) {
    var onCard = e.target && e.target.closest ? e.target.closest('[data-card]') : null;
    var lane = e.target && e.target.closest ? e.target.closest('[data-cards]') : null;
    if (onCard && onCard.dataset.card !== dragCard) onCard.classList.add('drop-before');
    if (lane) lane.classList.add('drop-hint');
    else {
      var sec = e.target && e.target.closest ? e.target.closest('[data-col]') : null;
      if (sec) {
        var l = sec.querySelector('[data-cards]');
        if (l) l.classList.add('drop-hint');
      }
    }
  } else if (dragCol) {
    var over = e.target && e.target.closest ? e.target.closest('[data-coldrag]') : null;
    if (over && over.dataset.coldrag !== dragCol) {
      var r = over.getBoundingClientRect();
      var after = (e.clientX - r.left) > r.width / 2;
      over.classList.add(after ? 'drop-col-after' : 'drop-col-before');
    }
  }
});

boardEl.addEventListener('dragleave', function (e) {
  if (!e.relatedTarget || !(e.relatedTarget instanceof Node) || !boardEl.contains(e.relatedTarget)) clearDropHints();
});

boardEl.addEventListener('drop', function (e) {
  clearDropHints();
  if (dragBlock) {
    e.preventDefault();
    var src = findCard(dragBlock.card);
    var dstEl = e.target && e.target.closest ? e.target.closest('[data-card]') : null;
    var dst = dstEl ? findCard(dstEl.dataset.card) : null;
    if (!src || !dst) { dragBlock = null; return; }
    var from = -1, bi;
    for (bi = 0; bi < src.blocks.length; bi++) {
      if ((src.blocks[bi].id || '') === dragBlock.block) { from = bi; break; }
    }
    if (from < 0) { dragBlock = null; return; }
    var bT = e.target && e.target.closest ? e.target.closest('.block') : null;
    var hIn = bT ? bT.querySelector('.bhandle') : null;
    var hBid = (hIn && hIn.dataset.bid) || (bT && bT.dataset && bT.dataset.block) || null;
    if (bT && hBid === dragBlock.block) { dragBlock = null; return; }
    var to = dst.blocks.length, bj;
    if (bT && hBid) {
      var tr = bT.getBoundingClientRect();
      var beforeT = (e.clientY - tr.top) < tr.height / 2;
      for (bj = 0; bj < dst.blocks.length; bj++) {
        if ((dst.blocks[bj].id || '') === hBid) { to = bj + (beforeT ? 0 : 1); break; }
      }
    }
    var mvb = src.blocks.splice(from, 1)[0];
    if (src === dst) {
      if (to === from || to === from + 1) { src.blocks.splice(from, 0, mvb); dragBlock = null; return; }
      if (to > from) to--;
    }
    if (to < 0 || to > dst.blocks.length) to = dst.blocks.length;
    dst.blocks.splice(to, 0, mvb);
    src.blocks.forEach(function (b, i) { b.position = i; });
    if (src !== dst) dst.blocks.forEach(function (b, i) { b.position = i; });
    if (src !== dst) {
      syncCard(src).then(function () { syncCard(dst); });
    } else {
      syncCard(dst);
    }
    render();
    dragBlock = null;
    return;
  }
  if (dragCol) {
    e.preventDefault();
    var over = e.target && e.target.closest ? e.target.closest('[data-coldrag]') : null;
    var tree = curTree();
    if (!tree || !over || over.dataset.coldrag === dragCol) { dragCol = null; return; }
    var ids = tree.columns.map(function (c) { return c.id; });
    var from = ids.indexOf(dragCol);
    var to = ids.indexOf(over.dataset.coldrag);
    if (from < 0 || to < 0) { dragCol = null; return; }
    var moved = tree.columns.splice(from, 1)[0];
    tree.columns.splice(to, 0, moved);
    tree.columns.forEach(function (c, i) { c.position = i; });
    saveCache(); render();
    Promise.all(tree.columns.map(function (c) {
      return api('PATCH', '/api/columns/' + c.id, c).catch(function () {
        throw new Error('column ' + c.id);
      });
    })).catch(function () {
      showError('Reorder failed', 'The column order was not saved.');
      revalidate();
    });
    dragCol = null;
    return;
  }
  if (dragCard) {
    e.preventDefault();
    var lane = e.target && e.target.closest ? e.target.closest('[data-cards]') : null;
    var onCard = e.target && e.target.closest ? e.target.closest('[data-card]') : null;
    var toCol = lane ? lane.dataset.cards : (onCard ? (onCard.closest('[data-cards]') || {}).dataset.cards : null);
    if (!toCol) {
      var sec = e.target && e.target.closest ? e.target.closest('[data-col]') : null;
      if (sec) toCol = sec.dataset.col;
    }
    if (!toCol) { dragCard = null; return; }
    var tree2 = curTree();
    var cards = (tree2.cards[toCol] || []).filter(function (c) { return c.id !== dragCard; });
    var pos = cards.length;
    if (onCard && onCard.dataset.card !== dragCard) {
      for (var i = 0; i < cards.length; i++) if (cards[i].id === onCard.dataset.card) { pos = i; break; }
    }
    var moving = findCard(dragCard);
    var fromCol = moving ? moving.column_id : null;
    Object.keys(tree2.cards).forEach(function (k) {
      tree2.cards[k] = tree2.cards[k].filter(function (c) { return c.id !== dragCard; });
      tree2.cards[k].forEach(function (c, j) { c.position = j; });
    });
    if (moving) {
      moving.column_id = toCol;
      var dst = tree2.cards[toCol] || [];
      if (pos < 0 || pos > dst.length) pos = dst.length;
      dst.splice(pos, 0, moving);
      dst.forEach(function (c, j) { c.position = j; });
      tree2.cards[toCol] = dst;
    }
    saveCache(); render();
    api('POST', '/api/cards/' + dragCard + '/move', { column_id: toCol, position: pos })
      .then(revalidate)
      .catch(function () { showError('Move failed', 'The card did not move.'); revalidate(); });
    void fromCol;
    dragCard = null;
  }
});

// Card focused: Alt+Left/Right = previous/next column, Alt+Up/Down =
// reorder. Block handle focused: Alt+Up/Down reorders in the card,
// Alt+Left/Right moves the block to the previous/next card.
function placeCard(card, colId, pos) {
  var tree = curTree();
  if (!tree) return;
  Object.keys(tree.cards).forEach(function (k) {
    tree.cards[k] = tree.cards[k].filter(function (c) { return c.id !== card.id; });
    tree.cards[k].forEach(function (c, j) { c.position = j; });
  });
  card.column_id = colId;
  var dst = tree.cards[colId] || [];
  pos = Math.max(0, Math.min(pos, dst.length));
  dst.splice(pos, 0, card);
  dst.forEach(function (c, j) { c.position = j; });
  tree.cards[colId] = dst;
  saveCache();
  render();
  focusCard(card.id);
  api('POST', '/api/cards/' + card.id + '/move', { column_id: colId, position: pos })
    .then(function () { return revalidate().then(function () { focusCard(card.id); }); })
    .catch(function () { showError('Move failed', 'The card did not move.'); revalidate(); });
}

function colOf(tree, card) {
  var ids = Object.keys(tree.cards || {});
  for (var i = 0; i < ids.length; i++) if ((tree.cards[ids[i]] || []).indexOf(card) >= 0) return ids[i];
  return card.column_id || '';
}

export function moveCardByKey(cardId, key) {
  var tree = curTree(), card = findCard(cardId);
  if (!tree || !card) return;
  var from = colOf(tree, card);
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    var cols = sortedColsOf(tree).map(function (c) { return c.id; });
    var ci = cols.indexOf(from) + (key === 'ArrowRight' ? 1 : -1);
    if (ci < 0 || ci >= cols.length) return;
    placeCard(card, cols[ci], (tree.cards[cols[ci]] || []).length);
    return;
  }
  var list = sortedCardsOf(tree, from);
  var i = list.indexOf(card) + (key === 'ArrowDown' ? 1 : -1);
  if (i < 0 || i >= list.length) return;
  placeCard(card, from, i);
}

export function moveBlockByKey(cardId, blockId, key) {
  var tree = curTree(), card = findCard(cardId);
  if (!tree || !card) return;
  var bi = -1;
  card.blocks.forEach(function (b, i) { if ((b.id || '') === blockId) bi = i; });
  if (bi < 0) return;
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    var ni = bi + (key === 'ArrowDown' ? 1 : -1);
    if (ni < 0 || ni >= card.blocks.length) return;
    var blk = card.blocks.splice(bi, 1)[0];
    card.blocks.splice(ni, 0, blk);
    card.blocks.forEach(function (b, i) { b.position = i; });
    saveCache();
    render();
    focusBlock(cardId, blockId);
    saveCard(card, 'Could not move block').then(function () { focusBlock(cardId, blockId); });
    return;
  }
  var order = [];
  sortedColsOf(tree).forEach(function (c) {
    sortedCardsOf(tree, c.id).forEach(function (cd) { order.push(cd); });
  });
  var dst = order[order.indexOf(card) + (key === 'ArrowRight' ? 1 : -1)];
  if (!dst || dst === card) return;
  var moved = card.blocks.splice(bi, 1)[0];
  card.blocks.forEach(function (b, i) { b.position = i; });
  moved.position = dst.blocks.length;
  dst.blocks.push(moved);
  saveCache();
  render();
  focusBlock(dst.id, blockId);
  saveCard(card, 'Could not move block').then(function () {
    return saveCard(dst, 'Could not move block');
  }).then(function () { focusBlock(dst.id, blockId); });
}

boardEl.addEventListener('keydown', function (e) {
  if (e.isComposing || e.keyCode === 229) return;
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  var t = e.target;
  if (t.isContentEditable) return;
  var cardEl = t.closest && t.closest('[data-card]');
  if (!cardEl) return;
  var bh = t.closest && t.closest('.bhandle');
  e.preventDefault();
  if (bh && bh.dataset.bid) moveBlockByKey(bh.dataset.bcard, bh.dataset.bid, e.key);
  else moveCardByKey(cardEl.dataset.card, e.key);
});

export function ensureTargetCol(targetId) {
  return api('GET', '/api/boards/' + targetId).then(function (tree) {
    var cols = sortedColsOf(tree);
    if (cols.length) return { tree: tree, col: cols[0] };
    return api('POST', '/api/boards/' + targetId + '/columns', { title: 'Inbox' }).then(function (col) {
      tree.columns = [col];
      tree.cards[col.id] = [];
      return { tree: tree, col: col };
    });
  });
}

export function ensureTargetCard(targetId) {
  return ensureTargetCol(targetId).then(function (res) {
    var cards = sortedCardsOf(res.tree, res.col.id);
    if (cards.length) return { tree: res.tree, col: res.col, card: cards[0] };
    return api('POST', '/api/columns/' + res.col.id + '/cards', { blocks: [{ type: 'note', content: '' }] }).then(function (card) {
      return { tree: res.tree, col: res.col, card: card };
    });
  });
}

export function execCopyMoveCard(mode, cardId, targetId) {
  var src = findCard(cardId);
  if (!src) return Promise.reject(new Error('Source card is gone.'));
  var payload = freshBlocks(src.blocks);
  return ensureTargetCol(targetId).then(function (res) {
    return api('POST', '/api/columns/' + res.col.id + '/cards', { blocks: payload });
  }).then(function (created) {
    if (mode !== 'move') return created;
    return api('DELETE', '/api/cards/' + cardId).then(function () { return created; });
  }).then(function (created) { return revalidate().then(function () { return created; }); });
}

export function execCopyMoveColumn(mode, colId, targetId) {
  var srcCol = findCol(colId);
  if (!srcCol) return Promise.reject(new Error('Source column is gone.'));
  var tree = curTree();
  var srcCards = sortedCardsOf(tree, colId);
  var payloads = srcCards.map(function (c) { return freshBlocks(c.blocks); });
  var newColId = null;
  return api('POST', '/api/boards/' + targetId + '/columns', { title: srcCol.title, color: srcCol.color || '#c9c4b6' }).then(function (nc) {
    newColId = nc.id;
    var chain = Promise.resolve();
    payloads.forEach(function (blocks) {
      chain = chain.then(function () { return api('POST', '/api/columns/' + newColId + '/cards', { blocks: blocks }); });
    });
    return chain;
  }).then(function () {
    if (mode !== 'move') return null;
    return api('DELETE', '/api/columns/' + colId);
  }).then(function () { return revalidate(); });
}

export function execCopyMoveBlock(mode, snap, targetId) {
  var srcCard = findCard(snap.card);
  if (!srcCard) return Promise.reject(new Error('Source card is gone.'));
  var srcBlock = null;
  srcCard.blocks.forEach(function (b) { if ((b.id || '') === snap.block) srcBlock = b; });
  if (!srcBlock) return Promise.reject(new Error('Source block is gone.'));
  var fresh = freshBlocks([srcBlock])[0];
  return ensureTargetCard(targetId).then(function (res) {
    var dstCard = res.card;
    var sameCard = dstCard.id === srcCard.id;
    var dstBlocks = (dstCard.blocks || []).concat([fresh]);
    dstBlocks.forEach(function (b, i) { b.position = i; });
    var dstBody = { id: dstCard.id, column_id: dstCard.column_id || res.col.id, position: dstCard.position || 0, blocks: dstBlocks };
    return api('PATCH', '/api/cards/' + dstCard.id, dstBody).then(function () {
      if (mode !== 'move' || sameCard) return null;
      var remaining = srcCard.blocks.filter(function (b) { return (b.id || '') !== snap.block; });
      remaining.forEach(function (b, i) { b.position = i; });
      var srcBody = { id: srcCard.id, column_id: srcCard.column_id, position: srcCard.position || 0, blocks: remaining };
      return api('PATCH', '/api/cards/' + srcCard.id, srcBody);
    });
  }).then(function () { return revalidate(); });
}

export function openCopyMoveModal(kind, snap, srcBoardId) {
  var srcLabel = kind;
  try {
    if (kind === 'card' && findCard(snap)) srcLabel = 'card';
    if (kind === 'column' && findCol(snap)) srcLabel = 'column "' + findCol(snap).title + '"';
    if (kind === 'block') srcLabel = 'block';
  } catch (e) {}
  var op = 'move';
  function eligibleBoards() {
    return state.boards.filter(function (b) { return op !== 'move' || b.id !== srcBoardId; });
  }
  function boardRadios() {
    var list = eligibleBoards();
    if (!list.length) return '<div class="hint">No eligible boards.</div>';
    return list.map(function (b, i) {
      return '<label class="chk"><input type="radio" name="xboard" value="' + esc(b.id) + '"' + (i === 0 ? ' checked' : '') + '> ' + esc(b.title) + '</label>';
    }).join('');
  }
  var ov = openDialog('Copy/move to board',
    '<div class="hint">Move or copy this ' + esc(srcLabel) + ' to another board.</div>' +
    '<div style="margin:8px 0"><label class="chk"><input type="radio" name="xop" value="move" checked> Move</label> ' +
    '<label class="chk"><input type="radio" name="xop" value="copy"> Copy</label></div>' +
    '<div data-boards>' + boardRadios() + '</div>' +
    '<div style="margin-top:10px;text-align:right"><button class="primary" data-confirm>Confirm</button> ' +
    '<button data-cancel>Cancel</button></div>',
    function (ov) {
      var boardsBox = ov.querySelector('[data-boards]');
      var okBtn = ov.querySelector('[data-confirm]');
      var cancelBtn = ov.querySelector('[data-cancel]');
      function syncConfirm() { okBtn.disabled = !ov.querySelector('input[name="xboard"]:checked'); }
      syncConfirm();
      ov.querySelectorAll('input[name="xop"]').forEach(function (r) {
        r.addEventListener('change', function () {
          op = (ov.querySelector('input[name="xop"]:checked') || {}).value || 'move';
          boardsBox.innerHTML = boardRadios();
          syncConfirm();
        });
      });
      cancelBtn.addEventListener('click', function () { closeDialog(); });
      okBtn.addEventListener('click', function () {
        var sel = ov.querySelector('input[name="xboard"]:checked');
        op = (ov.querySelector('input[name="xop"]:checked') || {}).value || 'move';
        if (!sel) { dlgErr(ov, 'Pick a target board.'); return; }
        okBtn.disabled = true;
        cancelBtn.disabled = true;
        okBtn.textContent = 'Working…';
        var p;
        if (kind === 'card') p = execCopyMoveCard(op, snap, sel.value);
        else if (kind === 'column') p = execCopyMoveColumn(op, snap, sel.value);
        else p = execCopyMoveBlock(op, snap, sel.value);
        p.then(function () {
          if (ov.isConnected) closeDialog();
          render();
        }).catch(function (err) {
          if (!ov.isConnected) return;
          okBtn.disabled = false;
          cancelBtn.disabled = false;
          okBtn.textContent = 'Confirm';
          dlgErr(ov, 'Failed (' + (err && err.message ? err.message : 'network error') + ') — nothing was deleted.');
        });
      });
    });
  return ov;
}

export function navHint(on) {
  try {
    boardsEl.style.outline = on ? '2px dashed var(--accent)' : '';
    boardsEl.style.outlineOffset = on ? '2px' : '';
  } catch (e) {}
}

boardsEl.addEventListener('dragover', function (e) {
  if (!dragCard && !dragCol && !dragBlock) return;
  e.preventDefault();
  try { e.dataTransfer.dropEffect = 'copy'; } catch (err) {}
  navHint(true);
});

boardsEl.addEventListener('dragleave', function (e) {
  if (!e.relatedTarget || !(e.relatedTarget instanceof Node) || !boardsEl.contains(e.relatedTarget)) navHint(false);
});

boardsEl.addEventListener('drop', function (e) {
  if (!dragCard && !dragCol && !dragBlock) return;
  e.preventDefault();
  navHint(false);
  clearDropHints();
  var snapCard = dragCard, snapCol = dragCol;
  var snapBlock = dragBlock ? { card: dragBlock.card, block: dragBlock.block } : null;
  dragCard = null; dragCol = null; dragBlock = null;
  var srcBoard = state.boardId;
  if (snapBlock) openCopyMoveModal('block', snapBlock, srcBoard);
  else if (snapCard) openCopyMoveModal('card', snapCard, srcBoard);
  else if (snapCol) openCopyMoveModal('column', snapCol, srcBoard);
});

document.addEventListener('dragend', function () { navHint(false); });
