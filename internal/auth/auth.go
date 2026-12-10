// Package auth implements UI-configured OIDC login with stdlib only
// (OSS-50): provider discovery, Authorization Code + PKCE, token
// exchange over net/http, and JWKS ID-token verification with
// crypto/rsa. No new Go dependencies.
//
// Sessions are server-side rows; the browser holds only an opaque
// token in an HttpOnly SameSite cookie. The client secret never
// leaves the server.
package auth

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// SessionCookie is the browser cookie holding the raw session token.
const SessionCookie = "loom_session"

// SessionTTL is how long a login session lasts.
const SessionTTL = 30 * 24 * time.Hour

// StateCookie binds an in-flight OIDC login to the browser that started
// it. It holds the SHA-256 hash of the state value, never the value.
const StateCookie = "loom_oidc_state"

// stateTTL is how long a pending login (and its state cookie) is valid.
const stateTTL = 10 * time.Minute

// maxPendingLogins caps the in-memory pending-login map so an
// unauthenticated caller can never grow it without bound.
const maxPendingLogins = 512

// AllowInsecureHTTP permits plain-http OIDC issuers/endpoints for local
// development (a stub provider on loopback). Off by default; enable with
// LOOM_OIDC_INSECURE_HTTP=1. Even then, plain http is limited to
// loopback hosts.
var AllowInsecureHTTP = os.Getenv("LOOM_OIDC_INSECURE_HTTP") == "1"

var httpClient = &http.Client{
	Timeout: 10 * time.Second,
	// OIDC metadata/token/jwks requests never follow redirects: a
	// redirect could downgrade https or bounce to an internal address.
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// isLoopbackHost reports localhost/loopback host names.
func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// checkEndpointURL requires an absolute https URL (or plain http to a
// loopback host while AllowInsecureHTTP is on). Userinfo is rejected so
// credentials can never be smuggled into a provider URL.
func checkEndpointURL(raw, what string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("%s is not a valid URL", what)
	}
	if u.Host == "" || u.User != nil {
		return fmt.Errorf("%s must be an absolute URL", what)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if !AllowInsecureHTTP {
			return fmt.Errorf("%s must use https", what)
		}
		if !isLoopbackHost(u.Hostname()) {
			return fmt.Errorf("%s may use http only for loopback development hosts", what)
		}
		return nil
	default:
		return fmt.Errorf("%s must use https", what)
	}
}

// ValidateIssuer checks an issuer URL against the same policy Discover
// enforces, so settings cannot store a value login would reject.
func ValidateIssuer(issuer string) error {
	return checkEndpointURL(strings.TrimRight(strings.TrimSpace(issuer), "/"), "issuer")
}

// SecureRequest reports whether cookies for this request must carry the
// Secure flag: TLS terminated at the server, or an https public URL
// configured for a TLS-terminating proxy. X-Forwarded-Proto is NOT
// trusted on its own.
func SecureRequest(r *http.Request, publicURL string) bool {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(publicURL)), "https://") {
		return true
	}
	return r.TLS != nil
}

// Discovery is the subset of the OIDC discovery document we need.
type Discovery struct {
	Issuer                string `json:"issuer"`
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	JwksURI               string `json:"jwks_uri"`
}

