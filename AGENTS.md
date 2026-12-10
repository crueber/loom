# AGENTS.md — working conventions for Loom (`main`, Forgejo)

## Commands

```sh
go run ./cmd/loom --addr :8080 --data loom-data.json --web web  # local dev (JSON file)
go run ./cmd/loom --addr :8080 --data loom.db --web web         # local dev (SQLite)
gofmt -l .                                                       # must print nothing
go vet ./...                                                     # must be clean
go build ./... && go test ./...                                  # must be green
node --import ./tests/js/resolve.mjs --test tests/js/*.test.js   # frontend unit tests
sh scripts/dom-test.sh                                           # DOM tests (SKIP without Chromium; LOOM_REQUIRE_CHROME=1 fails)
sh scripts/budget-check.sh                                       # summed JS ≤50KB gzip, fails CI over
docker build -t loom .                                            # image check (Dockerfile)
```

Run the full line (`gofmt` + `go vet` + `go build` + `go test` + JS
tests + `budget-check`) before pushing. Prefer the smallest relevant test
(`go test ./internal/store/…`) during iteration, full suite at the end.

`scripts/dom-test.sh` drives a real Chromium over CDP (no npm) and prints
`SKIP`/exit 0 when none is installed. Set `LOOM_CHROME` to a browser
binary and `LOOM_TMPDIR` to a writable profile base when the defaults
miss (snap-confined Chromium cannot use generic `/tmp`). CI's `dom-tests`
job installs Chromium and sets `LOOM_REQUIRE_CHROME=1`, which turns a
missing browser into a failure instead of a vacuous pass.

Layout: single Go binary (`cmd/loom`) + vanilla JS (`web/`).

- Frontend: `web/app.js` is the entry (boot, paint, composition); features
  live in `web/js/*.js` as native ES modules — edit those files as served,
  no build step. Imports use bare `loom/<name>` specifiers (`docs/frontend.md`
  has the module map).
- Import map is generated, not written: `cmd/loom` lists `web/js/*.js` at
  startup and injects `loom/<name>` → `/js/<name>.js` entries plus
  `modulepreload` links into `web/index.html`. A new module needs only the
  file (flat directory, one level) and its imports — no shell edit.
- `?v=<hash>` versioning: `assetVersion` hashes `app.js`, every module, and
  `styles.css`; the shell, import map and preloads carry that hash. Versioned
  URLs are cached `immutable` (and `web/sw.js` serves versioned `/js/`,
  `/app.js` and `/styles.css` cache-first); unversioned assets are
  `no-cache`, and unversioned `/js/` passes through the SW to the network so
  an entry never runs against stale modules.
- Budget: `scripts/budget-check.sh` sums `web/app.js` + `web/js/*.js` against
  50KB gzip, so splitting a module hides no bytes.
- Backend: `internal/model`, `internal/store` (`Store` interface; SQLite/file), `internal/api`, `internal/auth` (OIDC), `internal/images` (decode + thumbnail).
- Forge plumbing: `.forgejo/workflows/` (CI + publish button), `scripts/publish-to-github.sh` + `scripts/publish/` (GitHub Actions installed into the published tree).

## Demo data

`scripts/seed-demo.py` rebuilds the README video board on a fresh SQLite
server (stdlib only; refuses a `Home` board that already holds content):

```sh
go run ./cmd/loom --addr 127.0.0.1:8080 --data /tmp/demo.db --web web &
python3 scripts/seed-demo.py --base http://127.0.0.1:8080
```

## Standing rule

Every feature change updates `FEATURES.md` in the same commit (append/modify one bullet, keep it terse).

## Branch / PR / preview conventions

- Canonical remote: Forgejo `github.com/crueber/loom`
  (local clone `~/dev/github.com/crueber/loom`). GitHub
  (`github.com/crueber/loom`) is a **publish-only distribution repo** —
  never branch, push or open PRs against it. Code starts here and leaves
  only through the publish workflow below.
- CI runs on Forgejo (`.forgejo/workflows/ci.yml`): gofmt, vet, build,
  tests, the JS budget, and the frontend unit tests (`js-tests` job on
  `node:22-bookworm`) on every push and PR; the Dockerfile is built
  every run (PRs build only). Pushes to `main` (and manual CI runs) also
  publish the image to the Forgejo registry as `loom:latest` +
  `:sha-<short>` (`:<tag>` on `v*` tags) with the repo secrets
  `REGISTRY_USER`/`REGISTRY_TOKEN`. The package is linked to this repo,
  so it shows under repo → **Packages**.
  GitHub Actions exist only in the published tree.
- Active branch: `main`. Base new work on latest `origin/main`.
- One PR per feature set via Forgejo (`tea` CLI, authed as `crueber`);
  merge each PR as soon as it is green and reviewed, no holding.
