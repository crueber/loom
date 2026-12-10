/* Unit tests for web/js/state.js — storage keys, static config, state shape.
 * Pure data: no DOM, no browser APIs. */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BG_DEFAULT,
  COL_PRESETS,
  LS_BOARDORDER,
  LS_KEY,
  LS_OLD,
  LS_PREFS,
  LS_WIDTHS,
  SWATCHES,
  state,
  ui,
} from 'loom/state';

test('localStorage keys are stable (renaming one drops user data)', () => {
  assert.equal(LS_KEY, 'loom.cache.v2');
  assert.equal(LS_OLD, 'loom.cache.v1');
  assert.equal(LS_WIDTHS, 'loom.colwidths.v1');
  assert.equal(LS_BOARDORDER, 'loom.boardorder.v1');
  assert.equal(LS_PREFS, 'loom.prefs.v1');
});

test('shared state carries the board/tree maps and selection', () => {
  assert.deepEqual(state, { boards: [], trees: {}, boardId: null });
  assert.ok('boardMenuOpen' in ui);
  assert.ok('colPop' in ui);
  assert.ok('panMovedAt' in ui);
  assert.ok('foldTimer' in ui);
});

test('Paper is an explicit background, never the empty string', () => {
  assert.equal(BG_DEFAULT, 'paper');
  assert.deepEqual(
    SWATCHES.map((s) => s.id),
    ['paper', 'honey', 'sage', 'sky', 'rose', 'slate'],
  );
  assert.deepEqual(
    SWATCHES.map((s) => s.name),
    ['Paper', 'Honey', 'Sage', 'Sky', 'Rose', 'Ink'],
  );
  assert.ok(SWATCHES.every((s) => s.id !== ''), 'no empty swatch id (white-theme bug)');
});

test('column color presets are 12 unique #rrggbb values', () => {
  assert.equal(COL_PRESETS.length, 12);
  assert.equal(new Set(COL_PRESETS).size, 12);
  for (const c of COL_PRESETS) assert.match(c, /^#[0-9a-f]{6}$/i);
});