// Discover fetches {issuer}/.well-known/openid-configuration and
// validates that the document belongs to that issuer and that every
// endpoint it advertises is an acceptable (https) URL.
func Discover(issuer string) (*Discovery, error) {
	issuer = strings.TrimRight(strings.TrimSpace(issuer), "/")
	if issuer == "" {
		return nil, fmt.Errorf("issuer is required")
	}
	if err := checkEndpointURL(issuer, "issuer"); err != nil {
		return nil, err
	}
	resp, err := httpClient.Get(issuer + "/.well-known/openid-configuration")
	if err != nil {
		return nil, fmt.Errorf("discovery failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("discovery failed: HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	var d Discovery
	if err := json.Unmarshal(body, &d); err != nil {
		return nil, fmt.Errorf("bad discovery document: %w", err)
	}
	if d.AuthorizationEndpoint == "" || d.TokenEndpoint == "" || d.JwksURI == "" {
		return nil, fmt.Errorf("discovery document missing endpoints")
	}
	if strings.TrimRight(strings.TrimSpace(d.Issuer), "/") != issuer {
		return nil, fmt.Errorf("discovery issuer mismatch")
	}
	for what, raw := range map[string]string{
		"authorization_endpoint": d.AuthorizationEndpoint,
		"token_endpoint":         d.TokenEndpoint,
		"jwks_uri":               d.JwksURI,
	} {
		if err := checkEndpointURL(raw, what); err != nil {
			return nil, err
		}
	}
	return &d, nil
}

func randB64(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// NewState returns a random OAuth state value.
func NewState() (string, error) { return randB64(24) }

// NewVerifier returns a random PKCE code verifier.
func NewVerifier() (string, error) { return randB64(32) }

// ChallengeS256 derives the S256 code challenge for a verifier.
func ChallengeS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// Pending is one in-flight login (PKCE verifier + nonce by state).
type Pending struct {
	Verifier    string
	Nonce       string
	RedirectURI string
	Expires     time.Time
}

// Logins tracks in-flight OIDC logins (single-binary memory is fine:
// a restart only invalidates pending, not established, logins).
type Logins struct {
	mu sync.Mutex
	m  map[string]Pending
}

// NewLogins returns an empty pending-login tracker.
func NewLogins() *Logins { return &Logins{m: map[string]Pending{}} }

// pruneLocked drops expired entries. Callers hold l.mu.
func (l *Logins) pruneLocked(now time.Time) {
	for k, p := range l.m {
		if now.After(p.Expires) {
			delete(l.m, k)
		}
	}
}

// Create stores a pending login for state. It returns false when the
// map is at capacity after pruning, so callers can refuse the login
// instead of growing memory without bound.
func (l *Logins) Create(state, verifier, nonce, redirectURI string) bool {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.pruneLocked(now)
	if len(l.m) >= maxPendingLogins {
		return false
	}
	l.m[state] = Pending{Verifier: verifier, Nonce: nonce, RedirectURI: redirectURI, Expires: now.Add(stateTTL)}
	return true
}

// Consume returns and removes the pending login for state.
func (l *Logins) Consume(state string) (Pending, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.pruneLocked(time.Now())
	p, ok := l.m[state]
	delete(l.m, state)
	if !ok || time.Now().After(p.Expires) {
		return Pending{}, false
	}
	return p, true
}

// hashState is the value stored in the state cookie.
func hashState(state string) string {
	sum := sha256.Sum256([]byte(state))
	return hex.EncodeToString(sum[:])
}

// SetStateCookie binds state to the browser for this login attempt.
func SetStateCookie(w http.ResponseWriter, state string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     StateCookie,
		Value:    hashState(state),
		Path:     "/api/auth",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(stateTTL.Seconds()),
		Secure:   secure,
	})
}

// StateCookieMatches reports whether the request carries the cookie
// that was issued for this state value (constant-time compare).
func StateCookieMatches(r *http.Request, state string) bool {
	c, err := r.Cookie(StateCookie)
	if err != nil || state == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(c.Value), []byte(hashState(state))) == 1
}

// ClearStateCookie removes the one-shot state cookie.
func ClearStateCookie(w http.ResponseWriter, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name: StateCookie, Path: "/api/auth", HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: -1, Secure: secure,
	})
}

