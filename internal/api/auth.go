// Auth routes + board permission scoping (OSS-50, UI-configured OIDC).
//
// Model:
//   - Auth DISABLED (default): today's open behavior, no gating at all.
//   - Auth ENABLED: boards list shows only readable boards (public for
//     anonymous, public + owned + member for sessions); private trees
//     need owner/member session (401 anonymous, 403 wrong user);
//     viewer reads, editor writes, owner (or any authenticated user on
//     legacy unowned boards) manages visibility + members.
//   - Secrets never leave the server: settings endpoints serve a
//     sanitized view, and an empty secret on PUT keeps the stored one.
package api

import (
	"crypto/subtle"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/crueber/loom/internal/auth"
	"github.com/crueber/loom/internal/model"
)

// authSettings loads the OIDC settings. It fails CLOSED: a store error
// is treated as auth-enabled, so a broken store can never silently
// downgrade the whole server to anonymous open mode. Routes that can
// answer explicitly use authSettingsOr503.
func (h *Handler) authSettings() model.AuthSettings {
	s, err := h.Store.GetAuthSettings()
	if err != nil {
		log.Printf("api: load auth settings: %v", err)
		return model.AuthSettings{Enabled: true, RequireAuth: true}
	}
	return s
}

// authSettingsOr503 loads settings and answers 503 on a store error,
// for routes whose authorization decision depends on them.
func (h *Handler) authSettingsOr503(w http.ResponseWriter) (model.AuthSettings, bool) {
	s, err := h.Store.GetAuthSettings()
	if err != nil {
		log.Printf("api: load auth settings: %v", err)
		writeErr(w, http.StatusServiceUnavailable, "auth settings unavailable")
		return model.AuthSettings{}, false
	}
	return s, true
}

// CurrentUser resolves the session cookie to a user (nil when anonymous
// or auth is off and no cookie is present).
func (h *Handler) CurrentUser(r *http.Request) *model.User {
	raw := auth.TokenFromRequest(r)
	if raw == "" {
		return nil
	}
	se, err := h.Store.GetSession(auth.HashToken(raw))
	if err != nil {
		return nil
	}
	u, err := h.Store.GetUser(se.UserID)
	if err != nil {
		return nil
	}
	return &u
}

// canRead reports whether user may see board.
func canRead(s model.AuthSettings, board model.Board, user *model.User, role string) bool {
	if !s.Enabled {
		return true
	}
	if board.EffectiveVisibility() == model.VisibilityPublic && !s.RequireAuth {
		return true
	}
	if user == nil {
		return false
	}
	if board.EffectiveVisibility() == model.VisibilityPublic {
		return true
	}
	if board.OwnerID == "" {
		return true // legacy unowned board: any session reads
	}
	return board.OwnerID == user.ID || role != ""
}

// canWrite reports whether user may mutate board content.
func canWrite(s model.AuthSettings, board model.Board, user *model.User, role string) bool {
	if !s.Enabled {
		return true
	}
	if user == nil {
		return false
	}
	if board.OwnerID == "" {
		return true // legacy unowned board: any session writes
	}
	if board.OwnerID == user.ID {
		return true
	}
	return role == model.RoleEditor
}

// canAdmin reports whether user may change visibility/members.
func canAdmin(s model.AuthSettings, board model.Board, user *model.User) bool {
	if !s.Enabled {
		return true
	}
	if user == nil {
		return false
	}
	if board.OwnerID == "" {
		// Legacy unowned boards are claimed by the first admin login;
		// until then only an admin may change their visibility, delete
		// them or manage members (any session could previously).
		return user.IsAdmin
	}
	return board.OwnerID == user.ID
}

// boardRole loads the user's membership role ("" = none).
func (h *Handler) boardRole(boardID string, user *model.User) string {
	if user == nil {
		return ""
	}
	m, err := h.Store.GetBoardMember(boardID, user.ID)
	if err != nil {
		return ""
	}
	return m.Role
}

// getBoardAuth loads a board plus the caller's rights on it.
func (h *Handler) getBoardAuth(boardID string, user *model.User) (model.Board, string, model.AuthSettings, error) {
	s := h.authSettings()
	tree, err := h.Store.GetTree(boardID)
	if err != nil {
		return model.Board{}, "", s, err
	}
	return tree.Board, h.boardRole(boardID, user), s, nil
}

