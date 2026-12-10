// Server-side link metadata (link titles).
//
// GET /api/linkmeta?url=... fetches a public page and returns its
// <title> (or og:title) so a newly added link shows the page name
// instead of its raw URL. The fetch is SSRF-guarded: http/https only
// on ports 80/443, allowlist-first address checks (global unicast only,
// special-use/NAT64/6to4/Teredo ranges blocked) on every dial and
// redirect, short timeouts, a capped read, and a per-IP token bucket.
// Failures are soft — the handler answers 200 with an empty title and
// the client keeps the URL.
package api

import (
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	maxLinkMetaBytes = 512 * 1024
	maxLinkTitleLen  = 200
	maxLinkMetaURL   = 2048
	linkMetaTimeout  = 6 * time.Second
)

// Outbound link-title fetches are limited to the web ports.
const (
	linkPortHTTP  = "80"
	linkPortHTTPS = "443"
)

var (
	reHTMLTitle = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	reOGTitle   = regexp.MustCompile(`(?is)<meta[^>]+property\s*=\s*["']og:title["'][^>]*>`)
	reOGContent = regexp.MustCompile(`(?is)content\s*=\s*["']([^"']*)["']`)
	reTag       = regexp.MustCompile(`(?is)<[^>]*>`)
)

// FetchLinkTitle fetches raw and returns a page title. Injectable so
// tests never hit the network.
var FetchLinkTitle = fetchLinkTitle

// linkMeta serves link-title lookups for the add-link composer.
func (h *Handler) linkMeta(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	// The endpoint fetches remote URLs, so it follows the same gate as
	// writes: open when auth is off, session-gated when auth is on.
	if s := h.authSettings(); s.Enabled && h.CurrentUser(r) == nil {
		writeErr(w, http.StatusUnauthorized, "login required")
		return
	}
	raw := strings.TrimSpace(r.URL.Query().Get("url"))
	if raw == "" || len(raw) > maxLinkMetaURL {
		writeErr(w, http.StatusBadRequest, "invalid url")
		return
	}
	u, err := url.Parse(raw)
	if err != nil || checkLinkURL(u) != nil {
		writeErr(w, http.StatusBadRequest, "invalid url")
		return
	}
	if !linkMetaLimiter.allow(clientIPKey(r)) {
		writeErr(w, http.StatusTooManyRequests, "rate limited")
		return
	}
	title, err := FetchLinkTitle(raw)
	if err != nil {
		title = ""
	}
	writeJSON(w, http.StatusOK, map[string]string{"title": title})
}

// linkMetaLimiter bounds outbound title fetches per client IP: a small
// burst for a page with several new links, then a slow refill (60/min).
// Invalid URLs never consume a token.
var linkMetaLimiter = newRateLimiter(1, 12)

func clientIPKey(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || host == "" {
		host = r.RemoteAddr
	}
	if host == "" {
		return "unknown"
	}
	return host
}

// rateBucket is one client's token bucket. Tokens refill at
// rateLimiter.rate per second up to rateLimiter.burst.
type rateBucket struct {
	tokens float64
	last   time.Time
}

// rateLimiter is a bounded in-memory token-bucket limiter. The map is
// capped so an attacker rotating addresses cannot grow it without
// limit; idle entries are pruned first, then the stalest is evicted.
type rateLimiter struct {
	mu      sync.Mutex
	buckets map[string]*rateBucket
	rate    float64
	burst   float64
	now     func() time.Time
}

const (
	rateLimiterMaxKeys = 4096
	rateLimiterIdle    = 10 * time.Minute
)

func newRateLimiter(rate, burst float64) *rateLimiter {
	return &rateLimiter{
		buckets: map[string]*rateBucket{},
		rate:    rate,
		burst:   burst,
		now:     time.Now,
	}
}

