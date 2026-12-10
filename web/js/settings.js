/* User preferences, settings dialog, and board share dialog. */
import { refreshAuth } from 'loom/account';
import { api, applyBoard, curTree, esc, getPrefs, normAnimations, setPrefs } from 'loom/data';
import { closeDialog, confirmDialog, dlgErr, openDialog, showError } from 'loom/dialogs';
import { doImportV1, isUnauthorized, renameBoard, revalidate } from 'loom/nav';
import { render } from 'loom/render';
import { SWATCHES, state } from 'loom/state';

export function paintPrefsSync(ov, msg) {
  if (!ov) return;
  ov.querySelectorAll('[data-prefs-sync]').forEach(function (el) { el.textContent = msg; });
}

export function applyPrefsTheme() {
  if (!curTree()) document.body.dataset.bg = getPrefs().theme;
}

// OSS-158: body[data-animations="off"] kills column transitions (CSS).
export function applyPrefsAnimations() {
  var on = getPrefs().animations !== false;
  if (on) document.body.dataset.animations = 'on';
  else document.body.dataset.animations = 'off';
}

// Last write wins: a stale PUT response must not clobber a newer choice.
var prefsGen = 0;

export function savePrefs(p, ov) {
  setPrefs(p);
  var gen = ++prefsGen;
  paintPrefsSync(ov, state.auth.authenticated ? 'saving…' : 'saved locally');
  applyPrefsAnimations(); applyPrefsTheme();
  if (!state.auth.authenticated || isUnauthorized()) return Promise.resolve(false);
  return api('PUT', '/api/me/prefs', p).then(function (sv) {
    if (gen !== prefsGen) return false;
    setPrefs(sv); paintPrefsSync(ov, 'synced'); applyPrefsAnimations();
    return true;
  }).catch(function () {
    if (gen === prefsGen) paintPrefsSync(ov, 'saved locally');
    return false;
  });
}

export function syncPrefsControls(ov, p) {
  ov.querySelectorAll('[data-ptheme]').forEach(function (x) { x.classList.toggle('on', x.dataset.ptheme === p.theme); });
  ov.querySelectorAll('[data-ptheme-sel]').forEach(function (x) { x.value = p.theme; });
  ov.querySelectorAll('[data-plang]').forEach(function (x) { x.value = p.language || 'en'; });
  ov.querySelectorAll('[data-panim]').forEach(function (x) { x.checked = normAnimations(p.animations); });
}

