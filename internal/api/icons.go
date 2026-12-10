// Server-cached link icons (OSS-82 child scope).
// GET /icons/{host}.ico serves DuckDuckGo ip3 icons cached 7 days.
// Auth-gated when auth is enabled, rate-limited with a bounded negative
// cache, and raster-only (SVG from upstream is never stored or served).
package api

import (
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/crueber/loom/internal/store"
)

// IconBackend is implemented by stores that can keep cached icons
// (SQLite and file backends both implement it).
type IconBackend interface {
	GetIcon(host string) (store.IconRecord, error)
	SaveIcon(host, contentType string, blob []byte) (store.IconRecord, error)
}

// iconRasterTypes is the allowlist for upstream icon bytes. SVG (and
// any other type) is rejected: fetched bytes are served from our own
// origin, where an SVG could carry script.
var iconRasterTypes = map[string]bool{
	"image/png":                true,
	"image/x-icon":             true,
	"image/vnd.microsoft.icon": true,
	"image/jpeg":               true,
	"image/gif":                true,
	"image/webp":               true,
}

// canonicalIconType lowercases and strips parameters, reporting whether
// the media type is an allowed raster icon type.
func canonicalIconType(ct string) (string, bool) {
	media, _, _ := strings.Cut(strings.ToLower(ct), ";")
	media = strings.TrimSpace(media)
	if !iconRasterTypes[media] {
		return "", false
	}
	return media, true
}

// FetchIcon fetches raw icon bytes for host from the upstream provider.
// Injectable so tests never hit the network. Default builds only the
// DuckDuckGo ip3 URL from the validated host — never the user's raw
// link URL (SSRF guard) — and accepts raster image types only.
var FetchIcon = func(host string) (string, []byte, error) {
	client := &http.Client{Timeout: 5 * time.Second}
	url := "https://icons.duckduckgo.com/ip3/" + host + ".ico"
	resp, err := client.Get(url)
	if err != nil {
		return "", nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", nil, fmt.Errorf("upstream %d", resp.StatusCode)
	}
	ctype, ok := canonicalIconType(resp.Header.Get("Content-Type"))
	if !ok {
		return "", nil, fmt.Errorf("upstream content type rejected")
	}
	blob, err := io.ReadAll(io.LimitReader(resp.Body, store.IconMaxBytes+1))
	if err != nil {
		return "", nil, err
	}
	if len(blob) > store.IconMaxBytes {
		return "", nil, fmt.Errorf("icon too large")
	}
	return ctype, blob, nil
}

// iconNegativeTTL is how long an upstream failure suppresses refetches
// for the same host, so a broken/hostile icon URL cannot be used to
// hammer upstream or tie up server sockets.
const iconNegativeTTL = 5 * time.Minute

// iconNegativeMax bounds the failure cache.
const iconNegativeMax = 4096

// iconFetchLimiter bounds outbound upstream fetches globally; over the
// limit the handler serves stale bytes or a generated tile instead.
var iconFetchLimiter = newRateLimiter(5, 60)

// iconFailureCache remembers recently failed hosts with a short TTL.
type iconFailureCache struct {
	mu  sync.Mutex
	m   map[string]time.Time
	now func() time.Time
}

func newIconFailureCache() *iconFailureCache {
	return &iconFailureCache{m: map[string]time.Time{}, now: time.Now}
}

func (c *iconFailureCache) failed(host string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	until, ok := c.m[host]
	if !ok {
		return false
	}
	if !now.Before(until) {
		delete(c.m, host)
		return false
	}
	return true
}

func (c *iconFailureCache) mark(host string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if len(c.m) >= iconNegativeMax {
		for k, until := range c.m {
			if !now.Before(until) {
				delete(c.m, k)
			}
		}
		if len(c.m) >= iconNegativeMax {
			for k := range c.m {
				delete(c.m, k)
				break
			}
		}
	}
	c.m[host] = now.Add(iconNegativeTTL)
}

func (c *iconFailureCache) reset() {
	c.mu.Lock()
	c.m = map[string]time.Time{}
	c.mu.Unlock()
}

var iconFailures = newIconFailureCache()

// resetIconFetchState clears the package-level failure cache and fetch
// limiter (tests).
func resetIconFetchState() {
	iconFailures.reset()
	iconFetchLimiter = newRateLimiter(5, 60)
}

var validHostRe = regexp.MustCompile(`^[a-z0-9.-]+$`)

