import { api, curTree, esc, getPrefs, isAPIRequest, normBg, saveCache, setPrefs } from 'loom/data';
import { showError } from 'loom/dialogs';
import { authBtn, settingsBtn, userMenuBtn, userMenuPop } from 'loom/dom';
import { deleteBoard, revalidate, setBoardBackground } from 'loom/nav';
import { render } from 'loom/render';
import { applyPrefsAnimations, applyPrefsTheme, openSettings, openShare, savePrefs } from 'loom/settings';
import { LS_BOARDORDER, LS_KEY, LS_OLD, SWATCHES, state } from 'loom/state';

state.auth = { enabled: false, requireAuth: false, authenticated: false, user: null };
state.authGen = 0;

var LS_AUTH = 'loom.auth.v1';

export function authUid(user) {
  return user ? (user.sub || user.email || user.name || '') : '';
}

export function authHint() {
  try {
    var h = JSON.parse(localStorage.getItem(LS_AUTH) || 'null');
    if (h && typeof h === 'object') return { enabled: !!h.enabled, uid: h.uid || '' };
  } catch (e) {}
  return null;
}

function setAuthHint(a) {
  try {
    localStorage.setItem(LS_AUTH, JSON.stringify({ enabled: !!a.enabled, uid: a.authenticated ? authUid(a.user) : '' }));
  } catch (e) {}
}

export function clearPrivateData() {
  state.boards = [];
  state.trees = {};
  state.boardId = null;
  try {
    localStorage.removeItem(LS_KEY);
    localStorage.removeItem(LS_OLD);
    localStorage.removeItem(LS_BOARDORDER);
  } catch (e) {}
  saveCache();
  purgeLoomCaches();
}

// Cache Storage holds three kinds of thing: the media cache (the user's own
// uploaded images), the base cache (the manifest) and the per-deploy asset
// caches (immutable code plus the bootstrap-stripped offline shell). Only the
// media cache carries user data, so only that one goes. Deleting the rest left
// a signed-out browser with no offline fallback at all, which is the state
// that produced the "no cached shell" page on 2026-12-05.
function purgeLoomCaches() {
  if (typeof caches === 'undefined') return Promise.resolve();
  return caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) {
      return k.indexOf('loom-') === 0 && k.indexOf('-media') >= 0;
    }).map(function (k) { return caches.delete(k); }));
  }).catch(function () {});
}

export function refreshAuth(opts) {
  var hint = authHint();
  return api('GET', '/api/auth/status').then(function (s) {
    var prev = state.auth || {};
    var next = { enabled: !!s.enabled, requireAuth: !!s.require_auth, authenticated: !!s.authenticated, user: s.user || null };
    var uid = authUid(next.user);
    var prevUid = prev.authenticated ? authUid(prev.user) : '';
    var lost = !!prev.authenticated && !next.authenticated;
    var switched = !!(next.authenticated && ((prev.authenticated && prevUid && uid && prevUid !== uid) || (hint && hint.uid && hint.uid !== uid)));
    var unprovenCache = !next.authenticated && !!next.enabled && ((hint && !!hint.uid) || !hint || !hint.enabled);
    if (lost || switched || unprovenCache) clearPrivateData();
    state.auth = next;
    if (prev.authenticated !== next.authenticated || prevUid !== uid) {
      state.authGen = (state.authGen || 0) + 1;
    }
    setAuthHint(next);
    if (!(opts && opts.deferRender)) {
      paintAuth(); render();
    }
    if (state.auth.authenticated) {
      api('GET', '/api/me/prefs').then(function (p) { setPrefs(p); applyPrefsTheme(); applyPrefsAnimations(); }).catch(function () {});
    } else {
      applyPrefsTheme(); applyPrefsAnimations();
    }
    return next;
  }).catch(function (err) {
    if (typeof console !== 'undefined' && console.warn) console.warn('loom: auth status unavailable', err);
    return null;
  });
}

function signOut() {
  fetch('/api/auth/logout', { method: 'POST' }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return refreshAuth();
  }).then(function (s) {
    if (!s) {
      var a = state.auth || {};
      state.auth = { enabled: !!a.enabled, requireAuth: !!a.requireAuth, authenticated: false, user: null };
      state.authGen = (state.authGen || 0) + 1;
      clearPrivateData();
      paintAuth(); render();
      showError('Signed out', 'The session status could not be confirmed. Cached boards were cleared.');
      return;
    }
    return revalidate();
  }).catch(function (err) {
    showError('Logout failed', 'You are still signed in (' + ((err && err.message) || 'network error') + '). Cached boards were not cleared.');
  });
}

