/* Shared state, storage keys, and static config. No DOM access (Node-testable). */
export const LS_KEY = 'loom.cache.v2';

export const LS_OLD = 'loom.cache.v1';

export const LS_WIDTHS = 'loom.colwidths.v1';
 // Column widths (colId -> px) persist in localStorage only.
// Tab order override: boards missing from the array keep server order after.
export const LS_BOARDORDER = 'loom.boardorder.v1';

export const state = { boards: [], trees: {}, boardId: null };
export const ui = { boardMenuOpen: false, colPop: null, panMovedAt: 0, foldTimer: null };

// Item 11 (white theme bug): Paper is an explicit 'paper' theme, never ''.
// Root cause was SWATCHES id '' + CSS dark-mode guard keyed on "paper",
// so selecting Paper left data-bg="" and the prefers-color-scheme:dark
// rule kept applying. Empty/legacy values normalize to 'paper' on read.
export const BG_DEFAULT = 'paper';


export const SWATCHES = [
  { id: 'paper', name: 'Paper' },
  { id: 'honey', name: 'Honey' },
  { id: 'sage', name: 'Sage' },
  { id: 'sky', name: 'Sky' },
  { id: 'rose', name: 'Rose' },
  { id: 'slate', name: 'Ink' },
];


// OSS-129 column header menu: color swatches first (round 3 item 4
// presets + custom color, no submenu), Rename second (focuses the
// coltitle inline edit), separator, Delete last (OSS-96 confirm-gated
// deleteColumn path). Persists color via the existing column PATCH.
export const COL_PRESETS = ['#4c8dff', '#7aa5d8', '#00838f', '#4d7831', '#8fae85', '#697374',
  '#a96800', '#e8b96a', '#d8969c', '#c0392b', '#6b3d7d', '#37474f'];

// ---- User prefs (OSS-83, OSS-158): localStorage cache, server truth
// when signed in. {theme, language, animations}; 401/offline keeps local.
export const LS_PREFS = 'loom.prefs.v1';
