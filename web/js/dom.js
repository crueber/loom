/* Cached DOM element references. */
export const boardEl = document.getElementById('board');

export const boardsEl = document.getElementById('boards');

export const creatorEl = document.getElementById('creator');

export const topbarCtl = document.getElementById('boardctl');

export const topbarEl = document.getElementById('topbar');

// OSS-85: mobile dual-hamburger nav — left opens the board list, right
// opens board controls + Settings. State lives on body dataset so CSS
// panels show/hide without re-render (render() rebuilds tabs only).
// Desktop (>700px) keeps the inline navbar; toggles are display:none.
export const navLeft = document.getElementById('nav-left');

export const navRight = document.getElementById('nav-right');

export const authBtn = document.getElementById('auth-btn');

export const settingsBtn = document.getElementById('settings-btn');

// ---- Unified user menu (OSS-169, OSS-173): one dropdown in .actions ----
// Signed-in avatar or "Menu"; native buttons/selects so Tab works.
export const userMenuBtn = document.getElementById('usermenu-btn');

export const userMenuPop = document.getElementById('usermenu-pop');
