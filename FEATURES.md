# Loom features

Every Chris-requested feature, one terse bullet each.
Pending = requested but not yet built on this branch.

## Boards & columns

- Boards hold ordered columns; navbar switcher; the open board is deep-linkable (`#/b/<id>`).
- Columns hold ordered cards; per-column collapse toggle with a quick (~190ms) width-glide animation and a per-user Animations switch in Settings General (default on; honors reduced-motion).
- Add board / add column from navbar (appends at end).
- Delete board from the user menu (UI confirm modal; removes its columns/cards).
- Column header ▾ menu (right side): color swatches first (per-column theme wash + accent border), Rename second, separator, Delete last (UI confirm modal; removes its cards); header click toggles collapse; menu hidden on collapsed rails; header ink balanced left/right (12px/6px pads, zero title bleed, flush resize, slim ▾ button).
- Columns resize by dragging the header handle (widths persist locally); double-click the handle resets to the standard width.
- Collapsed rails: name hover shrinks to text; clicking empty rail space expands the column; rail background reuses the header color wash; adjacent rails share one theme-aware hairline divider (no bright seam on dark themes).
- Board backgrounds + swatch picker; new boards inherit the current board's background (server persists POST background, unknown ids fall back to paper).
- Navbar tabs fit dynamically: however many boards fit beside the right zone (breathing room preserved) show as tabs with the active board always visible; the rest collapse into the ▾ overflow menu.

## Cards & blocks

- Cards hold ordered blocks: link, note (markdown), todo, image.
- Link blocks show DDG icon + host with letter-tile fallback; a bare host pasted without a scheme (`example.com`, `example.com:8080`) gets `https://` prepended on add; new links take the page's own `<title>` as their name (server fetch via `/api/linkmeta`, SSRF-guarded, URL fallback on failure); card links open in same tab (workspace); the title line edits via a hover pencil (card PATCH, card-scoped refresh; a rename always wins over the fetched title), the domain line is display-only.
- Link icons served locally via `GET /icons/{host}.ico` (server-cached DDG ip3, 7-day TTL); hosts with no upstream icon get a generated letter tile (HTTP 200, never a 404, so consoles stay clean).
- Image blocks via upload (jpeg/png/gif, 12MB) or URL.
- Inline note editing in place; blur commits, Enter saves, Shift/Ctrl/Cmd+Enter inserts a newline; text blocks carry the same hover × remove affordance as link/image blocks (card PATCH, positions reindexed).
- Empty notes render nothing (no "+ add text" placeholder); toolbar Add-note focuses a fresh editable note.
- Markdown renders; re-edit shows raw text.
- Markdown note headers: `#`/`##`/`###` render as three distinct sizes (h4+ stays plain text); `-`/`*` unordered and `1.`/`1)` ordered lists render as `<ul>`/`<ol>`; `---`/`===`/`***` lines render as `<hr>`.
- Card toolbar appears on hover/focus and hides while any text is being edited (or the link composer is open) so it never covers the text field; card delete asks via the shared confirm modal (Esc/Cancel deletes nothing), except empty cards (no entries) which delete immediately; a checked todo counts as content even with empty text.
- Shared confirm modal (confirm + text-input modes) replaces native confirm/prompt/alert for deletes, board rename, and errors.
- Compact add: + card per column; + link/note/image per card; Add-note always appends a new note at the card bottom and focuses it (never an existing note); add clicks update only that card, never a full-board rebuild, so icon-less link favicons never blink.
- Cards drag within/across columns with before-card drop hints (card move path); dropping on the navbar board strip copies/moves to another board.
- Blocks drag via slim handle parked in the card's left padding to reorder within/across cards (card PATCH persists); blocks keep symmetric full-width layout, never covering icons/checkboxes.
- Block drop zones cover the whole block: hovering any part shows the before/after line (handle stays the drag source).
- Open columns hug content (no tall empty slab); lane background below + add card pans the strip; column reorder starts from the header only so pan is never hijacked.
- Board overflow menu sits outside the tab scroller (never clipped), listing the boards hidden by the dynamic tab fit with reorder controls.
- Todo-list blocks: one block = one checklist (items array); Enter adds items in-list and focuses the new row ready to type, Up/Down moves between todo rows in the card (caret at end), Escape exits, checkbox toggles via card PATCH; toggling an empty-text row removes the row instead of checking it; background sync never steals todo focus, Todo… placeholder never edits as text; render blurs-before-rebuild so Enter never strands focus (re-entrancy guard); moving between todos or Escape-cancelling a non-empty row touches no favicon <img> (in-place restore, no board rebuild).
- Single-card text edits (note commit changed/unchanged, todo commit/Enter-chain/empty-delete, checkbox toggle, background card sync) refresh only that card via `refreshCardDOM` — other cards' link favicon nodes survive, so icon-less links never blink; card/column/block deletes also touch only their own DOM (no success revalidate-render), so deletes never flash the board; full `render()` stays for board structural changes and error recovery only.
- A single open column focuses to reading width (680px, centered); collapsing back restores the normal lanes.

## Navigation & chrome

