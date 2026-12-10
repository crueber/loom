/* Shared modal/dialog primitives (confirm, error, toast). */
import { esc } from 'loom/data';

// Tab cycles only inside the open modal; focus returns to the trigger.
var FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
var stack = [];

// Pure Tab-wrap index math: -1 (focus outside) enters at either edge.
export function nextFocusIndex(n, cur, shift) {
  if (n < 1) return -1;
  if (cur < 0) return shift ? n - 1 : 0;
  return (cur + (shift ? n - 1 : 1)) % n;
}

// Only http(s) or a site-relative /images/ upload — never javascript: or data:.
export function safeImageURL(raw) {
  var u = String(raw == null ? '' : raw).trim();
  return /^(https?:\/\/[^\s]|\/images\/)/i.test(u) ? u : '';
}

function focusables(root) {
  return Array.prototype.slice.call(root.querySelectorAll(FOCUSABLE));
}

function trapTab(e, root) {
  if (e.key !== 'Tab') return;
  var list = focusables(root);
  if (!list.length) { e.preventDefault(); return; }
  var i = nextFocusIndex(list.length, list.indexOf(document.activeElement), e.shiftKey);
  e.preventDefault();
  try { list[i].focus(); } catch (err) {}
}

function focusInto(ov) {
  var el = ov.querySelector('[autofocus]') || focusables(ov)[0];
  if (!el) { el = ov.querySelector('.dlg'); if (el) el.tabIndex = -1; }
  if (el && el.focus) { try { el.focus(); } catch (err) {} }
}

export function openDialog(title, bodyHTML, onMount) {
  closeDialog();
  var ov = document.createElement('div');
  ov.className = 'dlg-ov';
  ov.innerHTML = '<div class="dlg" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><h3>' + esc(title) + '</h3><div class="dlg-body">' + bodyHTML + '</div><div class="dlg-foot"><button data-dlg-close>Close</button></div></div>';
  document.body.appendChild(ov);
  stack.push({ ov: ov, prev: document.activeElement });
  ov.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (e.stopPropagation) e.stopPropagation();
      closeDialog();
      return;
    }
    trapTab(e, ov);
  });
  ov.addEventListener('click', function (e) {
    if (e.target === ov || (e.target.closest && e.target.closest('[data-dlg-close]'))) closeDialog();
  });
  if (onMount) onMount(ov);
  if (!ov.contains(document.activeElement)) focusInto(ov);
  return ov;
}

export function closeDialog() {
  var ovs = document.querySelectorAll('.dlg-ov');
  var ov = ovs.length ? ovs[ovs.length - 1] : null;
  if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
  for (var i = stack.length - 1; i >= 0; i--) {
    if (stack[i].ov !== ov) continue;
    var prev = stack.splice(i, 1)[0].prev;
    if (prev && prev.focus && prev.isConnected !== false) { try { prev.focus(); } catch (err) {} }
    return;
  }
}

export function dlgErr(ov, msg) {
  var el = ov.querySelector('.err');
  if (!el) {
    el = document.createElement('div');
    el.className = 'err';
    ov.querySelector('.dlg').appendChild(el);
  }
  el.setAttribute('role', 'alert');
  el.textContent = msg;
}

// OSS-108: UI error modal (replaces alert()). Body is plain text.
export function showError(title, msg) {
  openDialog(title, '<p>' + esc(msg) + '</p>');
}

// Lightweight status line for reversible actions; announced politely.
var toastEl = null, toastTimer = null;
export function toast(msg, actionLabel, onAction) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.className = 'toast';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = '';
  var text = document.createElement('span');
  text.setAttribute('role', 'status');
  text.setAttribute('aria-live', 'polite');
  toastEl.appendChild(text);
  if (actionLabel && onAction) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = actionLabel;
    b.addEventListener('click', function () {
      clearTimeout(toastTimer);
      toastEl.classList.remove('on');
      onAction();
    });
    toastEl.appendChild(b);
  }
  text.textContent = msg;
  toastEl.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { toastEl.classList.remove('on'); }, 8000);
}

// OSS-108: reusable confirmation modal (replaces confirm/prompt).
// Cancel has no side effects; stacked dialogs remove only their own overlay.
export function confirmDialog(opts) {
  opts = opts || {};
  var hasInput = !!(opts.input && typeof opts.input === 'object');
  var prevFocus = document.activeElement;
  return new Promise(function (resolve) {
    var settled = false;
    var ov = document.createElement('div');
    ov.className = 'dlg-ov';
    var inpCfg = hasInput ? opts.input : {};
    var inputHTML = hasInput
      ? '<label>' + esc(opts.inputLabel || 'Name') + '<input type="text" data-confirm-input value="' + esc(inpCfg.value || '') + '"' +
        (inpCfg.maxlength ? ' maxlength="' + (+inpCfg.maxlength) + '"' : '') +
        (inpCfg.placeholder ? ' placeholder="' + esc(inpCfg.placeholder) + '"' : '') + '></label>'
      : '';
    ov.innerHTML = '<div class="dlg" role="dialog" aria-modal="true" aria-label="' + esc(opts.title || 'Confirm') + '"><h3>' +
      esc(opts.title || 'Confirm') + '</h3><div class="dlg-body">' + (opts.body || '') + inputHTML +
      '</div><div class="dlg-foot"><button data-confirm-cancel>' + esc(opts.cancelLabel || 'Cancel') + '</button>' +
      '<button data-confirm-ok' + (opts.danger ? ' class="btn-danger"' : '') + '>' + esc(opts.confirmLabel || 'Confirm') + '</button></div></div>';
    document.body.appendChild(ov);
    function done(v) {
      if (settled) return;
      settled = true;
      if (ov.parentNode) ov.parentNode.removeChild(ov);
      if (prevFocus && prevFocus.focus) { try { prevFocus.focus(); } catch (e) {} }
      resolve(v);
    }
    function ok() {
      if (!hasInput) { done(true); return; }
      var inp = ov.querySelector('[data-confirm-input]');
      var v = inp ? inp.value.trim() : '';
      if (!v) { dlgErr(ov, 'Name cannot be empty.'); return; }
      done(v);
    }
    ov.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { if (e.stopPropagation) e.stopPropagation(); done(hasInput ? null : false); }
      else if (e.key === 'Enter' && hasInput && document.activeElement === ov.querySelector('[data-confirm-input]')) { if (e.stopPropagation) e.stopPropagation(); ok(); }
      else trapTab(e, ov);
    });
    ov.addEventListener('click', function (e) {
      if (e.target === ov) { done(hasInput ? null : false); return; }
      if (!e.target.closest) return;
      if (e.target.closest('[data-confirm-cancel]')) { done(hasInput ? null : false); return; }
      if (e.target.closest('[data-confirm-ok]')) { ok(); return; }
    });
    var focusEl = hasInput ? ov.querySelector('[data-confirm-input]') : ov.querySelector('[data-confirm-cancel]');
    if (focusEl && focusEl.focus) { try { focusEl.focus(); if (hasInput && focusEl.select) focusEl.select(); } catch (e) {} }
  });
}