// requireRead enforces tree visibility: 404 unknown, 401 anonymous,
// 403 authenticated without access.
func (h *Handler) requireRead(w http.ResponseWriter, boardID string, user *model.User) (model.Board, bool) {
	board, role, s, err := h.getBoardAuth(boardID, user)
	if err != nil {
		writeErr(w, http.StatusNotFound, "board not found")
		return model.Board{}, false
	}
	if !canRead(s, board, user, role) {
		if user == nil {
			writeErr(w, http.StatusUnauthorized, "login required")
		} else {
			writeErr(w, http.StatusForbidden, "no access to this board")
		}
		return model.Board{}, false
	}
	return board, true
}

func (h *Handler) authRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/auth/status", h.authStatus)
	mux.HandleFunc("/api/auth/settings", h.authSettingsRoute)
	mux.HandleFunc("/api/me", h.me)
	mux.HandleFunc("/api/me/prefs", h.mePrefs)
	mux.HandleFunc("/api/auth/login", h.login)
	mux.HandleFunc("/api/auth/callback", h.callback)
	mux.HandleFunc("/api/auth/logout", h.logout)
	mux.HandleFunc("/api/auth/test", h.authTest)
}

func (h *Handler) authStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s, ok := h.authSettingsOr503(w)
	if !ok {
		return
	}
	user := h.CurrentUser(r)
	out := map[string]any{
		"enabled":       s.Enabled,
		"require_auth":  s.RequireAuth,
		"authenticated": user != nil,
	}
	if user != nil {
		out["user"] = user
	}
	writeJSON(w, 200, out)
}

func (h *Handler) me(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	user := h.CurrentUser(r)
	if user == nil {
		writeErr(w, http.StatusUnauthorized, "login required")
		return
	}
	writeJSON(w, 200, user)
}