// Settings modal (OSS-83): left sidebar + one content pane per section.
export function openSettings() {
  var prefs = getPrefs();
  var a = state.auth;
  var user = a.user || {};
  var who = esc(user.email || user.name || '');
  var setTree = curTree();
  var setBoard = setTree && setTree.board;
  var boardNameHTML = '<h4>Board name</h4>' +
    (setBoard
      ? '<div><input type="text" data-board-name value="' + esc(setBoard.title) + '" maxlength="200"> ' +
        '<button data-board-save>Save</button></div>'
      : '<div><input type="text" data-board-name disabled placeholder="No board open"> ' +
        '<button data-board-save disabled>Save</button> ' +
        '<span class="hint">Open a board to rename it.</span></div>');
  var swRow = SWATCHES.map(function (s) {
    return '<button data-ptheme="' + s.id + '"' + (prefs.theme === s.id ? ' class="on"' : '') +
      ' title="' + s.name + '" aria-label="' + s.name + ' theme"><i class="sw sw-' + s.id + '"></i></button>';
  }).join('');
  var themeOpts = SWATCHES.map(function (s) {
    return '<option value="' + s.id + '"' + (prefs.theme === s.id ? ' selected' : '') + '>' + s.name + '</option>';
  }).join('');
  var langOpts = '<option value="en" selected>en — English</option>';
  var accountHTML;
  if (!a.authenticated) {
    accountHTML = '<h4>Account</h4><div><button data-login>Login</button> ' +
      '<span class="hint">Sign in to sync theme + language across devices.</span></div>';
  } else {
    accountHTML = '<h4>Account</h4><div>Signed in as <b>' + (who || 'you') + '</b></div>' +
      '<div style="margin-top:6px"><button data-logout>Logout</button></div>' +
      '<h4>Preferences</h4>' +
      '<label>Theme<select data-ptheme-sel>' + themeOpts + '</select></label>' +
      '<label>Language<select data-plang>' + langOpts + '</select></label>' +
      '<div class="hint"><span data-prefs-sync></span></div>';
  }
  var ov = document.createElement('div');
  ov.className = 'dlg-ov';
  ov.innerHTML = '<div class="dlg settings-wide" role="dialog" aria-label="Settings"><h3>Settings</h3>' +
    '<div class="set-wrap"><div class="set-side" role="tablist">' +
    '<button data-sec="general" class="on">General</button>' +
    '<button data-sec="data">Data</button>' +
    '<button data-sec="account">Account</button>' +
    '<button data-sec="admin">Admin</button></div>' +
    '<div class="set-body">' +
    '<div data-pane="general">' + boardNameHTML +
    '<h4>Appearance</h4>' +
    '<div><label class="chk"><input type="checkbox" data-panim' + (prefs.animations !== false ? ' checked' : '') + '> Animations</label> ' +
    '<span class="hint">Collapse/expand motion. Turn off for instant layout.</span></div>' +
    '<h4>Language</h4>' +
    '<div><select data-plang>' + langOpts + '</select> <span class="hint">More languages coming soon.</span></div>' +
    '<h4>Default board theme</h4>' +
    '<div class="swatches" role="group" aria-label="Default board theme">' + swRow + '</div>' +
    '<div class="hint">New boards start with this theme; each board still stores its own background.<br><span data-prefs-sync></span></div></div>' +
    '<div data-pane="data" hidden inert><h4>Import</h4>' +
    '<div><button data-import-v1 title="Import a Loom v1 export file (adds new boards, never deletes)">Import v1 file…</button> ' +
    '<span class="hint">Adds new boards, never deletes.</span></div>' +
    '<h4>Export</h4><div><a href="/api/export" download="loom-export.json">Download export (JSON)</a> ' +
    '<span class="hint">Full backup; never deletes.</span></div></div>' +
    '<div data-pane="account" hidden inert>' + accountHTML + '</div>' +
    '<div data-pane="admin" hidden inert><h4>Admin — OIDC</h4><div data-admin-body><span class="hint">Loading…</span></div></div>' +
    '</div></div>' +
    '<div class="dlg-foot"><button data-dlg-close>Close</button></div></div>';
  document.body.appendChild(ov);
  function onEsc(e) {
    if (e.key !== 'Escape') return;
    closeDialog();
    if (!document.querySelector('.dlg-ov')) document.removeEventListener('keydown', onEsc);
  }
  document.addEventListener('keydown', onEsc);
  ov.addEventListener('click', function (e) {
    if (e.target === ov || (e.target.closest && e.target.closest('[data-dlg-close]'))) {
      closeDialog();
      document.removeEventListener('keydown', onEsc);
    }
  });
  ov.querySelectorAll('[data-sec]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      ov.querySelectorAll('[data-sec]').forEach(function (b) { b.classList.toggle('on', b === btn); });
      ov.querySelectorAll('[data-pane]').forEach(function (p) { p.hidden = (p.dataset.pane !== btn.dataset.sec); p.inert = p.hidden; });
    });
  });
  // Prefs controls (General swatches + selects everywhere).
  ov.querySelectorAll('[data-ptheme]').forEach(function (sw) {
    sw.addEventListener('click', function () {
      var p = getPrefs(); p.theme = sw.dataset.ptheme; savePrefs(p, ov); syncPrefsControls(ov, p);
    });
  });
  ov.querySelectorAll('[data-ptheme-sel]').forEach(function (sel) {
    sel.addEventListener('change', function () {
      var p = getPrefs(); p.theme = sel.value; savePrefs(p, ov); syncPrefsControls(ov, p);
    });
  });
  ov.querySelectorAll('[data-plang]').forEach(function (sel) {
    sel.addEventListener('change', function () {
      var p = getPrefs(); p.language = sel.value || 'en'; savePrefs(p, ov); syncPrefsControls(ov, p);
    });
  });
  // OSS-158: per-user animations toggle (default ON).
  ov.querySelectorAll('[data-panim]').forEach(function (chk) {
    chk.addEventListener('change', function () {
      var p = getPrefs(); p.animations = chk.checked; savePrefs(p, ov); syncPrefsControls(ov, p);
    });
  });
  var nameInput = ov.querySelector('[data-board-name]');
  var nameSave = ov.querySelector('[data-board-save]');
  if (nameInput && nameSave && setBoard) {
    nameSave.addEventListener('click', function () {
      var typed = nameInput.value.trim();
      if (!typed) { dlgErr(ov, 'Board name cannot be empty.'); return; }
      if (typed === setBoard.title) return;
      confirmDialog({ title: 'Rename board?', body: '<p>Renaming is a major alteration — the new name shows everywhere this board is listed.</p>', confirmLabel: 'Rename', inputLabel: 'Board name', input: { value: typed, maxlength: 200 } }).then(function (title) {
        if (title === null) return;
        if (title === setBoard.title) return;
        nameSave.disabled = true;
        // No-op onError: report inline instead of nav's modal closing Settings.
        renameBoard(setBoard.id, title, function () {}).then(function (ok) {
          if (!document.body.contains(ov)) return;
          nameSave.disabled = false;
          nameInput.value = setBoard.title;
          if (!ok) dlgErr(ov, 'Rename failed — kept "' + setBoard.title + '".');
        }).catch(function (err) {
          if (!document.body.contains(ov)) return;
          nameSave.disabled = false;
          dlgErr(ov, 'Rename failed (' + (err && err.message || 'network error') + ').');
        });
      });
    });
  }
  var imp = ov.querySelector('[data-import-v1]');
  if (imp) imp.addEventListener('click', doImportV1);
  var lg = ov.querySelector('[data-login]');
  if (lg) lg.addEventListener('click', function () { window.location.href = '/api/auth/login'; });
  var lo = ov.querySelector('[data-logout]');
  if (lo) lo.addEventListener('click', function () {
    fetch('/api/auth/logout', { method: 'POST' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      closeDialog(); refreshAuth().then(revalidate);
    }).catch(function () { dlgErr(ov, 'Logout failed — still signed in.'); });
  });
  // Signed-in: server prefs hydrate inputs and overwrite the local cache.
  if (state.auth.authenticated) {
    paintPrefsSync(ov, 'loading…');
    var hydGen = prefsGen;
    api('GET', '/api/me/prefs').then(function (sv) {
      // A selection made while the GET was in flight wins over the hydrate.
      if (hydGen !== prefsGen) return;
      if (!document.body.contains(ov)) { setPrefs(sv); applyPrefsAnimations(); return; }
      setPrefs(sv); syncPrefsControls(ov, getPrefs()); paintPrefsSync(ov, 'synced'); applyPrefsAnimations();
    }).catch(function () { paintPrefsSync(ov, 'saved locally'); });
  } else {
    paintPrefsSync(ov, 'saved locally');
  }
  // Admin pane: async OIDC settings; anonymous + auth-on becomes inline error.
  var adminBody = ov.querySelector('[data-admin-body]');
  function paintAdmin(s, disabled, errMsg) {
    var dis = disabled ? ' disabled' : '';
    adminBody.innerHTML =
      (errMsg ? '<div class="err">' + esc(errMsg) + '</div>' : '') +
      (disabled ? '<div class="hint">Sign in to change admin settings.</div>' : '') +
      '<label>OIDC issuer URL<input type="text" data-s="issuer" value="' + esc(s.issuer || '') + '" placeholder="https://accounts.example.com"' + dis + '></label>' +
      '<label>Client ID<input type="text" data-s="client_id" value="' + esc(s.client_id || '') + '"' + dis + '></label>' +
      '<label>Client secret (blank keeps stored' + (s.has_secret ? ' ✓' : '') + ')<input type="password" data-s="client_secret" value="" autocomplete="new-password"' + dis + '></label>' +
      '<label>Public base URL<input type="text" data-s="public_url" value="' + esc(s.public_url || '') + '" placeholder="https://loom.example.com"' + dis + '></label>' +
      '<div class="hint">Callback URL (register this exact URL in your provider): ' + esc(s.callback_url || (location.origin + '/api/auth/callback')) + '</div>' +
      '<label class="chk"><input type="checkbox" data-s="enabled"' + (s.enabled ? ' checked' : '') + dis + '> Enable auth (login required, new boards private)</label>' +
      '<label class="chk"><input type="checkbox" data-s="require_auth"' + (s.require_auth ? ' checked' : '') + dis + '> Require login even for public boards</label>' +
      '<div class="hint">Saved server-side in the database; disabling restores open access.</div>' +
      (disabled ? '' : '<div data-test-result class="hint" aria-live="polite"></div><div style="margin-top:10px;text-align:right"><button data-test>Test connection</button> <button class="primary" data-save>Save</button></div>');
    if (disabled) return;
    adminBody.querySelector('[data-test]').addEventListener('click', function () {
      function val(k) { return adminBody.querySelector('[data-s="' + k + '"]').value; }
      var line = adminBody.querySelector('[data-test-result]');
      line.textContent = 'Testing…';
      api('POST', '/api/auth/test', {
        issuer: val('issuer'), client_id: val('client_id'), client_secret: val('client_secret'),
      }).then(function (t) {
        line.textContent = t && t.ok ? 'Connection OK: ' + (t.issuer || val('issuer')) : 'Test failed.';
      }).catch(function (e) {
        line.textContent = 'Test failed: ' + ((e && e.message) || 'discovery failed');
      });
    });
    adminBody.querySelector('[data-save]').addEventListener('click', function () {
      function val(k) { return adminBody.querySelector('[data-s="' + k + '"]').value; }
      function chk(k) { return adminBody.querySelector('[data-s="' + k + '"]').checked; }
      api('PUT', '/api/auth/settings', {
        issuer: val('issuer'), client_id: val('client_id'), client_secret: val('client_secret'),
        public_url: val('public_url'),
        enabled: chk('enabled'), require_auth: chk('require_auth'),
      }).then(function () { closeDialog(); refreshAuth().then(revalidate); })
        .catch(function () { dlgErr(ov, 'Save failed (enabling needs issuer + client ID + secret).'); });
    });
  }
  api('GET', '/api/auth/settings').then(function (s) { paintAdmin(s, false, ''); })
    .catch(function () {
      paintAdmin({ issuer: '', client_id: '', has_secret: false, enabled: false, require_auth: false },
        true, 'Settings need a login once auth is enabled.');
    });
}

