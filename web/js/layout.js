/* Column layout: resize, pan, fold animation, and the column options menu. */
import { api, clearWidth, esc, findCol, getPrefs, saveCache, setWidth } from 'loom/data';
import { toast } from 'loom/dialogs';
import { boardEl } from 'loom/dom';
import { startEdit } from 'loom/editing';
import { closeNav, deleteColumn, navOpen } from 'loom/nav';
import { render } from 'loom/render';
import { COL_PRESETS, ui } from 'loom/state';

let panState = null;



boardEl.addEventListener('pointerdown', function (e) {
  var h = e.target && e.target.closest ? e.target.closest('[data-resize]') : null;
  if (!h) return;
  e.preventDefault();
  var id = h.dataset.resize;
  var sec = boardEl.querySelector('[data-col="' + id + '"]');
  if (!sec) return;
  var startX = e.clientX;
  var startW = sec.getBoundingClientRect().width;
  var origW = sec.style.width, origF = sec.style.flexBasis;
  function mv(ev) {
    var w = Math.max(200, Math.min(900, Math.round(startW + (ev.clientX - startX))));
    sec.style.width = w + 'px';
    sec.style.flexBasis = w + 'px';
  }
  function stop() {
    document.removeEventListener('pointermove', mv);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', cancel);
  }
  function up(ev) {
    stop();
    var w = Math.max(200, Math.min(900, Math.round(startW + (ev.clientX - startX))));
    setWidth(id, w);
    saveCache();
  }
  function cancel() {
    stop();
    sec.style.width = origW;
    sec.style.flexBasis = origF;
  }
  document.addEventListener('pointermove', mv);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', cancel);
});

boardEl.addEventListener('dblclick', function (e) {
  var h = e.target && e.target.closest ? e.target.closest('[data-resize]') : null;
  if (!h) return;
  var id = h.dataset.resize;
  var sec = boardEl.querySelector('[data-col="' + id + '"]');
  if (!sec) return;
  clearWidth(id);
  sec.style.width = '';
  sec.style.flexBasis = '';
});

export function panEmptyTarget(t, clientY) {
  if (!t || !t.closest) return false;
  if (!t.closest('.cols')) return t === boardEl;
  if (!t.closest('.column,.card,button,input,a,select,textarea,.inline-col-form,.composer')) return true;
  var lane = t.closest && t.closest('[data-cards]');
  if (lane && t === lane) {
    var add = lane.querySelector('[data-add]');
    if (add && clientY !== undefined) {
      try {
        if (clientY > add.getBoundingClientRect().bottom) return true;
      } catch (e) {}
    }
  }
  var sec = t.closest && t.closest('[data-col]');
  if (sec && t === sec) return true;
  return false;
}

boardEl.addEventListener('pointerdown', function (e) {
  if (e.isPrimary === false) return;
  if (e.button !== undefined && e.button !== 0) return;
  if (!panEmptyTarget(e.target, e.clientY)) return;
  var strip = (e.target.closest && e.target.closest('.cols')) || boardEl.querySelector('.cols');
  panState = { strip: strip, x: e.clientX, active: false };
});

document.addEventListener('pointermove', function (e) {
  if (!panState || e.isPrimary === false) return;
  var dx = e.clientX - panState.x;
  if (!panState.active) {
    if (Math.abs(dx) < 5) return;
    panState.active = true;
    if (panState.strip) panState.strip.classList.add('panning');
  }
  if (panState.strip) panState.strip.scrollLeft -= dx;
  panState.x = e.clientX;
  ui.panMovedAt = Date.now();
});

export function endPan() {
  if (panState && panState.strip) panState.strip.classList.remove('panning');
  panState = null;
}

document.addEventListener('pointerup', endPan);

document.addEventListener('pointercancel', endPan);

export function animationsOn() {
  if (document.body.dataset.animations === 'off') return false;
  if (window.matchMedia) {
    try { if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false; } catch (e) {}
  }
  return getPrefs().animations !== false;
}

export function foldColumn(colId, collapsed) {
  var col = findCol(colId);
  if (!col) return;
  var hadFocus = document.activeElement && document.activeElement.closest &&
    document.activeElement.closest('[data-colhead="' + colId + '"]');
  col.collapsed = collapsed;
  saveCache();
  api('PATCH', '/api/columns/' + colId, col).catch(function () { toast('Could not save the collapsed state.'); });
  function settle() {
    var t = boardEl.querySelector('[data-coltitle="' + colId + '"]');
    if (!t) return;
    t.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (hadFocus) { try { t.focus(); } catch (e) {} }
  }
  var sec = boardEl.querySelector('section.column[data-col="' + colId + '"]');
  if (sec && animationsOn()) {
    sec.classList.toggle('collapsed', collapsed);
    var h = sec.querySelector('[data-colhead]');
    if (h) h.title = collapsed ? 'Expand' : 'Collapse';
    settle();
    if (ui.foldTimer) { try { clearTimeout(ui.foldTimer); } catch (e) {} }
    ui.foldTimer = setTimeout(function () { ui.foldTimer = null; render(); settle(); }, 200);
    return;
  }
  if (ui.foldTimer) { try { clearTimeout(ui.foldTimer); } catch (e) {} ui.foldTimer = null; }
  render();
  settle();
}