var lastUnauthorized = 0;
if (typeof window !== 'undefined') window.addEventListener('loom:unauthorized', function () {
  var now = Date.now();
  if (now - lastUnauthorized < 1000) return;
  lastUnauthorized = now;
  refreshAuth().then(function (s) { if (s) revalidate(); });
});

// Reject fetch results that outlive the auth generation. Only /api/
// requests carry per-user state; assets, the manifest and the service
// worker pass through untouched so an auth refresh can never turn a
// plain asset fetch into a network failure.
var authGuardInstalled = false;
export function installAuthGuard() {
  if (authGuardInstalled || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  authGuardInstalled = true;
  var rawFetch = window.fetch;
  window.fetch = function (input, init) {
    if (!isAPIRequest(input)) return rawFetch.call(window, input, init);
    var gen = state.authGen || 0;
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    return rawFetch.call(window, input, init).then(function (res) {
      if (gen === (state.authGen || 0)) return res;
      // Identity moved while in flight. Re-issue idempotent reads once as
      // the new identity; never replay a write that may already have applied.
      if (method === 'GET' || method === 'HEAD') {
        var retryGen = state.authGen || 0;
        return rawFetch.call(window, input, init).then(function (again) {
          if (retryGen !== (state.authGen || 0)) {
            var stale = new Error('auth state changed');
            stale.staleAuth = true;
            throw stale;
          }
          return again;
        });
      }
      var err = new Error('auth state changed');
      err.staleAuth = true;
      throw err;
    });
  };
}
installAuthGuard();

export function paintAuth() {
  if (!authBtn || !settingsBtn) return;
  authBtn.style.display = 'none';
  authBtn.hidden = true;
  settingsBtn.style.display = 'none';
  settingsBtn.hidden = true;
  paintUserMenu();
}

export let userMenuOpen = false;

export function userSeed() {
  var u = (state.auth && state.auth.user) || {};
  return u.avatar_seed || u.email || u.sub || u.name || 'user';
}

export function avatarURL() {
  return '/avatar/' + encodeURIComponent(userSeed()) + '.svg';
}

export function wireAvatarFallback(img) {
  if (!img || img.tagName !== 'IMG') return;
  function tile() {
    if (!img.isConnected) return;
    var s = document.createElement('span');
    s.className = 'um-tile';
    s.setAttribute('aria-hidden', 'true');
    s.textContent = (userSeed().charAt(0) || 'U').toUpperCase();
    img.replaceWith(s);
  }
  img.addEventListener('error', tile);
  if (img.complete && img.naturalWidth === 0) tile();
}

export function anchorUserMenu() {
  if (!userMenuOpen || !userMenuBtn || !userMenuPop) return;
  var r = userMenuBtn.getBoundingClientRect();
  var pw = userMenuPop.offsetWidth || 230;
  var ph = userMenuPop.offsetHeight || 0;
  var left = Math.round(r.right - pw);
  left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
  var top = Math.round(r.bottom + 6);
  if (ph && top + ph > window.innerHeight - 8) top = Math.max(8, window.innerHeight - ph - 8);
  userMenuPop.style.left = left + 'px';
  userMenuPop.style.top = top + 'px';
}

export function setUserMenu(open) {
  userMenuOpen = open === undefined ? !userMenuOpen : !!open;
  if (userMenuBtn) userMenuBtn.setAttribute('aria-expanded', userMenuOpen ? 'true' : 'false');
  paintUserMenu();
  if (userMenuBtn && userMenuOpen && userMenuBtn.focus) { try { userMenuBtn.focus(); } catch (e) {} }
}

export function paintUserMenu() {
  if (!userMenuBtn || !userMenuPop) return;
  var a = state.auth || {};
  var tree = curTree();
  if (a.authenticated) {
    userMenuBtn.innerHTML = '<img data-avatar src="' + avatarURL() + '" alt="" width="26" height="26">';
    userMenuBtn.classList.add('is-avatar');
    var who = (a.user && (a.user.email || a.user.name)) || '';
    userMenuBtn.setAttribute('aria-label', 'Account menu' + (who ? ' (' + who + ')' : ''));
    userMenuBtn.title = 'Account menu' + (who ? ' (' + who + ')' : '');
    wireAvatarFallback(userMenuBtn.querySelector('[data-avatar]'));
  } else {
    userMenuBtn.textContent = 'Menu';
    userMenuBtn.classList.remove('is-avatar');
    userMenuBtn.setAttribute('aria-label', 'Menu');
    userMenuBtn.title = 'Menu';
  }
  if (!(userMenuOpen && userMenuPop.contains(document.activeElement))) {
    var prefs = getPrefs();
    var bg = tree ? normBg(tree.board.background) : '';
    var themeOpts = SWATCHES.map(function (s) {
      return '<option value="' + s.id + '"' + (prefs.theme === s.id ? ' selected' : '') + '>' + s.name + '</option>';
    }).join('');
    var html = '';
    if (a.authenticated) {
      var email = (a.user && (a.user.email || a.user.name)) || 'you';
      html += '<div class="um-account">Signed in as <b>' + esc(email) + '</b></div><div class="um-sep"></div>';
    }
    if (a.enabled && tree) {
      html += '<button class="um-item" data-um-share role="menuitem" title="Visibility + members">Share</button>';
    }
    html += '<div class="um-label" id="um-boardtheme">Board theme</div>';
    if (tree) {
      html += '<div class="swatches" role="group" aria-labelledby="um-boardtheme">' + SWATCHES.map(function (s) {
        return '<button data-bg="' + s.id + '"' + (bg === s.id ? ' class="on"' : '') +
          ' title="' + s.name + '" aria-label="' + s.name + ' background"><i class="sw sw-' + s.id + '"></i></button>';
      }).join('') + '</div>';
    } else {
      html += '<div class="hint">Open a board to theme it.</div>';
    }
    html += '<label class="um-label">Default theme<select data-um-ptheme>' + themeOpts + '</select></label>';
    html += '<div class="um-sep"></div>';
    html += '<button class="um-item" data-um-settings role="menuitem">Settings</button>';
    if (tree) {
      html += '<button class="um-item um-danger" data-um-delboard role="menuitem">Delete board</button>';
    } else {
      html += '<button class="um-item" disabled title="Open a board to delete it.">Delete board</button>' +
        '<div class="hint">Open a board to delete it.</div>';
    }
    html += '<div class="um-sep"></div>';
    if (a.authenticated) {
      html += '<button class="um-item" data-um-logout role="menuitem">Logout</button>';
    } else if (a.enabled) {
      html += '<button class="um-item" data-um-login role="menuitem">Login</button>';
    }
    userMenuPop.innerHTML = html;
  }
  if (userMenuOpen) { userMenuPop.removeAttribute('hidden'); anchorUserMenu(); }
  else userMenuPop.setAttribute('hidden', '');
}

if (userMenuBtn) userMenuBtn.addEventListener('click', function (e) {
  e.stopPropagation();
  setUserMenu();
});

if (userMenuPop) userMenuPop.addEventListener('click', function (e) {
  var t = e.target;
  if (!t.closest) return;
  if (t.closest('[data-um-share]')) { setUserMenu(false); openShare(); return; }
  var sw = t.closest('.swatches [data-bg]');
  if (sw) {
    setBoardBackground(sw.dataset.bg);
    var el = userMenuPop.querySelector('[data-bg="' + sw.dataset.bg + '"]');
    if (el && el.focus) { try { el.focus(); } catch (focusErr) {} }
    return;
  }
  if (t.closest('[data-um-settings]')) { setUserMenu(false); openSettings(); return; }
  if (t.closest('[data-um-delboard]')) { var id = state.boardId; setUserMenu(false); deleteBoard(id); return; }
  if (t.closest('[data-um-login]')) { window.location.href = '/api/auth/login'; return; }
  if (t.closest('[data-um-logout]')) {
    setUserMenu(false);
    signOut();
    return;
  }
});

if (userMenuPop) userMenuPop.addEventListener('change', function (e) {
  var sel = e.target && e.target.closest ? e.target.closest('[data-um-ptheme]') : null;
  if (!sel) return;
  var p = getPrefs(); p.theme = sel.value; savePrefs(p, null);
});

document.addEventListener('click', function (e) {
  if (!userMenuOpen) return;
  if (e.target && e.target.isConnected === false) return;
  var wrap = document.getElementById('usermenu');
  if (wrap && wrap.contains(e.target)) return;
  setUserMenu(false);
});

document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && userMenuOpen) {
    setUserMenu(false);
    if (userMenuBtn && userMenuBtn.focus) { try { userMenuBtn.focus(); } catch (escErr) {} }
  }
});

window.addEventListener('resize', anchorUserMenu);

document.addEventListener('scroll', anchorUserMenu, true);

if (authBtn) authBtn.addEventListener('click', function () {
  if (state.auth.authenticated) signOut();
  else window.location.href = '/api/auth/login';
});

if (settingsBtn) settingsBtn.addEventListener('click', openSettings);
