# Frontend modules

The frontend is native ES modules served as written — no bundler, no
transpiler, no npm dependencies. `web/app.js` is the entry; feature code
lives in `web/js/*.js`. The Go server (`cmd/loom`) generates the import
map and the preloads at startup, so a new module needs no shell edit.

```
web/index.html     shell template: bootstrap slot, /*__IMPORTMAP__*/, <!--__MODULEPRELOAD__-->
web/app.js         entry: boot, cache-first paint, composition root
web/js/*.js        feature modules (flat, one level)
web/js/package.json {"type":"module"} marker for the Node tests
web/sw.js          service worker: versioned-asset cache + offline shell
```

## Module map

Bare specifiers `loom/<name>` resolve to `/js/<name>.js` (plus `?v=<hash>`
in a deployed serve).

| Module | Role |
|--------|------|
| `state` | Shared `state`/`ui` objects, localStorage keys, static config (`SWATCHES`, `COL_PRESETS`, `BG_DEFAULT`). No DOM, no imports. |
| `dom` | Cached `getElementById` references for the shell. No imports. |
| `data` | Data layer: escaping, markdown (`md`), model normalization, localStorage cache, JSON API (`api`), tree/card/block/todo lookups. Imports `state`. |
| `html` | Pure HTML string builders (`cardHTML`, `blockHTML`, `todoListHTML`, …). No DOM access, Node-testable. Imports `data`. |
| `dialogs` | Shared overlay primitives (`openDialog`/`closeDialog`, confirm, error, toast, image-URL check, focus trap). Imports `data`. |
| `render` | Board render (`render`), card-scoped refresh (`refreshCardDOM`, `syncCard`, `removeCardDOM`), paint hooks. Imports `data`, `dom`, `editing`, `html`, `state`. |
| `editing` | Inline editing and commit handlers for notes, link titles, todos. Imports `data`, `dom`, `nav`, `render`. |
| `nav` | Board tabs/navigation, board/column lifecycle, creation forms, deep links, `revalidate`, v1 import. Imports `data`, `dialogs`, `dom`, `editing`, `layout`, `render`, `settings`, `state`. |
| `layout` | Column resize/pan/fold animation and the column options menu. Imports `data`, `dom`, `editing`, `nav`, `render`, `state`. |
| `dnd` | HTML5 drag-and-drop for cards, columns, blocks, navbar copy/move. Imports `data`, `dialogs`, `dom`, `nav`, `render`, `state`. |
| `interactions` | Board-wide delegated click/input/keyboard handlers. Imports most feature modules plus `state`. |
| `settings` | Preferences, Settings dialog, Share dialog. Imports `account`, `data`, `dialogs`, `nav`, `render`, `state`. |
| `account` | Auth status, avatar, unified user menu, private-data purge. Imports `data`, `dialogs`, `dom`, `nav`, `render`, `settings`, `state`. |

`web/app.js` imports the side-effect modules (`account`, `dialogs`, `dnd`,
`editing`, `interactions`, `layout`, `nav`, `render`, `settings`) so their
delegated listeners attach, then wires `setPaintHooks({ paintUserMenu,
fitBoardTabs })` so `render` can call back into feature modules without
importing them.

## Dependency direction

Leaves: `state`, `dom`, `data`, `html` (`dialogs` only depends on `data`). Feature modules may
import the leaves freely, and `app.js` is the only composition root.

A few cycles between tightly coupled features are deliberate and safe in
ESM because only function bodies cross them, never top-level exported
values at load time:

- `render` ↔ `editing` (refresh a card while an editor is open)
- `nav` ↔ `editing` (focus an editor after navigation)
- `nav` ↔ `settings`, `account` ↔ `settings`, `account` ↔ `nav`
  (dialogs open flows that navigate or re-render)
- `nav` ↔ `layout` (navigation reads `animationsOn`; column flows close the
  nav and create/delete columns)

Prefer a hook (`setPaintHooks`) or a callback parameter over adding a new
cycle. Keep top-level side effects (listener attachment) in the module
that owns the DOM it binds.

## Adding a module

1. Create `web/js/<name>.js` (flat: `moduleNames` reads one level and
   ignores directories).
2. Import it as `loom/<name>`; import its dependencies the same way.
3. Nothing else. `cmd/loom` lists the directory at startup, injects
   `loom/<name>` → `/js/<name>.js` into the import map, adds a
   `modulepreload`, and the budget gate and cache hash pick the file up
   automatically.

Constraints:

- No npm imports, no build output, no subdirectories under `web/js/`.
- Every module is preloaded on first paint, so it counts against the
  JS budget (see below).
- Keep DOM-free helpers (`html`, `data` model functions, `state`) free of
  DOM access so the Node unit tests can import them.

## Why no bundler

- **Single binary, no toolchain.** The Go server ships `web/` as-is; the
  Dockerfile needs only Go. No node_modules, no lockfile, no build order.
- **Readable diffs and debugging.** What runs in the browser is what is
  committed; devtools stack traces point at source lines.
- **Deploy safety without a manifest.** The import map is generated from
  the same `web/js/*.js` set the budget gate globs and the asset hash
  covers, so the three can never disagree.
- **Tradeoff:** there is no tree-shaking or minification, so unused code
  costs bytes and request count grows with module count. `modulepreload`
  links (one per module, in the shell head) let the browser fetch the
  modules in parallel with the entry, and the summed budget gate keeps the
  total honest.

## Cache and versioning