// allow consumes one token for key, reporting whether it was available.
func (l *rateLimiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b := l.buckets[key]
	if b == nil {
		if len(l.buckets) >= rateLimiterMaxKeys {
			l.pruneLocked(now)
			if len(l.buckets) >= rateLimiterMaxKeys {
				l.evictOldestLocked()
			}
		}
		b = &rateBucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	b.tokens += now.Sub(b.last).Seconds() * l.rate
	if b.tokens > l.burst {
		b.tokens = l.burst
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (l *rateLimiter) pruneLocked(now time.Time) {
	for k, v := range l.buckets {
		if now.Sub(v.last) > rateLimiterIdle {
			delete(l.buckets, k)
		}
	}
}

func (l *rateLimiter) evictOldestLocked() {
	var oldestKey string
	var oldest time.Time
	for k, v := range l.buckets {
		if oldestKey == "" || v.last.Before(oldest) {
			oldestKey, oldest = k, v.last
		}
	}
	if oldestKey != "" {
		delete(l.buckets, oldestKey)
	}
}

// reset drops all buckets (tests).
func (l *rateLimiter) reset() {
	l.mu.Lock()
	l.buckets = map[string]*rateBucket{}
	l.mu.Unlock()
}

// checkLinkURL accepts only public http(s) targets on ports 80/443. It
// rejects the obvious local names/literal IPs early; the dialer and
// redirect hook enforce the same rule for every resolved address.
func checkLinkURL(u *url.URL) error {
	if u == nil {
		return errors.New("missing url")
	}
	if s := strings.ToLower(u.Scheme); s != "http" && s != "https" {
		return errors.New("unsupported scheme")
	}
	if u.User != nil {
		return errors.New("userinfo not allowed")
	}
	if p := u.Port(); p != "" && p != linkPortHTTP && p != linkPortHTTPS {
		return errors.New("port not allowed")
	}
	h := strings.ToLower(u.Hostname())
	if h == "" {
		return errors.New("missing host")
	}
	if h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") {
		return errors.New("local host")
	}
	if ip := net.ParseIP(h); ip != nil && blockedIP(ip) {
		return errors.New("private address")
	}
	return nil
}

// blockedPrefixes are the special-use ranges a link-title fetch may
// never dial. IsGlobalUnicast is the first gate; these cover the ranges
// it still admits (private space, CGNAT, documentation, reserved) plus
// the IPv6 transition mechanisms that can encode an IPv4 target.
var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),   // CGNAT
	netip.MustParsePrefix("127.0.0.0/8"),     // loopback
	netip.MustParsePrefix("169.254.0.0/16"),  // link-local, cloud metadata
	netip.MustParsePrefix("172.16.0.0/12"),   // private
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF assignments
	netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
	netip.MustParsePrefix("192.88.99.0/24"),  // 6to4 relay anycast
	netip.MustParsePrefix("192.168.0.0/16"),  // private
	netip.MustParsePrefix("198.18.0.0/15"),   // benchmarking
	netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
	netip.MustParsePrefix("224.0.0.0/4"),     // multicast
	netip.MustParsePrefix("240.0.0.0/4"),     // reserved
	netip.MustParsePrefix("255.255.255.255/32"),
	netip.MustParsePrefix("::/128"),        // unspecified
	netip.MustParsePrefix("::1/128"),       // loopback
	netip.MustParsePrefix("64:ff9b::/96"),  // NAT64
	netip.MustParsePrefix("100::/64"),      // discard-only
	netip.MustParsePrefix("2001::/32"),     // Teredo
	netip.MustParsePrefix("2001:db8::/32"), // documentation
	netip.MustParsePrefix("2002::/16"),     // 6to4
	netip.MustParsePrefix("fc00::/7"),      // unique-local
	netip.MustParsePrefix("fe80::/10"),     // link-local
	netip.MustParsePrefix("ff00::/8"),      // multicast
}

// blockedIP reports addresses a link-title fetch may never dial. It is
// allowlist-first: only global unicast addresses pass, minus the
// special-use ranges above.
func blockedIP(ip net.IP) bool {
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() {
		return true
	}
	for _, p := range blockedPrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// safeDialContext resolves the host once and dials only vetted IPs on
// ports 80/443, so a DNS name that later rebinds to a private address
// cannot be used to reach the loopback/LAN or another service.
func safeDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if port != linkPortHTTP && port != linkPortHTTPS {
		return nil, errors.New("blocked port")
	}
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	var lastErr error = errors.New("no usable address")
	for _, ip := range ips {
		if blockedIP(ip.IP) {
			lastErr = errors.New("blocked address")
			continue
		}
		d := &net.Dialer{Timeout: 4 * time.Second}
		conn, derr := d.DialContext(ctx, network, net.JoinHostPort(ip.IP.String(), port))
		if derr == nil {
			return conn, nil
		}
		lastErr = derr
	}
	return nil, lastErr
}

var linkMetaClient = &http.Client{
	Timeout: linkMetaTimeout,
	Transport: &http.Transport{
		Proxy:                 nil,
		DialContext:           safeDialContext,
		TLSHandshakeTimeout:   4 * time.Second,
		ResponseHeaderTimeout: 5 * time.Second,
		DisableKeepAlives:     true,
	},
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("too many redirects")
		}
		return checkLinkURL(req.URL)
	},
}

func fetchLinkTitle(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	if err := checkLinkURL(u); err != nil {
		return "", err
	}
	return fetchLinkTitleWith(linkMetaClient, raw)
}

// fetchLinkTitleWith performs the request with the given client. Split
// out so tests can exercise the HTML/status/content-type path without
// dialing (and without the loopback guard rejecting the test server).
func fetchLinkTitleWith(client *http.Client, raw string) (string, error) {
	req, err := http.NewRequest(http.MethodGet, raw, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; LoomBot/1.0)")
	req.Header.Set("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("upstream %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "" &&
		!strings.HasPrefix(ct, "text/html") && !strings.HasPrefix(ct, "application/xhtml") {
		return "", errors.New("not html")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxLinkMetaBytes))
	if err != nil {
		return "", err
	}
	return parseHTMLTitle(string(body)), nil
}

// parseHTMLTitle extracts the first <title>, falling back to og:title,
// then normalizes it: tags dropped, entities decoded, whitespace
// collapsed, control characters stripped, and length capped.
func parseHTMLTitle(doc string) string {
	var raw string
	if m := reHTMLTitle.FindStringSubmatch(doc); m != nil {
		raw = m[1]
	} else if m := reOGTitle.FindString(doc); m != "" {
		if c := reOGContent.FindStringSubmatch(m); c != nil {
			raw = c[1]
		}
	}
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	raw = reTag.ReplaceAllString(raw, " ")
	raw = html.UnescapeString(raw)
	raw = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == '\t' {
			return ' '
		}
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, raw)
	raw = strings.Join(strings.Fields(raw), " ")
	if utf8.RuneCountInString(raw) > maxLinkTitleLen {
		raw = strings.TrimSpace(string([]rune(raw)[:maxLinkTitleLen]))
	}
	return raw
}