- Single navbar: brand, boards, + board, + column.
- Mobile navbar: hamburger toggles at both topbar edges — left opens the board list, right opens board controls + Settings.
- Topbar right zone holds one user menu (server-generated DiceBear Landscape avatar via the official dicebear-go library, byte-identical to the old API output for the same stored seed, Menu button when anonymous) with Share/Themes/Settings/Delete/Login-Logout — Share + swatches no longer sit in #boardctl.
- Settings General renames the current board (empty/unchanged is a no-op; disabled with a hint when no board is open).
- Settings opens as a sidebar modal (General/Data/Account/Admin; language is an EN placeholder, v1 import lives in Data); theme + language persist locally and sync via GET/PUT /api/me/prefs when signed in.
- Board scrolls horizontally; near-full-width columns under 700px.
- Thin theme-aware scrollbars; the horizontal canvas scrollbar sits at the window bottom while tall lanes scroll internally.
- Accessibility: AA text/UI contrast tokens (muted, danger, field borders, drop hints), visible `:focus-visible` rings on cards/blocks/headers/menus, non-color selected theme/column swatches, native horizontal touch swipe on the strip, ≥24px block actions on coarse pointers, and reduced-motion covers every transition.
- Reversible deletes show a bottom-center Undo toast (inverted ink/bg surface, ≥24px action, token focus ring); the block drag handle and column ▾ menu are ≥24px targets with visible focus/expanded states.
- Drag card/block-handle/column-header onto the navbar board strip opens a copy/move-to-board dialog (existing APIs only, create-then-delete).

## Data & performance

- SQLite for .db/.sqlite/.sqlite3; JSON file otherwise; empty = in-memory.
- SQLite writes use immediate transactions, MAX+1 position assignment, atomic user upsert, server-minted block ids on collision, snapshot-consistent `GetTree`, startup migrations that fail loudly on unexpected errors, and a 500-row icon-cache cap; images gain optional board binding plus prune/delete helpers.
- v1 legacy JSON importer.
- v1 import dedupes links on normalized URL (first wins, order kept).
- Cache-first instant load: localStorage paint, bootstrap seed, background revalidate.
- Offline app-shell via service worker; lazy images.
- Privacy-safe cache: the service worker never stores `/` (inline bootstrap) or `/api/*`, keeps only a bootstrap-stripped shell template plus immutable `?v=` assets (rotated per deploy), and boot paints cached boards only after `/api/auth/status` proves the session; sign-out/session loss purges localStorage and the media cache (the only SW cache holding user data), keeping the offline shell and the immutable asset caches.
- Shell assets carry a server-stamped content hash (`?v=`), so a fresh deploy can never serve stale JS/CSS; navigations are network-only and retried once before the offline fallback, which serves a bootstrap-stripped shell template seeded at install, or a 200 Reload page (never a 5xx) when nothing is stored yet; a signed-out shell counts as a storable template.
- Frontend is native ES modules (`web/app.js` entry + `web/js/*`) wired by a server-generated import map — no bundler/build step, no UX change.
- API reads are network-only (`cache: no-store`, never SW-cached) so every reload paints server truth.
- JS budget ≤50KB gzip summed over the entry + modules (`scripts/budget-check.sh` prints the live figure); first-paint probe `__LOOM_FIRST_PAINT_MS` (navigation start → board paint).
- Failed client mutations (card sync, rename, background, fold, share, logout) surface an error and roll the optimistic UI back; column accents are hex-validated via CSSOM, and prefs PUTs are last-write-wins.

## Access & auth

- Optional OIDC login (Authorization Code + PKCE, stdlib-only), configured from the UI Settings dialog; off by default = open single-user mode.
- Boards are public or private (new boards private when auth is on); per-board share dialog with viewer/editor invites + roles.
- First OIDC sign-in claims legacy unowned boards once (idempotent backfill flag; owned boards untouched; unwired — no caller yet).
- Admin Test connection button POSTs unsaved issuer/client ID to /api/auth/test (discovery-only, persists nothing).
- OIDC login syncs the admin bit from the verified `groups` claim (`admin` exact match; first user bootstraps admin; sole-admin guard blocks last demote; demotion revokes that user's sessions).
- Admin OIDC pane shows the effective callback URL plus an optional public base URL override (trailing slash trimmed, non-http(s) rejected).
- Login-required Looms show anonymous visitors a dedicated page (no navbar, Login button) instead of an empty board.
- Hardening: link-title/icon fetches are allowlist-only (global unicast, ports 80/443), rate-limited with a bounded icon failure cache and raster-only icons (no SVG, auth-gated when auth is on); v1 import rejects unknown versions/oversized payloads; the JSON store writes 0600 files inside a 0700 dir.
- Link/image rendering escapes every attribute and emits only http(s)/mailto/tel links plus http(s)/site-relative `/images/` sources; a 401 API response fires `loom:unauthorized` and drops the local signed-in flag.
- Editing/a11y pass: Escape cancels inline edits (notes, link and board/column titles), dialogs trap focus and restore it to the trigger, column headers and block handles are keyboard controls (Alt+Arrow moves cards/blocks), block deletes offer an announced Undo, and image URLs are restricted to http(s) or `/images/`.
- Security hardening (audit): OIDC settings/test are admin-only (loopback or `LOOM_SETUP_TOKEN` bootstrap only on a fresh install), auth settings fail closed, login requires a configured public URL plus an https issuer and a state cookie, card moves and image serving honor board ACLs, card/board/import writes reject `javascript:`/`data:` URLs and oversized bodies, and API/shell responses send CSP + nosniff/frame/referrer headers, with `/sw.js` carrying `default-src 'self'` so the service worker can reach the network (a deny-all policy on the worker makes every navigation fall back to the offline page).
- Hardened container: runtime is non-root uid 10001 (owns `/data`), base images pinned by tag+digest, `.dockerignore` keeps the build context to source; CI runs the headless DOM suite as a real gate (`LOOM_REQUIRE_CHROME=1`, Chromium installed in the job).
- Block drag handles are 24x24 and sit wholly inside the card's left gutter (always pointer-active, dimmed on desktop and brighter on touch/hover), so blocks drag without clipping or stealing clicks from the card edge.
- Auth refresh only guards `/api/` responses (in-flight reads retry once instead of failing asset fetches), and `LOOM_PUBLIC_URL` seeds an empty OIDC public base URL so login works on a fresh container.