// LoginURL builds the provider authorization URL (code + PKCE S256).
func LoginURL(d *Discovery, clientID, redirectURI, state, nonce, challenge string) string {
	q := url.Values{}
	q.Set("response_type", "code")
	q.Set("client_id", clientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("scope", "openid email profile")
	q.Set("state", state)
	q.Set("nonce", nonce)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	return d.AuthorizationEndpoint + "?" + q.Encode()
}

// Exchange trades an authorization code for an ID token.
func Exchange(tokenEndpoint, clientID, secret, code, verifier, redirectURI string) (string, error) {
	if err := checkEndpointURL(tokenEndpoint, "token endpoint"); err != nil {
		return "", err
	}
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", redirectURI)
	form.Set("client_id", clientID)
	form.Set("code_verifier", verifier)
	if secret != "" {
		form.Set("client_secret", secret)
	}
	resp, err := httpClient.PostForm(tokenEndpoint, form)
	if err != nil {
		return "", fmt.Errorf("token exchange failed: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("token exchange failed: HTTP %d", resp.StatusCode)
	}
	var out struct {
		IDToken string `json:"id_token"`
	}
	if err := json.Unmarshal(body, &out); err != nil || out.IDToken == "" {
		return "", fmt.Errorf("token response has no id_token")
	}
	return out.IDToken, nil
}

// Identity is the verified subject of an ID token.
type Identity struct {
	Subject string
	Email   string
	Name    string
	Groups  []string
}

// VerifyIDToken validates an RS256 ID token against the provider JWKS
// (issuer, audience, expiry, signature; nonce when non-empty).
func VerifyIDToken(jwksURI, issuer, clientID, idToken, wantNonce string) (Identity, error) {
	var id Identity
	parts := strings.Split(idToken, ".")
	if len(parts) != 3 {
		return id, fmt.Errorf("malformed id_token")
	}
	var header struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := decodePart(parts[0], &header); err != nil {
		return id, fmt.Errorf("bad token header: %w", err)
	}
	if header.Alg != "RS256" {
		return id, fmt.Errorf("unsupported token alg %q (RS256 only)", header.Alg)
	}
	var claims struct {
		Iss           string  `json:"iss"`
		Sub           string  `json:"sub"`
		Aud           any     `json:"aud"`
		Exp           float64 `json:"exp"`
		Nonce         string  `json:"nonce"`
		Email         string  `json:"email"`
		EmailVerified *bool   `json:"email_verified"`
		Name          string  `json:"name"`
		Groups        any     `json:"groups"`
	}
	if err := decodePart(parts[1], &claims); err != nil {
		return id, fmt.Errorf("bad token claims: %w", err)
	}
	if claims.Iss != issuer {
		return id, fmt.Errorf("bad issuer")
	}
	if !audMatches(claims.Aud, clientID) {
		return id, fmt.Errorf("bad audience")
	}
	if claims.Exp == 0 || time.Now().Unix() > int64(claims.Exp)+60 {
		return id, fmt.Errorf("token expired")
	}
	if claims.Sub == "" {
		return id, fmt.Errorf("token has no subject")
	}
	if wantNonce != "" && claims.Nonce != wantNonce {
		return id, fmt.Errorf("bad nonce")
	}
	// A provider that explicitly says the email is unverified must not
	// establish a session. Absent (nil) is tolerated for providers that
	// do not implement the claim.
	if claims.EmailVerified != nil && !*claims.EmailVerified {
		return id, fmt.Errorf("email not verified")
	}
	pub, err := fetchKey(jwksURI, header.Kid)
	if err != nil {
		return id, err
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return id, fmt.Errorf("bad signature encoding")
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, sum[:], sig); err != nil {
		return id, fmt.Errorf("bad signature")
	}
	id.Subject, id.Email, id.Name = claims.Sub, claims.Email, claims.Name
	id.Groups = parseGroups(claims.Groups)
	return id, nil
}

// parseGroups normalizes the OIDC `groups` claim: a JSON array of
// strings -> as-is (non-strings dropped); a single string -> one
// element; missing/null/other -> empty. Matching stays exact and
// case-sensitive at the call site ("admin").
func parseGroups(v any) []string {
	switch g := v.(type) {
	case nil:
		return nil
	case string:
		if g == "" {
			return nil
		}
		return []string{g}
	case []any:
		out := []string{}
		for _, e := range g {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out
	case []string:
		return append([]string{}, g...)
	default:
		return nil
	}
}

func audMatches(aud any, clientID string) bool {
	switch a := aud.(type) {
	case string:
		return a == clientID
	case []any:
		for _, v := range a {
			if s, ok := v.(string); ok && s == clientID {
				return true
			}
		}
	}
	return false
}

func decodePart(part string, v any) error {
	raw, err := base64.RawURLEncoding.DecodeString(part)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, v)
}

func fetchKey(jwksURI, kid string) (*rsa.PublicKey, error) {
	if err := checkEndpointURL(jwksURI, "jwks_uri"); err != nil {
		return nil, err
	}
	resp, err := httpClient.Get(jwksURI)
	if err != nil {
		return nil, fmt.Errorf("jwks fetch failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("jwks fetch failed: HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	var set struct {
		Keys []struct {
			Kty string `json:"kty"`
			Kid string `json:"kid"`
			N   string `json:"n"`
			E   string `json:"e"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(body, &set); err != nil {
		return nil, fmt.Errorf("bad jwks: %w", err)
	}
	for _, k := range set.Keys {
		if k.Kty != "RSA" || (kid != "" && k.Kid != kid) {
			continue
		}
		nb, err := base64.RawURLEncoding.DecodeString(k.N)
		if err != nil {
			continue
		}
		eb, err := base64.RawURLEncoding.DecodeString(k.E)
		if err != nil {
			continue
		}
		e := 0
		for _, b := range eb {
			e = e<<8 + int(b)
		}
		if e == 0 {
			continue
		}
		return &rsa.PublicKey{N: new(big.Int).SetBytes(nb), E: e}, nil
	}
	return nil, fmt.Errorf("no matching RSA key in jwks")
}

// MintToken returns a random session token and its stored hash.
func MintToken() (raw, hash string, err error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", "", err
	}
	raw = hex.EncodeToString(b)
	sum := sha256.Sum256([]byte(raw))
	return raw, hex.EncodeToString(sum[:]), nil
}

// HashToken hashes a presented token for store lookup.
func HashToken(raw string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(raw)))
	return hex.EncodeToString(sum[:])
}

// SetSessionCookie stores the raw token in an HttpOnly cookie. secure
// must be true whenever the browser talks to us over TLS (directly or
// through a configured https public URL).
func SetSessionCookie(w http.ResponseWriter, raw string, exp time.Time, secure bool) {
	c := &http.Cookie{
		Name:     SessionCookie,
		Value:    raw,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Expires:  exp,
		Secure:   secure,
	}
	http.SetCookie(w, c)
}

// ClearSessionCookie removes the session cookie.
func ClearSessionCookie(w http.ResponseWriter, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name: SessionCookie, Path: "/", HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: -1, Secure: secure,
	})
}

// TokenFromRequest reads the session token from the request cookie.
func TokenFromRequest(r *http.Request) string {
	c, err := r.Cookie(SessionCookie)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(c.Value)
}
