/* Unit tests for the DOM-free helpers in web/js/dialogs.js — the Tab-wrap
 * index math behind the modal focus trap and the image URL scheme guard. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { nextFocusIndex, safeImageURL } from 'loom/dialogs';

test('nextFocusIndex wraps Tab and Shift-Tab inside the dialog', () => {
  assert.equal(nextFocusIndex(3, 0, false), 1);
  assert.equal(nextFocusIndex(3, 2, false), 0);
  assert.equal(nextFocusIndex(3, 0, true), 2);
  assert.equal(nextFocusIndex(3, 2, true), 1);
  // Focus outside the list (e.g. document.body) enters at the edge.
  assert.equal(nextFocusIndex(3, -1, false), 0);
  assert.equal(nextFocusIndex(3, -1, true), 2);
  // No focusable controls: no index to move to.
  assert.equal(nextFocusIndex(0, 0, false), -1);
});

test('safeImageURL allows http(s) and /images/ uploads only', () => {
  assert.equal(safeImageURL('https://example.com/a.png'), 'https://example.com/a.png');
  assert.equal(safeImageURL('  http://example.com/b.jpg '), 'http://example.com/b.jpg');
  assert.equal(safeImageURL('/images/abc/thumb'), '/images/abc/thumb');
  assert.equal(safeImageURL('javascript:alert(1)'), '');
  assert.equal(safeImageURL('data:image/png;base64,AAAA'), '');
  assert.equal(safeImageURL('//evil.example/a.png'), '');
  assert.equal(safeImageURL('/other/a.png'), '');
  assert.equal(safeImageURL(''), '');
  assert.equal(safeImageURL(null), '');
});