- One worktree per concurrent feature under
  `~/dev/github.com/crueber/loom-worktrees/<issue-id>`.
  Never two features sharing one checkout. Remove worktrees when merged.
- After EVERY merge to `main`, refresh the standing acceptance env
  before anything else (Chris standing order 2026-09-29). It lives in
  worktree `~/dev/github.com/crueber/loom-worktrees/acceptance` as
  container `loom-rebuild-test` (`-p 18083:8080`,
  `-v loom-rebuild-test-data:/data`): in the worktree
  `git fetch origin && git checkout --detach origin/main` (it tracks a
  detached tip, not a branch), `docker build -t loom-rebuild:test .`,
  recreate the container on the same port/volume, verify HTTP 200 plus
  served-asset md5 against the worktree. A merge is not done until
  `:18083` serves it. Keep the env up while it is in use; it may be
  stopped on operator request, but the acceptance worktree and the
  `loom-rebuild-test-data` volume must be preserved. Restart a stopped
  env with `docker start loom-rebuild-test`; rebuild + recreate as above
  when `main` moved. **Current state: stopped 2026-11-19 on operator
  request** (volume and worktree intact at the merge commit).
- Docs-only changes must not change behavior:
  `go test` stays green and `scripts/budget-check.sh` stays passing.
- Preview: run the branch container/image (`docker build -t loom .`
  per `Dockerfile`) against a scratch `/data` volume — never the
  production database path. The image runs as uid/gid **10001**; a fresh
  named volume inherits that ownership, but a reused root-owned volume or a
  bind-mounted host dir must be `chown -R 10001:10001` first.

## Publishing to GitHub

GitHub is built from here, never edited there:

- **The button**: Forgejo → repo → Actions → **publish to github** →
  *Run workflow*. Pick a bump (`patch`/`minor`/`major`) or `none` plus
  an exact tag. That is the whole release process.
- Latest published release: **v1.0.0** (GitHub tag). The bump counts the
  highest `vX.Y.Z` tag on this repo **and** on GitHub, so the next patch
  publish is v1.0.1.
- What it does: exports `HEAD`, rewrites every private reference
  (`github.com` → `github.com`, module `loom-rebuild` → `loom`),
  drops `.forgejo/` and this tool, installs `.github/workflows/` from
  `scripts/publish/`, and pushes **one squash commit** per publish to
  `github.com/crueber/loom`, then the tag.
- GitHub history is a release log, not development history. The
  published commit records `Source-Commit:` and lists the commits
  squashed since the previous publish. GitHub CI (installed from
  `scripts/publish/ci.yml`) reruns the tests there, and
  `scripts/publish/docker-image.yml` builds the multi-arch
  `ghcr.io/crueber/loom` image on the published main commit and tag.
- Secrets: `PUBLISH_GITHUB_TOKEN` (GitHub PAT with `repo` + `workflow`),
  plus `REGISTRY_USER`/`REGISTRY_TOKEN` for the Forgejo image push.
- `reset_history` replaces GitHub `main` with a fresh root commit
  (force-push). It was used once for the migration off the old
  auto-mirror; only reach for it to intentionally discard published
  history.
- Never push to the GitHub remote directly. If a publish is wrong, fix
  it here and publish again.
- Dry run locally: `scripts/publish-to-github.sh --repo crueber/loom
  --version vX.Y.Z` prints the plan (no push); add `--apply` to publish.

## Hard constraints

- **JS budget**: `web/app.js` + `web/js/*.js` ≤50KB gzipped
  (`scripts/budget-check.sh` enforces the sum). Every module is in the
  first-paint preload graph, so the whole graph counts — keep
  editor/dnd/upload code lean.
- **First paint**: cache/seed → paint target <100ms, instrumented as
  `window.__LOOM_FIRST_PAINT_MS` (navigation start → board paint, so a cold
  load includes module fetch; judge the target on warm/cache loads). Never
  quote a stale ms figure — re-measure and say how.
- **Single binary**: stdlib HTTP + embedded/static web assets only;
  cgo SQLite (`mattn/go-sqlite3`) is the only native dependency.
- **Clean tree**: `gofmt`/`go vet`/`go test` clean on every push.

## Claim verification

Every factual claim in `README.md`, `AGENTS.md`, and `FEATURES.md`
(flags, routes, store modes, cache keys, image limits, auth status,
CI/publish steps, features marked pending) must be verified against the
tree before pushing: flags in `cmd/loom/main.go`, routes in
`internal/api/api.go`, store in `internal/store/`, keys and
bootstrap/paint logic in `web/app.js` + `web/js/`, import map /
versioning in `cmd/loom/main.go`, workflows in `.forgejo/`.
Post per-file accuracy notes on the task when done.