export function openShare() {
  var tree = curTree();
  if (!tree || !state.auth.enabled) return;
  var bid = tree.board.id;
  api('GET', '/api/boards/' + bid + '/members').then(function (members) {
    var vis = tree.board.visibility || 'public';
    var rows = (members || []).map(function (m) {
      var who = m.email || m.name || m.user_id;
      return '<div class="share-row"><span title="' + esc(m.user_id) + '">' + esc(who) + '</span>' +
        '<select data-mrole="' + m.user_id + '"><option value="viewer"' + (m.role === 'viewer' ? ' selected' : '') + '>viewer</option>' +
        '<option value="editor"' + (m.role === 'editor' ? ' selected' : '') + '>editor</option></select>' +
        '<button data-mrm="' + m.user_id + '">Remove</button></div>';
    }).join('') || '<div class="hint">No members yet — only you (owner) can see this board.</div>';
    openDialog('Share: ' + tree.board.title,
      '<label>Visibility<select data-vis><option value="public"' + (vis === 'public' ? ' selected' : '') + '>public — anyone with the link</option>' +
      '<option value="private"' + (vis === 'private' ? ' selected' : '') + '>private — only you + members</option></select></label>' +
      '<div data-rows>' + rows + '</div>' +
      '<label>Invite by email (they log in once first)<input type="text" data-invite placeholder="teammate@example.com"></label>' +
      '<div style="margin-top:6px;text-align:right"><button data-invite-btn>Invite as viewer</button></div>',
      function (ov) {
        ov.querySelector('[data-vis]').addEventListener('change', function (e) {
          var sel = e.target;
          api('PATCH', '/api/boards/' + bid, { visibility: sel.value }).then(function (b) {
            // In-place apply: tabs, cache and this dialog share the board.
            applyBoard(b);
            if (state.boardId === bid) render();
          }).catch(function () {
            sel.value = tree.board.visibility || 'public';
            dlgErr(ov, 'Visibility change failed — still ' + (tree.board.visibility || 'public') + '.');
          });
        });
        ov.querySelectorAll('[data-mrole]').forEach(function (sel) {
          var prev = sel.value;
          sel.addEventListener('change', function () {
            api('PATCH', '/api/boards/' + bid + '/members/' + sel.dataset.mrole, { role: sel.value })
              .then(function () { prev = sel.value; })
              .catch(function () { sel.value = prev; dlgErr(ov, 'Role change failed.'); });
          });
        });
        ov.querySelectorAll('[data-mrm]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            api('DELETE', '/api/boards/' + bid + '/members/' + btn.dataset.mrm).then(function () {
              closeDialog(); openShare();
            }).catch(function () { dlgErr(ov, 'Remove failed.'); });
          });
        });
        ov.querySelector('[data-invite-btn]').addEventListener('click', function () {
          var email = ov.querySelector('[data-invite]').value.trim();
          if (!email) return;
          api('POST', '/api/boards/' + bid + '/members', { email: email, role: 'viewer' }).then(function () {
            closeDialog(); openShare();
          }).catch(function () { dlgErr(ov, 'Invite failed (that email has no login yet?).'); });
        });
      });
  }).catch(function () { showError('Share unavailable', 'Share needs board-owner access.'); });
}