// normalizeIconHost lowercases, strips a port, and validates.
func normalizeIconHost(raw string) (string, bool) {
	h := strings.ToLower(strings.TrimSpace(raw))
	if h == "" {
		return "", false
	}
	// Reject scheme/slash/anything with URL or path structure.
	if strings.ContainsAny(h, "/:?#@") {
		// Allow a single trailing :port — strip it, reject the rest.
		if strings.Count(h, ":") == 1 && !strings.ContainsAny(h, "/?#@") {
			if idx := strings.LastIndex(h, ":"); idx >= 0 {
				h = h[:idx]
			}
		} else {
			return "", false
		}
	}
	if h == "" || len(h) > 253 {
		return "", false
	}
	if !validHostRe.MatchString(h) {
		return "", false
	}
	if h != "localhost" && !strings.Contains(h, ".") {
		return "", false
	}
	return h, true
}

// letterTile renders a deterministic fallback avatar for hosts with no
// upstream icon, so the browser never sees a 404 (failed <img> requests
// log to the console and there is nothing the user can fix) and the tile
// paints directly with no error-swap flash.
func letterTile(host string) []byte {
	letter := "?"
	for _, r := range host {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			letter = strings.ToUpper(string(r))
			break
		}
	}
	var sum uint32
	for i := 0; i < len(host); i++ {
		sum = sum*31 + uint32(host[i])
	}
	svg := fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="7" fill="hsl(%d,38%%,44%%)"/><text x="16" y="22" font-family="system-ui,sans-serif" font-size="17" font-weight="600" fill="#fff" text-anchor="middle">%s</text></svg>`, sum%360, letter)
	return []byte(svg)
}

// serveIcon serves /icons/{host}.ico with 7-day server cache.
func (h *Handler) serveIcon(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	// The endpoint makes outbound fetches, so it is session-gated when
	// auth is enabled (same rule as linkmeta).
	if s := h.authSettings(); s.Enabled && h.CurrentUser(r) == nil {
		writeErr(w, http.StatusUnauthorized, "login required")
		return
	}
	backend, ok := h.Store.(IconBackend)
	if !ok {
		writeErr(w, http.StatusNotImplemented, "icon cache unavailable")
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/icons/")
	if !strings.HasSuffix(rest, ".ico") || strings.Contains(rest, "/") {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	raw := strings.TrimSuffix(rest, ".ico")
	host, valid := normalizeIconHost(raw)
	if !valid {
		writeErr(w, http.StatusBadRequest, "invalid host")
		return
	}
	maxAge := int(store.IconTTL.Seconds())
	cached, cerr := backend.GetIcon(host)
	// Legacy rows may hold non-raster (e.g. SVG) content types written
	// before the allowlist existed: never serve those back.
	cachedOK := false
	if cerr == nil && len(cached.Blob) > 0 {
		if canonical, ok := canonicalIconType(cached.ContentType); ok {
			cached.ContentType = canonical
			cachedOK = true
		}
	}
	if cachedOK && time.Since(cached.FetchedAt) < store.IconTTL {
		writeIcon(w, cached.ContentType, cached.Blob, maxAge)
		return
	}
	fallback := func() {
		// Upstream failure: serve stale if present, else a generated
		// letter tile (200, never a 404 — the frontend letter fallback
		// stays as backup).
		if cachedOK {
			writeIcon(w, cached.ContentType, cached.Blob, maxAge)
			return
		}
		tile := letterTile(host)
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Content-Length", itoa(len(tile)))
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(tile)
	}
	// A recent upstream failure or an exhausted fetch budget short-
	// circuits the network; the client still gets a usable icon.
	if iconFailures.failed(host) || !iconFetchLimiter.allow("icons") {
		fallback()
		return
	}
	ctype, blob, ferr := FetchIcon(host)
	if ferr == nil {
		canonical, ok := canonicalIconType(ctype)
		if !ok {
			ferr = fmt.Errorf("icon content type rejected")
		}
		ctype = canonical
	}
	if ferr != nil {
		iconFailures.mark(host)
		fallback()
		return
	}
	rec, serr := backend.SaveIcon(host, ctype, blob)
	if serr != nil {
		// Store failure: still serve what we fetched.
		writeIcon(w, ctype, blob, maxAge)
		return
	}
	writeIcon(w, rec.ContentType, rec.Blob, maxAge)
}

func writeIcon(w http.ResponseWriter, ctype string, blob []byte, maxAge int) {
	if ctype == "" {
		ctype = "image/x-icon"
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Content-Length", itoa(len(blob)))
	w.Header().Set("Cache-Control", fmt.Sprintf("public, max-age=%d", maxAge))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(blob)
}