- `assetVersion` SHA-256s `web/app.js`, every `web/js/*.js` (sorted), and
  `web/styles.css`, and truncates to 12 hex chars.
- `versionedShell` rewrites the entry and stylesheet URLs, the generated
  import map entries, and every `modulepreload` href to carry
  `?v=<hash>`. The bytes changing is the only thing that changes the
  hash, so a deploy self-invalidates. With no hash (missing assets) the
  shell is served unversioned and still usable.
- Static handler (`cmd/loom/main.go`): any request with `?v=` is served
  `Cache-Control: public, max-age=31536000, immutable`; unversioned
  requests (including `/app.js`, `/js/*.js`, `/styles.css`) are
  `no-cache`, so a refresh always reaches the deploy.
- `web/sw.js` (`CACHE_REV = 'v7'`) splits caching into:
  - **Never cached:** `/api/*` and `/avatar/*` pass straight through; `GET`
    navigations are network-only. A successful navigation whose
    response is `text/html` is read once, its inline
    `window.__BOOTSTRAP_DATA__` is replaced with `null`, and only that
    template is stored under the synthetic key `/__loom_shell__` (never
    `/`) in the current deploy's asset cache. `install` seeds that
    template from the served page, so the worker has a fallback from the
    moment it activates rather than from the next successful navigation.
    A navigation whose fetch fails is retried once (300ms) before the
    fallback is used; the fallback serves the newest stored template, or,
    when none is stored yet, a `200` `no-store` page with a Reload button.
    A fallback is never a `5xx`: a status code is not an outage signal.
  - **Cache-first:** versioned `/js/*`, `/app.js` and `/styles.css`
    (`?v=` present) live in `loom-v7-assets-<ver>`;
    `/manifest.json` lives in `loom-v7-base` (precached on install);
    `/images/*` and `/icons/*` live in `loom-v7-media` (images trimmed to
    the newest 300).
  - **Pass-through:** unversioned `/js/*`, `/app.js` and `/styles.css` are
    left to the network entirely — a cached module must never pair with a
    fresh entry and skew the version graph.
- Rotation: `activate` deletes every cache whose name does not start with
  `loom-v7-` (this also drops pre-v7 caches that held pages/API data).
  Each new deployed shell prunes older `loom-v7-assets-*` caches, so only
  the newest asset graph stays pinned. Bump `CACHE_REV` when the shell
  contract changes; old revisions are purged on activate.
- A shell served without a `?v=` hash (e.g. `assetVersion` returned `''`
  because files were missing) is not stored as a template (`versionOf`
  returns `''`): the offline shell exists only for hashed serves.

## Boot and session gate

`web/app.js` paints from `localStorage` (v2 board cache, with a v1
migration in `loadCache`) and uses `__BOOTSTRAP_DATA__` as the cold-start
seed. `account.js` keeps a session hint in `loom.auth.v1`
(`{enabled, uid}`).

- A cached board set is **unproven** when the hint says auth is enabled
  and names a user, or when the server withheld the bootstrap board
  (anonymous/private). In that case boot renders only a "Verifying your
  session…" gate, blanks `state.boards`/`trees`, and calls
  `refreshAuth({deferRender: true})`; it paints the cache only after
  `GET /api/auth/status` succeeds, then revalidates in the background. A
  failed check leaves a "Can't verify your session" panel with Retry.
- `refreshAuth` compares the previous and next status plus the hint, and
  calls `clearPrivateData()` when the session was lost, the user
  switched, or the cache cannot be attributed to a verified session.
  `clearPrivateData` resets in-memory state, removes `loom.cache.v2`,
  `loom.cache.v1` and the board order key, writes an empty cache, and
  deletes every Service Worker cache named `loom-*`.
- API reads use `fetch(..., {cache: 'no-store'})`. A `401` dispatches
  `loom:unauthorized`, which re-checks auth and revalidates. Sign-out and session loss
  clear localStorage and the media cache (`loom-*-media`), which is the only cache
  holding user data; the manifest and the per-deploy asset caches (code plus the
  bootstrap-stripped shell) stay, so a signed-out browser still has an offline
  fallback. Sign-out
  posts `/api/auth/logout` and then refreshes status, clearing private
  data if the new status cannot be confirmed.

## Tests

The server is not needed for unit tests, and no npm install is required:

```sh
node --import ./tests/js/resolve.mjs --test tests/js/*.test.js
sh scripts/dom-test.sh
```

- `tests/js/resolve.mjs` registers a Node module-resolution hook (Node ≥
  22.15, `module.registerHooks`) mapping `loom/<name>` to
  `../web/js/<name>.js`; `web/js/package.json` (`{"type":"module"}`)
  makes those files load as ESM.
- `scripts/dom-test.sh` starts the server on a scratch SQLite DB and a
  free port, drives headless Chromium over CDP with Node's built-in
  WebSocket, and prints `SKIP` (exit 0) when no Chromium binary is
  present.
- CI (`.forgejo/workflows/ci.yml`) runs the unit tests in the `js-tests`
  job on `node:22-bookworm`; the Go job also runs the budget gate.

## Budget

`scripts/budget-check.sh` gzips `web/app.js` + `web/js/*.js` and fails
over 50KB total (`BUDGET_KB` overrides). The sum is deliberate: splitting
a file must not hide bytes behind the entry, and every module is part of
the first paint. Editor/drag/upload extras that only some users touch
still belong somewhere cheap if the total starts pressing the limit.