// mePrefs serves per-user preferences (OSS-83, OSS-158 animations).
// Auth required: anonymous callers get 401 and must use the localStorage
// cache instead. GET returns stored prefs (or defaults); PUT merges a
// partial {theme?,language?,animations?}, normalizes, stores and returns
// the stored value.
func (h *Handler) mePrefs(w http.ResponseWriter, r *http.Request) {
	user := h.CurrentUser(r)
	if user == nil {
		writeErr(w, http.StatusUnauthorized, "login required")
		return
	}
	switch r.Method {
	case http.MethodGet:
		p, err := h.Store.GetUserPrefs(user.ID)
		if err != nil {
			log.Printf("api: get user prefs: %v", err)
			writeErr(w, 500, "could not load preferences")
			return
		}
		writeJSON(w, 200, p)
	case http.MethodPut:
		var body struct {
			Theme      *string `json:"theme"`
			Language   *string `json:"language"`
			Animations *bool   `json:"animations"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		cur, err := h.Store.GetUserPrefs(user.ID)
		if err != nil {
			log.Printf("api: get user prefs: %v", err)
			writeErr(w, 500, "could not load preferences")
			return
		}
		if body.Theme != nil {
			cur.Theme = *body.Theme
		}
		if body.Language != nil {
			cur.Language = *body.Language
		}
		if body.Animations != nil {
			cur.Animations = *body.Animations
		}
		stored, err := h.Store.UpdateUserPrefs(user.ID, cur.Normalize())
		if err != nil {
			log.Printf("api: update user prefs: %v", err)
			writeErr(w, 500, "could not save preferences")
			return
		}
		writeJSON(w, 200, stored)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// isLoopbackRequest reports a request that reached the server directly
// over loopback, with no proxy headers that could forge the origin.
func isLoopbackRequest(r *http.Request) bool {
	if r.Header.Get("X-Forwarded-For") != "" || r.Header.Get("X-Real-IP") != "" || r.Header.Get("Forwarded") != "" {
		return false
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// setupTokenMatches reports whether the caller supplied the explicit
// first-time setup token. It lets an operator set up a fresh container
// from a non-loopback browser/curl without reopening anonymous settings:
//
//	LOOM_SETUP_TOKEN=… loom …
//	curl -H 'X-Loom-Setup-Token: …' -X PUT …/api/auth/settings
//
// The token is only consulted for bootstrap (auth disabled, no admin).
func setupTokenMatches(r *http.Request) bool {
	want := os.Getenv("LOOM_SETUP_TOKEN")
	if want == "" {
		return false
	}
	got := r.Header.Get("X-Loom-Setup-Token")
	return subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// settingsGate authorizes the OIDC settings endpoints.
//
//   - auth enabled: an authenticated ADMIN session is required.
//   - auth disabled: first-time bootstrap is allowed only while no
//     admin exists AND the request reached us directly over loopback,
//     OR it carries the explicit LOOM_SETUP_TOKEN. This gating is
//     deliberate: before OIDC is enabled there is no login to prove
//     identity, so a LAN/reverse-proxy caller could otherwise point the
//     issuer at their own IdP and take over the instance. An existing
//     admin session also passes.
//
// It writes the response and returns ok=false when the caller is
// rejected, including 503 when admin count cannot be read.
func (h *Handler) settingsGate(w http.ResponseWriter, r *http.Request, s model.AuthSettings) (*model.User, bool) {
	user := h.CurrentUser(r)
	if s.Enabled {
		if user == nil {
			writeErr(w, http.StatusUnauthorized, "login required")
			return nil, false
		}
		if !user.IsAdmin {
			writeErr(w, http.StatusForbidden, "admin required")
			return nil, false
		}
		return user, true
	}
	if user != nil && user.IsAdmin {
		return user, true
	}
	n, err := h.Store.CountAdmins()
	if err != nil {
		log.Printf("api: count admins: %v", err)
		writeErr(w, http.StatusServiceUnavailable, "auth settings unavailable")
		return nil, false
	}
	if n == 0 && (isLoopbackRequest(r) || setupTokenMatches(r)) {
		return user, true
	}
	if user == nil {
		writeErr(w, http.StatusUnauthorized, "login required")
	} else {
		writeErr(w, http.StatusForbidden, "admin required")
	}
	return nil, false
}

func (h *Handler) authSettingsRoute(w http.ResponseWriter, r *http.Request) {
	s, ok := h.authSettingsOr503(w)
	if !ok {
		return
	}
	switch r.Method {
	case http.MethodGet:
		if _, ok := h.settingsGate(w, r, s); !ok {
			return
		}
		v := s.Sanitized()
		if cb, ok := effectiveCallbackURL(s, r); ok {
			v.CallbackURL = cb
		}
		writeJSON(w, 200, v)
	case http.MethodPut:
		if _, ok := h.settingsGate(w, r, s); !ok {
			return
		}
		var body struct {
			Issuer       *string `json:"issuer"`
			ClientID     *string `json:"client_id"`
			ClientSecret *string `json:"client_secret"`
			Enabled      *bool   `json:"enabled"`
			RequireAuth  *bool   `json:"require_auth"`
			PublicURL    *string `json:"public_url"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		next := s
		if body.Issuer != nil {
			next.Issuer = strings.TrimSpace(*body.Issuer)
		}
		if body.ClientID != nil {
			next.ClientID = strings.TrimSpace(*body.ClientID)
		}
		if body.ClientSecret != nil && *body.ClientSecret != "" {
			next.ClientSecret = *body.ClientSecret
		}
		if body.Enabled != nil {
			next.Enabled = *body.Enabled
		}
		if body.RequireAuth != nil {
			next.RequireAuth = *body.RequireAuth
		}
		if body.PublicURL != nil {
			norm, err := normalizePublicURL(*body.PublicURL)
			if err != nil {
				writeErr(w, http.StatusBadRequest, "public_url must be an http(s) URL")
				return
			}
			next.PublicURL = norm
		}
		if next.Issuer != "" {
			if err := auth.ValidateIssuer(next.Issuer); err != nil {
				writeErr(w, http.StatusBadRequest, "issuer must be an https:// URL")
				return
			}
		}
		if next.Enabled && (next.Issuer == "" || next.ClientID == "" || next.ClientSecret == "") {
			writeErr(w, http.StatusBadRequest, "issuer, client ID and secret are required to enable auth")
			return
		}
		stored, err := h.Store.UpdateAuthSettings(next)
		if err != nil {
			log.Printf("api: update auth settings: %v", err)
			writeErr(w, 500, "could not save settings")
			return
		}
		v := stored.Sanitized()
		if cb, ok := effectiveCallbackURL(stored, r); ok {
			v.CallbackURL = cb
		}
		writeJSON(w, 200, v)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// authTest probes an UNSAVED OIDC config (OSS-128): it runs discovery
// against the supplied issuer and reports the endpoints found. It never
// persists anything, never enables auth, and never echoes the secret.
func (h *Handler) authTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s, ok := h.authSettingsOr503(w)
	if !ok {
		return
	}
	if _, ok := h.settingsGate(w, r, s); !ok {
		return
	}
	var body struct {
		Issuer       string `json:"issuer"`
		ClientID     string `json:"client_id"`
		ClientSecret string `json:"client_secret"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	issuer := strings.TrimRight(strings.TrimSpace(body.Issuer), "/")
	if issuer == "" || strings.TrimSpace(body.ClientID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "issuer and client ID are required"})
		return
	}
	// NOTE: client_secret is intentionally unused beyond parsing; the
	// test is discovery-only and the secret is never logged or echoed.
	d, err := auth.Discover(issuer)
	if err != nil {
		// Admin-only diagnostic: surface why the test failed, but never
		// the secret (it is not part of err).
		writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok": true, "issuer": d.Issuer,
		"authorization_endpoint": d.AuthorizationEndpoint,
		"token_endpoint":         d.TokenEndpoint,
		"jwks_uri":               d.JwksURI,
	})
}

// requestBaseURL derives a base URL from the request for DISPLAY only
// (settings when auth is disabled). Host / X-Forwarded-Proto are
// attacker-controlled, so this value is never used to build a login
// redirect once auth is enabled.
func requestBaseURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

// normalizePublicURL trims space, strips one trailing slash, and
// validates http(s). Empty means unset (request-derived fallback).
func normalizePublicURL(raw string) (string, error) {
	v := strings.TrimRight(strings.TrimSpace(raw), "/")
	if v == "" {
		return "", nil
	}
	u, err := url.Parse(v)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("public_url must be an http(s) URL")
	}
	return v, nil
}

// effectiveCallbackURL prefers the configured public base URL. When
// auth is enabled an explicit public_url is REQUIRED: deriving the
// redirect URI from the request Host (or X-Forwarded-Proto) would let
// an attacker who controls those headers redirect the code/state.
// With auth disabled it may still derive a display-only value.
func effectiveCallbackURL(s model.AuthSettings, r *http.Request) (string, bool) {
	base := strings.TrimSpace(s.PublicURL)
	if base == "" {
		if s.Enabled {
			return "", false
		}
		base = requestBaseURL(r)
	}
	return strings.TrimRight(base, "/") + "/api/auth/callback", true
}

func (h *Handler) login(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s, ok := h.authSettingsOr503(w)
	if !ok {
		return
	}
	if !s.Enabled {
		writeErr(w, http.StatusBadRequest, "auth is not enabled")
		return
	}
	if s.Issuer == "" || s.ClientID == "" {
		writeErr(w, http.StatusBadRequest, "OIDC is not configured")
		return
	}
	redirectURI, ok := effectiveCallbackURL(s, r)
	if !ok {
		writeErr(w, http.StatusBadRequest, "public_url must be configured before login")
		return
	}
	d, err := auth.Discover(s.Issuer)
	if err != nil {
		log.Printf("api: OIDC discovery: %v", err)
		writeErr(w, http.StatusBadGateway, "authentication provider unavailable")
		return
	}
	state, err := auth.NewState()
	if err != nil {
		log.Printf("api: OIDC state: %v", err)
		writeErr(w, 500, "could not start login")
		return
	}
	verifier, err := auth.NewVerifier()
	if err != nil {
		log.Printf("api: OIDC verifier: %v", err)
		writeErr(w, 500, "could not start login")
		return
	}
	nonce, err := auth.NewState()
	if err != nil {
		log.Printf("api: OIDC nonce: %v", err)
		writeErr(w, 500, "could not start login")
		return
	}
	if !h.pending().Create(state, verifier, nonce, redirectURI) {
		writeErr(w, http.StatusServiceUnavailable, "too many pending logins")
		return
	}
	secure := auth.SecureRequest(r, s.PublicURL)
	auth.SetStateCookie(w, state, secure)
	http.Redirect(w, r, auth.LoginURL(d, s.ClientID, redirectURI, state, nonce, auth.ChallengeS256(verifier)), http.StatusFound)
}

func (h *Handler) callback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	s, ok := h.authSettingsOr503(w)
	if !ok {
		return
	}
	if !s.Enabled {
		writeErr(w, http.StatusBadRequest, "auth is not enabled")
		return
	}
	secure := auth.SecureRequest(r, s.PublicURL)
	// The state cookie is one-shot: clear it on every callback attempt.
	defer auth.ClearStateCookie(w, secure)
	q := r.URL.Query()
	if q.Get("error") != "" {
		writeErr(w, http.StatusBadRequest, "login was cancelled or rejected")
		return
	}
	state := q.Get("state")
	if !auth.StateCookieMatches(r, state) {
		writeErr(w, http.StatusBadRequest, "login state mismatch")
		return
	}
	pend, ok := h.pending().Consume(state)
	if !ok {
		writeErr(w, http.StatusBadRequest, "unknown or expired login")
		return
	}
	d, err := auth.Discover(s.Issuer)
	if err != nil {
		log.Printf("api: OIDC discovery: %v", err)
		writeErr(w, http.StatusBadGateway, "authentication provider unavailable")
		return
	}
	idToken, err := auth.Exchange(d.TokenEndpoint, s.ClientID, s.ClientSecret, q.Get("code"), pend.Verifier, pend.RedirectURI)
	if err != nil {
		log.Printf("api: OIDC token exchange: %v", err)
		writeErr(w, http.StatusBadGateway, "authentication provider unavailable")
		return
	}
	id, err := auth.VerifyIDToken(d.JwksURI, d.Issuer, s.ClientID, idToken, pend.Nonce)
	if err != nil {
		log.Printf("api: OIDC id_token: %v", err)
		writeErr(w, http.StatusUnauthorized, "login rejected")
		return
	}
	user, err := h.Store.UpsertUserBySubject(s.Issuer, id.Subject, id.Email, id.Name)
	if err != nil {
		log.Printf("api: upsert user: %v", err)
		writeErr(w, 500, "could not complete sign-in")
		return
	}
	user, err = syncAdminOnLogin(h.Store, user, id.Groups)
	if err != nil {
		log.Printf("api: admin sync: %v", err)
		writeErr(w, 500, "could not complete sign-in")
		return
	}
	// The first admin login claims legacy unowned boards once. The
	// store makes this idempotent; a non-admin never claims them.
	if user.IsAdmin {
		if _, err := h.Store.ClaimUnownedBoards(user.ID); err != nil {
			log.Printf("api: claim unowned boards: %v", err)
			writeErr(w, 500, "could not complete sign-in")
			return
		}
	}
	raw, hash, err := auth.MintToken()
	if err != nil {
		log.Printf("api: mint session token: %v", err)
		writeErr(w, 500, "could not complete sign-in")
		return
	}
	exp := time.Now().Add(auth.SessionTTL)
	if _, err := h.Store.CreateSession(user.ID, hash, exp); err != nil {
		log.Printf("api: create session: %v", err)
		writeErr(w, 500, "could not complete sign-in")
		return
	}
	auth.SetSessionCookie(w, raw, exp, secure)
	http.Redirect(w, r, "/", http.StatusFound)
}

// syncAdminOnLogin applies the admin-bit rules (OSS-136) after
// UpsertUserBySubject and before session creation, using the verified
// token groups (exact case-sensitive "admin"):
//
//  1. groups contain "admin" -> ensure admin true.
//  2. else if no admins exist -> ensure admin true (first-user bootstrap).
//  3. else if user is admin and more than one admin exists -> demote.
//  4. otherwise leave as-is (sole-admin guard keeps the last admin).
func syncAdminOnLogin(st interface {
	SetUserAdmin(userID string, admin bool) (model.User, error)
	CountAdmins() (int, error)
}, user model.User, groups []string) (model.User, error) {
	for _, g := range groups {
		if g == "admin" {
			if user.IsAdmin {
				return user, nil
			}
			return st.SetUserAdmin(user.ID, true)
		}
	}
	n, err := st.CountAdmins()
	if err != nil {
		return user, err
	}
	if n == 0 {
		if user.IsAdmin {
			return user, nil
		}
		return st.SetUserAdmin(user.ID, true)
	}
	if user.IsAdmin && n > 1 {
		updated, err := st.SetUserAdmin(user.ID, false)
		if err != nil {
			return user, err
		}
		// A demoted admin must not keep a session that the UI still
		// treats as admin-capable. Revoke every session for that user
		// when the store supports it (optional interface, no store
		// signature change required).
		if rv, ok := st.(interface{ DeleteUserSessions(string) error }); ok {
			if err := rv.DeleteUserSessions(user.ID); err != nil {
				return updated, err
			}
		}
		return updated, nil
	}
	return user, nil
}

func (h *Handler) logout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	// Fail-closed settings only affect the Secure flag here; logout must
	// still succeed even if the store is unhappy.
	secure := auth.SecureRequest(r, h.authSettings().PublicURL)
	if raw := auth.TokenFromRequest(r); raw != "" {
		if err := h.Store.DeleteSession(auth.HashToken(raw)); err != nil {
			log.Printf("api: delete session: %v", err)
		}
	}
	auth.ClearSessionCookie(w, secure)
	auth.ClearStateCookie(w, secure)
	w.WriteHeader(http.StatusNoContent)
}

// boardMembers handles /api/boards/{id}/members... It is called from
// boardSub (same mux pattern) when the sub-path starts with "members".
func (h *Handler) boardMembers(w http.ResponseWriter, r *http.Request, id, sub string) {
	user := h.CurrentUser(r)
	s := h.authSettings()
	tree, err := h.Store.GetTree(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "board not found")
		return
	}
	if !canAdmin(s, tree.Board, user) {
		if user == nil {
			writeErr(w, http.StatusUnauthorized, "login required")
		} else {
			writeErr(w, http.StatusForbidden, "only the board owner manages members")
		}
		return
	}
	rest2 := strings.TrimPrefix(sub, "members")
	if rest2 == "" || rest2 == "/" {
		switch r.Method {
		case http.MethodGet:
			members, err := h.Store.ListBoardMembers(id)
			if err != nil {
				log.Printf("api: list members %s: %v", id, err)
				writeErr(w, 500, "could not list members")
				return
			}
			// Enrich with email/name so the share dialog can show people,
			// not just opaque user ids.
			type memberView struct {
				model.BoardMember
				Email string `json:"email,omitempty"`
				Name  string `json:"name,omitempty"`
			}
			views := make([]memberView, 0, len(members))
			for _, m := range members {
				v := memberView{BoardMember: m}
				if u, err := h.Store.GetUser(m.UserID); err == nil {
					v.Email, v.Name = u.Email, u.Name
				}
				views = append(views, v)
			}
			writeJSON(w, 200, views)
		case http.MethodPost:
			var body struct {
				UserID string `json:"user_id"`
				Email  string `json:"email"`
				Role   string `json:"role"`
			}
			if !decodeJSON(w, r, &body) {
				return
			}
			uid := strings.TrimSpace(body.UserID)
			if uid == "" && strings.TrimSpace(body.Email) != "" {
				u, err := h.Store.GetUserByEmail(strings.TrimSpace(body.Email))
				if err != nil {
					writeErr(w, http.StatusNotFound, "no such user (they must log in once first)")
					return
				}
				uid = u.ID
			}
			if uid == "" {
				writeErr(w, http.StatusBadRequest, "user_id or email is required")
				return
			}
			if _, err := h.Store.GetUser(uid); err != nil {
				writeErr(w, http.StatusNotFound, "no such user")
				return
			}
			m, err := h.Store.SetBoardMember(id, uid, body.Role)
			if err != nil {
				log.Printf("api: set member %s/%s: %v", id, uid, err)
				writeErr(w, http.StatusBadRequest, "could not set member role")
				return
			}
			writeJSON(w, 201, m)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		}
		return
	}
	uid := strings.TrimPrefix(rest2, "/")
	if strings.Contains(uid, "/") || uid == "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	switch r.Method {
	case http.MethodPatch:
		var body struct {
			Role string `json:"role"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		m, err := h.Store.SetBoardMember(id, uid, body.Role)
		if err != nil {
			log.Printf("api: set member %s/%s: %v", id, uid, err)
			writeErr(w, http.StatusBadRequest, "could not set member role")
			return
		}
		writeJSON(w, 200, m)
	case http.MethodDelete:
		if err := h.Store.RemoveBoardMember(id, uid); err != nil {
			log.Printf("api: remove member %s/%s: %v", id, uid, err)
			writeErr(w, http.StatusNotFound, "member not found")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// BootstrapBoard returns the first board tree visible to the requester
// (nil when none is visible); used for __BOOTSTRAP_DATA__ so private
// boards never leak into the app shell.
func (h *Handler) BootstrapBoard(r *http.Request) *model.BoardTree {
	user := h.CurrentUser(r)
	s := h.authSettings()
	boards, err := h.Store.ListBoards()
	if err != nil {
		return nil
	}
	for _, b := range boards {
		if !canRead(s, b, user, h.boardRole(b.ID, user)) {
			continue
		}
		if t, err := h.Store.GetTree(b.ID); err == nil {
			return &t
		}
	}
	return nil
}

// visibleBoards filters ListBoards to what the requester may see.
func (h *Handler) visibleBoards(user *model.User) ([]model.Board, error) {
	s := h.authSettings()
	boards, err := h.Store.ListBoards()
	if err != nil {
		return nil, err
	}
	out := []model.Board{}
	for _, b := range boards {
		if canRead(s, b, user, h.boardRole(b.ID, user)) {
			out = append(out, b)
		}
	}
	return out, nil
}
