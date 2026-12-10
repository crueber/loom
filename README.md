<div align="center">

<img src="docs/social-preview.png" alt="Loom — a board that loads before you do" width="840">

[Quick Start](#quick-start) • [Features](#features) • [Configuration](#configuration) • [Usage](#usage-guide)

[Optional login](#optional-login) • [Demo data](#demo-data) • [Development](#development) • [Contributing](#contributing)

</div>

---

A self-hosted, minimal personal boards app for links and notes. Boards
hold columns, columns hold cards, and each card holds an ordered mix of
links, markdown notes, todo checklists, and images. One small Go binary,
no framework JavaScript (the frontend is native ES modules, no bundler),
your data in a single SQLite file.

[![Loom demo: a dark board, markdown notes, link cards, a new card, drag and drop, collapsing a column, then the light theme — click for the full-quality video](docs/demo.webp)](docs/demo.webm)

*Dark → light: notes, links, new cards, drag & drop, collapsing columns. Click for the video.*

---

### Features

- **Boards, columns, cards** — switch boards from the navbar; collapse
  columns into slim rails when you need focus.
- **Four block types per card** — `link` lists with auto-fetched site
  icons and page titles, `note` blocks with markdown (`#`/`##`/`###` headers, `-`/`*` and
  `1.`/`1)` lists, `---`/`===`/`***` rules, `**bold**`, `*italic*`,
  `` `code` ``), `todo` checklists
  (one block = one list, Enter adds the next item), and `image` blocks via
  upload or URL.
- **Drag and drop** — cards within and across columns, blocks via their
  handle, columns by their header; drop a card onto the navbar board
  strip to copy or move it to another board.
- **Inline everything** — click any text to edit, blur commits; compact
  `+ card` / `+ link` / `+ note` / `+ image` adders everywhere.
- **Board backgrounds + column colors** — six board themes (five light
  papers + Ink dark), per-column color washes that persist.
- **Import / export** — legacy v1 JSON importer (additive-only, link
  dedupe on normalized URL) plus a full v2 export for backups.
- **Optional login** — OpenID Connect, off by default. Turn it on from
  Settings and boards go private with per-board viewer/editor invites.
- **Fast + offline-friendly** — cache-first instant paint, service-worker
  app shell, lazy images.

### Built for performance

- **Lightweight** — single Go binary, stdlib `net/http`, SQLite.
- **Minimal footprint** — one Docker image, DB in a `/data` volume.
- **Small client** — initial JS ≤50KB gzipped, summed across the entry
  and every module (`sh scripts/budget-check.sh` prints the live number).
- **No build step** — native ES modules (`web/app.js` + `web/js/`) wired by
  a server-generated import map; no bundler, no npm, files served as written.
- **Instant load** — cache/seed → first paint target <100ms
  (instrumented as `window.__LOOM_FIRST_PAINT_MS`, navigation start →
  board paint, so judge it on a warm/cache load; measure in a live tab,
  never trust a quoted number).

---

## Quick Start

<details>
<summary><strong>🐳 Docker (recommended)</strong></summary>
<br>

```sh
docker build -t loom .
docker run -p 8080:8080 -v loom-data:/data loom
```

Or with Docker Compose — `compose.yaml` builds locally, while
`compose.ghcr.yaml` uses the prebuilt image (same `loom-data`
volume on port 8080 either way):

```sh
# Local build:
docker compose up --build -d

# Prebuilt GHCR image, no build:
docker compose -f compose.ghcr.yaml up -d

docker compose down
```

Open [http://localhost:8080](http://localhost:8080). Your database lives
in the `loom-data` volume (`/data/loom.db` inside the container).

The container runs as unprivileged uid/gid `10001`. A fresh named volume
is owned correctly automatically; if you reuse a volume created by an older
(root) image, or bind-mount a host directory, make it writable first:
`docker run --rm -v loom-data:/data --user root --entrypoint chown loom -R 10001:10001 /data`
(or `chown -R 10001:10001 <host-dir>`).

Prebuilt images publish with each GitHub release:
`ghcr.io/crueber/loom:latest` (plus `sha-<short-SHA>` and `X.Y.Z` tags).

<hr>
</details>

<details>
<summary><strong>🏃 Go run (local dev)</strong></summary>
<br>

```sh
# SQLite (same backend Docker uses):
go run ./cmd/loom --addr :8080 --data loom.db --web web

# JSON-file backend (zero dependencies, handy for hacking):
go run ./cmd/loom --addr :8080 --data loom-data.json --web web

# In-memory (no persistence, throwaway tests):
go run ./cmd/loom --addr :8080 --data "" --web web
```

On first run with an empty store, Loom seeds a `Home` board with a
`Start here` column and a welcome card, so a new tab is never empty.

<hr>
</details>

---

## Configuration

No config file. Server flags and optional environment variables are
below; theme, language, OIDC provider and login requirements live in the
**Settings dialog** — with one first-install exception described under
[Optional login](#optional-login).

| Flag | Default | Meaning |
|------|---------|---------|
| `--addr` | `:8080` | listen address |
| `--data` | `loom-data.json` | storage: `.db`/`.sqlite`/`.sqlite3` → SQLite, any other path → JSON file, empty → in-memory |
| `--web` | `web` | web assets directory |

Environment variables (optional):

| Variable | Meaning |
|----------|---------|
| `LOOM_SETUP_TOKEN` | One-time first-install token. Send it in the `X-Loom-Setup-Token` header to `/api/auth/settings` (`GET`/`PUT`) or `/api/auth/test` while auth is off and no admin exists; see [Optional login](#optional-login). |
| `LOOM_PUBLIC_URL` | Seeds an empty OIDC **Public base URL** at startup (e.g. `https://loom.example.com`). A value saved in Settings wins; login refuses to start until one is configured. |
| `LOOM_OIDC_INSECURE_HTTP=1` | Allow a plain-`http` OIDC issuer and discovered endpoints on loopback hosts only (`localhost`, `*.localhost`, loopback IPs). Development only; real providers must be `https`. |

The DOM-test knobs `LOOM_CHROME`, `LOOM_TMPDIR` and `LOOM_REQUIRE_CHROME`
are described under [Development](#development).

Every response carries `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`
and a Content-Security-Policy: deny-all for non-HTML responses, and a
`'self'` policy with per-response hashes for the app shell's inline
scripts.

Image uploads (jpeg/png/gif, ≤12MB) need the SQLite backend; the
JSON-file backend answers `501` for uploads.

---

## Optional login

Loom is open single-user software out of the box — no account, no
password. If you want private boards and sharing:

1. Open **Settings → Admin** and enter your OIDC issuer URL, client ID,
   and client secret (any OpenID Connect provider works). The issuer —
   and every endpoint in its discovery document — must be `https://`.
   Set **Public base URL** to the exact origin users reach, e.g.
   `https://loom.example.com`; the pane shows the callback URL built from
   it. Login answers `400 public_url must be configured before login`
   until it is set. A container can seed it with
   `LOOM_PUBLIC_URL=https://loom.example.com` (the pane can change it
   later).
2. Tick **Enable auth** and Save. Saving it requires an issuer, client ID
   and client secret. New boards become private automatically; existing
   boards stay public until you change them. Tick **Require login** too if
   even public boards should need a session. Once auth is enabled,
   `/api/auth/settings` (`GET` and `PUT`) and `/api/auth/test` require an
   authenticated **admin** session.
3. Sign in. With no admin yet, the first user to sign in becomes an admin;
   a provider `groups` claim containing the exact string `admin` also
   grants admin.
4. Use the per-board **Share dialog** to invite viewers/editors.

Sessions are server-side rows. The browser holds an opaque token in the
`loom_session` cookie: `HttpOnly`, `SameSite=Lax`, 30-day expiry, and
`Secure` whenever the request is TLS or the configured public base URL is
`https://`. Behind a TLS-terminating proxy, set the public base URL to
the `https` origin — `X-Forwarded-Proto` alone does not mark cookies
Secure. Theme + language prefs sync across your devices when signed in.

### First install without local access

On a fresh install auth is off and there is no admin, so no session can
prove who is configuring OIDC. `/api/auth/settings` (`GET`/`PUT`) and
`/api/auth/test` are then open only to a request that reached the server
directly over loopback: a loopback peer address with no
`X-Forwarded-For`, `X-Real-IP` or `Forwarded` header. A Docker
port-forward or a reverse proxy is **not** loopback, so configure those
with a one-time setup token instead:

```sh
docker run -p 8080:8080 -v loom-data:/data \
  -e LOOM_SETUP_TOKEN='choose-a-random-secret' \
  -e LOOM_PUBLIC_URL='https://loom.example.com' loom
```

Send that token once, in the `X-Loom-Setup-Token` header, on the request
that configures the provider (the header is accepted only by the auth
settings/test endpoints above, and the Settings dialog does not send it,
so use `curl` for this first request):

```sh
curl -X PUT http://server:8080/api/auth/settings \
  -H 'Content-Type: application/json' \
  -H 'X-Loom-Setup-Token: choose-a-random-secret' \
  -d '{"issuer":"https://id.example.com","client_id":"loom","client_secret":"…","public_url":"https://loom.example.com","enabled":true}'
```

Configure the issuer, client ID/secret and public base URL in the same
request as `enabled:true`: once auth is enabled the token is no longer
accepted (the endpoint requires an admin session), and before the first
admin signs in there is no such session. The token is also ignored as
soon as an admin exists, so remove it from the container afterwards.

For local development against a plain-http provider, set
`LOOM_OIDC_INSECURE_HTTP=1`. It permits `http://localhost`-style issuers
and discovered endpoints on loopback hosts only — never a non-loopback
host — and is an escape hatch, not a production setting.

**Recommended for home labs:** run [Passage](https://github.com/crueber/passage)
as your default OIDC provider. It is a self-hosted single sign-on
service built for exactly this setup — passkeys, magic links, upstream
identity providers, and per-app access policies — so Loom and every
other service on your network share one login.

---

## Usage guide

<details>
<summary><strong>📝 Boards, columns, cards</strong></summary>
<br>

- `+ board` / `+ column` in the navbar append to the end.
- Click a column header to collapse it to a rail; click empty rail space
  to expand. The header `▾` menu holds color swatches, Rename, Delete.
- `+ card` sits at the bottom of every column; each card offers
  `+ link` / `+ note` / `+ todo` / `+ image` (plus an image-URL adder).
- The card toolbar appears on hover/focus; deleting asks via a confirm
  dialog (Esc cancels, nothing is deleted).
- Rename the board or delete it from **Settings → General**.

<hr>
</details>

<details>
<summary><strong>🎯 Organizing</strong></summary>
<br>

- Drag cards within or across columns; drag blocks by their slim handle
  to reorder within or across cards; drag columns by the header.
- Drag a card onto the navbar board strip to copy/move it to another
  board (uses the existing create + delete APIs).
- Drag a column's header handle to resize it (widths persist locally);
  double-click the handle resets to standard width.
- Todo blocks: Enter adds the next item ready to type, Escape exits,
  checkbox toggles save.

<hr>
</details>

<details>
<summary><strong>💾 Import / export</strong></summary>
<br>

- **Settings → Data** imports a v1 legacy JSON export as a new board
  tree (never modifies existing data; links dedupe on normalized URL).
- `GET /api/export` returns a full v2 backup (all boards + trees).

<hr>
</details>

---

## Demo data

The demo video above comes from a small demo board. Rebuild it on any
fresh server (SQLite backend, since two cards use uploaded images):

```sh
go run ./cmd/loom --addr 127.0.0.1:8080 --data /tmp/demo.db --web web &
python3 scripts/seed-demo.py --base http://127.0.0.1:8080
```

The script uses the auto-seeded `Home` board, refuses to run when that
board already holds content, and needs only the Python standard library
(images live in `scripts/seed-demo-assets/`).

---

## Development

```sh
test -z "$(gofmt -l .)" && go vet ./... && go build ./... && go test ./... && sh scripts/budget-check.sh
```

Run the full line before pushing, plus the frontend tests (no npm):

```sh
node --import ./tests/js/resolve.mjs --test tests/js/*.test.js  # unit
sh scripts/dom-test.sh                                          # headless DOM (SKIP without Chromium)
```

`scripts/dom-test.sh` drives a real Chromium over CDP; without a browser
it prints `SKIP` and exits 0. Set `LOOM_CHROME` to point at a browser
binary and `LOOM_TMPDIR` to a writable profile base when the defaults
miss (snap-confined builds cannot use generic `/tmp`). Set
`LOOM_REQUIRE_CHROME=1` to make a missing browser a failure — CI does,
so the gate cannot pass without running.

`docs/social-preview.png` is the repository's 1200×630 social card. Its
source is `scripts/social-card/og-card.html`; re-render it after edits with
`node scripts/social-card/render.mjs` (Obscura + CDP, no npm dependencies).

Frontend modules, versioning and the no-bundler rationale are documented in
[`docs/frontend.md`](docs/frontend.md). Conventions (branches, Forgejo PRs,
one worktree per feature, JS budget, claim verification) live in
[`AGENTS.md`](AGENTS.md); the terse per-feature list is
[`FEATURES.md`](FEATURES.md) — every feature change updates it in the
same commit.

---

## Contributing

Suggestions and bug reports are welcome via Forgejo issues. If you want
a new feature, file the request first and work through the details
before sending a PR — unsolicited PRs will most likely just be closed.

Guiderails for submissions:

- No new dependencies unless strictly necessary.
- No backward-incompatible changes without migrations.
- Provide a screenshot of UI changes in the PR.


---

[MIT License](LICENSE) — free as in freedom

> No politics allowed — see our [Code of Conduct](CODE_OF_CONDUCT.md).