export function closeColPop() {
  if (!ui.colPop) return;
  var id = ui.colPop.dataset.col;
  ui.colPop.remove();
  ui.colPop = null;
  var btn = boardEl.querySelector('[data-colmenu="' + id + '"]');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

export function commitColColor(id, color) {
  var col = findCol(id);
  if (!col) return;
  col.color = color;
  saveCache(); render();
  api('PATCH', '/api/columns/' + id, col).catch(function () { toast('Could not save the column color.'); });
}

export function renameCol(id) {
  closeColPop();
  render();
  var el = boardEl.querySelector('[data-coltitle="' + id + '"]');
  if (el) startEdit(el, true);
}

export function openColMenu(btn) {
  var id = btn.dataset.colmenu;
  var col = findCol(id);
  if (!col) return;
  var wasOpen = !!(ui.colPop && ui.colPop.dataset.col === id);
  closeColPop();
  if (wasOpen) return;
  var pop = document.createElement('div');
  pop.className = 'colmenu';
  pop.dataset.col = id;
  pop.setAttribute('role', 'menu');
  pop.innerHTML = '<div class="colpop-grid" role="group" aria-label="Column color presets">' +
    COL_PRESETS.map(function (c) {
      return '<button data-preset="' + c + '" style="background:' + c + '" title="' + c + '" aria-label="Color ' + c + '"' +
        (col.color === c ? ' class="on"' : '') + '></button>';
    }).join('') + '</div><label class="colpop-custom">Custom <input type="color" data-custom value="' +
    esc(col.color || '#4c8dff') + '"></label>' +
    '<button class="colmenu-action" data-act="rename" role="menuitem">Rename</button>' +
    '<div class="colmenu-sep" aria-hidden="true"></div>' +
    '<button class="colmenu-action colmenu-del" data-act="delete" role="menuitem">Delete</button>';
  document.body.appendChild(pop);
  var r = btn.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(window.innerWidth - 202, r.right - 194)) + 'px';
  pop.style.top = (r.bottom + 6) + 'px';
  ui.colPop = pop;
  btn.setAttribute('aria-expanded', 'true');
  pop.addEventListener('click', function (e) {
    if (e.stopPropagation) e.stopPropagation();
    var sw = e.target.closest && e.target.closest('[data-preset]');
    if (sw) { commitColColor(id, sw.dataset.preset); closeColPop(); return; }
    var act = e.target.closest && e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'rename') { renameCol(id); return; }
    if (act.dataset.act === 'delete') { closeColPop(); deleteColumn(id); return; }
  });
  pop.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      closeColPop();
      try { btn.focus(); } catch (err) {}
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    var items = Array.prototype.slice.call(pop.querySelectorAll('button, input'));
    if (!items.length) return;
    e.preventDefault();
    var i = items.indexOf(document.activeElement);
    var n = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
      : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    try { items[n].focus(); } catch (err2) {}
  });
  var first = pop.querySelector('.colmenu-action, [data-preset]');
  if (first) { try { first.focus(); } catch (err3) {} }
  var custom = pop.querySelector('[data-custom]');
  custom.addEventListener('input', function () {
    col.color = custom.value;
    var sec = boardEl.querySelector('[data-col="' + id + '"]');
    if (sec) sec.style.setProperty('--colc', custom.value);
    saveCache();
  });
  custom.addEventListener('change', function () { commitColColor(id, custom.value); closeColPop(); });
}

boardEl.addEventListener('keydown', function (e) {
  if (e.isComposing || e.keyCode === 229) return;
  var h = e.target && e.target.closest ? e.target.closest('[data-colhead]') : null;
  if (!h || e.target.isContentEditable) return;
  if (e.target.closest && e.target.closest('[data-colmenu],[data-resize]')) return;
  if (e.key === 'Enter' || e.key === ' ') {
    var col = findCol(h.dataset.colhead);
    if (!col) return;
    e.preventDefault();
    foldColumn(col.id, !col.collapsed);
    return;
  }
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  var heads = Array.prototype.slice.call(boardEl.querySelectorAll('[data-coltitle]'));
  var next = heads[heads.indexOf(e.target) + (e.key === 'ArrowRight' ? 1 : -1)];
  if (!next) return;
  e.preventDefault();
  try { next.focus(); } catch (err) {}
});

document.addEventListener('pointerdown', function (e) {
  if (ui.colPop && !(e.target.closest && (e.target.closest('.colmenu') || e.target.closest('[data-colmenu]')))) closeColPop();
  if (ui.boardMenuOpen && !(e.target.closest && e.target.closest('.boardmenu-wrap'))) { ui.boardMenuOpen = false; render(); }
  if (navOpen() && !(e.target.closest && e.target.closest('#topbar'))) { closeNav(); }
}, true);
