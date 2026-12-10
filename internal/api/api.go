// Package api implements the JSON API served by the single binary.
// Routes (all under /api):
//
//	GET    /api/boards            list boards
//	POST   /api/boards            {title,background?}
//	GET    /api/boards/{id}       full tree (board + columns + cards)
//	PATCH  /api/boards/{id}       {title,background}
//	DELETE /api/boards/{id}
//	POST   /api/boards/{id}/columns        {title,color}
//	PATCH  /api/columns/{id}               {title,color,position,collapsed}
//	DELETE /api/columns/{id}
//	POST   /api/columns/{id}/cards         {blocks}
//	PATCH  /api/cards/{id}                 full card (blocks edited inline)
//	DELETE /api/cards/{id}
//	POST   /api/cards/{id}/move            {column_id,position}
//	POST   /api/import/v1                  v1 export JSON -> board tree
//	GET    /api/export                     v2 export (boards + trees)
//	GET    /api/linkmeta?url=...           page title for a new link
package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/crueber/loom/internal/auth"
	"github.com/crueber/loom/internal/images"
	"github.com/crueber/loom/internal/model"
	"github.com/crueber/loom/internal/store"
)

// ImageBackend is implemented by stores that can keep uploads
// (currently SQLite; the file backend returns 501).
type ImageBackend interface {
	SaveImage(contentType string, w, h, tw, th int, blob, thumb []byte) (store.ImageRecord, error)
	GetImage(id string) (store.ImageRecord, error)
}

// ImageAccess is an OPTIONAL interface: a store that tracks which board
// an upload belongs to implements it, and the API then enforces that
// board's read ACL on /images/{id}. Stores that do not implement it
// keep today's open serving (ids are unguessable); no storage code
// lives here.
type ImageAccess interface {
	SetImageBoard(imageID, boardID string) error
	ImageBoard(imageID string) (string, error)
	DeleteImage(imageID string) error
}

// Request-size and content limits. CRUD bodies are small; imports are
// the only large payload and get their own (bigger) cap.
const (
	maxCRUDJSONBytes   = 1 << 20  // 1 MiB
	maxImportJSONBytes = 16 << 20 // 16 MiB

	maxTitleRunes     = 200
	maxNoteRunes      = 20_000
	maxURLRunes       = 2048
	maxBlockTitleRune = 500
	maxAltRunes       = 500
	maxTodoItemRunes  = 1_000
	maxBlocksPerCard  = 200
	maxTodoItems      = 500
	maxImportColumns  = 200
	maxImportCards    = 10_000
)

var (
	reHexColor   = regexp.MustCompile(`^#[0-9a-fA-F]{3,8}$`)
	reImagePath  = regexp.MustCompile(`^/images/[0-9a-f]{32}(/thumb)?$`)
	reImageIDRef = regexp.MustCompile(`/images/([0-9a-f]{32})`)
	legacyColors = map[string]bool{"black": true, "silver": true, "gray": true, "grey": true, "white": true, "maroon": true, "red": true, "purple": true, "fuchsia": true, "green": true, "lime": true, "olive": true, "yellow": true, "navy": true, "blue": true, "teal": true, "aqua": true, "orange": true, "brown": true, "pink": true, "cyan": true, "magenta": true, "indigo": true}
)

// Handler wires the store to HTTP routes on a stdlib mux.
type Handler struct {
	Store store.Store

	mu     sync.Mutex
	logins *auth.Logins
}

// pending returns the in-flight OIDC login tracker (lazy, mutex-guarded
// so handlers built as &Handler{Store: st} in tests work unchanged).
func (h *Handler) pending() *auth.Logins {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.logins == nil {
		h.logins = auth.NewLogins()
	}
	return h.logins
}

// setSecurityHeaders applies the baseline hardening headers to a
// response. HTML shell responses get the richer policy from
// SecurityHeaders (wired in cmd/loom/main.go).
func setSecurityHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	setSecurityHeaders(w)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// decodeJSON decodes one JSON object with a hard size cap, rejects
// unknown fields and trailing data, and never echoes decoder internals
// to the client.
func decodeJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	defer r.Body.Close()
	r.Body = http.MaxBytesReader(w, r.Body, maxCRUDJSONBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeErr(w, http.StatusRequestEntityTooLarge, "request body too large")
			return false
		}
		log.Printf("api: decode %s %s: %v", r.Method, r.URL.Path, err)
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	// Exactly one JSON value: anything after the first object is an error.
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		log.Printf("api: trailing JSON in %s %s: %v", r.Method, r.URL.Path, err)
		writeErr(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	return true
}

// secWriter buffers text/html responses so SecurityHeaders can compute
// the per-response hashes of inline scripts (the app shell inlines the
// bootstrap JSON, so its hash cannot be known ahead of time). Non-HTML
// responses stream through untouched.
type secWriter struct {
	http.ResponseWriter
	buf         bytes.Buffer
	status      int
	wroteHeader bool
	html        bool
}

func (w *secWriter) WriteHeader(code int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	w.status = code
	if strings.HasPrefix(strings.ToLower(w.Header().Get("Content-Type")), "text/html") {
		w.html = true
		return
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *secWriter) Write(b []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	if w.html {
		return w.buf.Write(b)
	}
	return w.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (w *secWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// scriptHashes returns CSP sha256 sources for every inline <script>.
func scriptHashes(body []byte) []string {
	lower := bytes.ToLower(body)
	var out []string
	for {
		i := bytes.Index(lower, []byte("<script"))
		if i < 0 {
			break
		}
		lower, body = lower[i:], body[i:]
		open := bytes.IndexByte(body, '>')
		if open < 0 {
			break
		}
		tag := body[:open+1]
		// External scripts (src=...) are covered by 'self'.
		if bytes.Contains(bytes.ToLower(tag), []byte("src=")) {
			lower, body = lower[open+1:], body[open+1:]
			continue
		}
		lower, body = lower[open+1:], body[open+1:]
		end := bytes.Index(bytes.ToLower(body), []byte("</script>"))
		if end < 0 {
			break
		}
		sum := sha256.Sum256(body[:end])
		out = append(out, "'sha256-"+base64.StdEncoding.EncodeToString(sum[:])+"'")
		lower, body = lower[end+9:], body[end+9:]
	}
	return out
}

// SecurityHeaders adds the standard browser hardening headers. HTML
// responses get a CSP with hashes for their inline scripts (the shell's
// bootstrap JSON is request-specific); other responses get a deny-all
// policy. Wire this around the whole mux in cmd/loom/main.go so the app
// shell is covered too.
func SecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hdr := w.Header()
		hdr.Set("X-Content-Type-Options", "nosniff")
		hdr.Set("X-Frame-Options", "DENY")
		hdr.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		// The service worker is the one non-HTML response that must be allowed
		// to reach the network. A deny-all policy on /sw.js is applied to the
		// worker itself, so every fetch it makes (navigations, versioned
		// assets, the manifest) fails, and every navigation ends in the
		// offline page while the server is perfectly healthy. Measured
		// 2026-12-05: with `default-src 'none'` the worker could not fetch
		// "/", so it never seeded its offline template and every navigation
		// fell back.
		if r.URL.Path == "/sw.js" {
			hdr.Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
		} else {
			hdr.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
		}
		sw := &secWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(sw, r)
		if !sw.html {
			return
		}
		csp := "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; " +
			"form-action 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; " +
			"img-src 'self' data: https:; font-src 'self' data:; " +
			"style-src 'self' 'unsafe-inline'; script-src 'self'"
		if hashes := scriptHashes(sw.buf.Bytes()); len(hashes) > 0 {
			csp += " " + strings.Join(hashes, " ")
		}
		hdr.Set("Content-Security-Policy", csp)
		w.WriteHeader(sw.status)
		_, _ = w.Write(sw.buf.Bytes())
	})
}

// Register mounts all API routes onto mux.
func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("/api/boards", h.boards)
	mux.HandleFunc("/api/boards/", h.boardSub)
	mux.HandleFunc("/api/columns/", h.columnSub)
	mux.HandleFunc("/api/cards/", h.cardSub)
	mux.HandleFunc("/api/import/v1", h.importV1)
	mux.HandleFunc("/api/export", h.export)
	mux.HandleFunc("/api/images", h.uploadImage)
	mux.HandleFunc("/api/linkmeta", h.linkMeta)
	mux.HandleFunc("/images/", h.serveImage)
	mux.HandleFunc("/icons/", h.serveIcon)
	mux.HandleFunc("/avatar/", h.serveAvatar)
	h.authRoutes(mux)
}

// requireWriteByBoard enforces content-write rights on a board:
// 404 unknown, 401 anonymous, 403 read-only (viewer / outsider).
func (h *Handler) requireWriteByBoard(w http.ResponseWriter, boardID string, user *model.User) (model.Board, bool) {
	board, role, s, err := h.getBoardAuth(boardID, user)
	if err != nil {
		writeErr(w, http.StatusNotFound, "board not found")
		return model.Board{}, false
	}
	if !canWrite(s, board, user, role) {
		if user == nil {
			writeErr(w, http.StatusUnauthorized, "login required")
		} else {
			writeErr(w, http.StatusForbidden, "read-only access")
		}
		return model.Board{}, false
	}
	return board, true
}

func (h *Handler) boards(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		boards, err := h.visibleBoards(h.CurrentUser(r))
		if err != nil {
			log.Printf("api: list boards: %v", err)
			writeErr(w, 500, "could not list boards")
			return
		}
		if boards == nil {
			boards = []model.Board{}
		}
		writeJSON(w, 200, boards)
	case http.MethodPost:
		s, ok := h.authSettingsOr503(w)
		if !ok {
			return
		}
		// Authorize before decoding when auth would require a session.
		user := h.CurrentUser(r)
		if s.Enabled && user == nil {
			writeErr(w, http.StatusUnauthorized, "login required")
			return
		}
		var body struct {
			Title      string `json:"title"`
			Background string `json:"background"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		title := strings.TrimSpace(body.Title)
		if title == "" {
			writeErr(w, http.StatusBadRequest, "title is required")
			return
		}
		if !checkRunes(title, maxTitleRunes) {
			writeErr(w, http.StatusBadRequest, "title too long")
			return
		}
		// New boards are private + owned when auth is on (anonymous
		// creation would leave an ownerless private board).
		var b model.Board
		var err error
		if s.Enabled {
			b, err = h.Store.CreateBoardWithOwner(title, user.ID, model.VisibilityPrivate)
		} else {
			b, err = h.Store.CreateBoard(title)
		}
		if err != nil {
			log.Printf("api: create board: %v", err)
			writeErr(w, 500, "could not create board")
			return
		}
		// OSS-70: the client (OSS-58) already POSTs the current
		// background so new boards inherit it; persist it here.
		// Store interface stays stable: create then UpdateBoard.
		// Unknown ids fall back to '' (client normBg renders paper).
		if bg := normalizeBackground(body.Background); bg != "" {
			if updated, uerr := h.Store.UpdateBoard(b.ID, b.Title, bg); uerr == nil {
				b = updated
			}
		}
		writeJSON(w, 201, b)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// boardSub handles /api/boards/{id}, /api/boards/{id}/columns and
// /api/boards/{id}/members...
func (h *Handler) boardSub(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/boards/")
	id, sub, _ := strings.Cut(rest, "/")
	if id == "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	if sub == "members" || strings.HasPrefix(sub, "members/") {
		h.boardMembers(w, r, id, sub)
		return
	}
	if sub == "columns" {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if _, ok := h.requireWriteByBoard(w, id, h.CurrentUser(r)); !ok {
			return
		}
		var body struct {
			Title string `json:"title"`
			Color string `json:"color"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		title := strings.TrimSpace(body.Title)
		if !checkRunes(title, maxTitleRunes) {
			writeErr(w, http.StatusBadRequest, "title too long")
			return
		}
		if !validColumnColor(body.Color) {
			writeErr(w, http.StatusBadRequest, "invalid column color")
			return
		}
		col, err := h.Store.CreateColumn(id, title, body.Color)
		if err != nil {
			log.Printf("api: create column: %v", err)
			writeErr(w, 500, "could not create column")
			return
		}
		writeJSON(w, 201, col)
		return
	}
	if sub != "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	user := h.CurrentUser(r)
	switch r.Method {
	case http.MethodGet:
		if _, ok := h.requireRead(w, id, user); !ok {
			return
		}
		tree, err := h.Store.GetTree(id)
		if err != nil {
			log.Printf("api: get tree %s: %v", id, err)
			writeErr(w, http.StatusNotFound, "board not found")
			return
		}
		writeJSON(w, 200, tree)
	case http.MethodPatch:
		var body struct {
			Title      *string `json:"title"`
			Background *string `json:"background"`
			Visibility *string `json:"visibility"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if body.Title == nil && body.Background == nil && body.Visibility == nil {
			writeErr(w, http.StatusBadRequest, "nothing to update")
			return
		}
		var titlePtr string
		if body.Title != nil {
			titlePtr = strings.TrimSpace(*body.Title)
			if titlePtr == "" {
				writeErr(w, http.StatusBadRequest, "title must not be empty")
				return
			}
			if !checkRunes(titlePtr, maxTitleRunes) {
				writeErr(w, http.StatusBadRequest, "title too long")
				return
			}
		}
		var bgPtr string
		if body.Background != nil {
			trimmed := strings.TrimSpace(*body.Background)
			bgPtr = normalizeBackground(trimmed)
			// "paper" is a real swatch id that normalizes to "" (render
			// default); every other unknown id is rejected.
			if trimmed != "" && trimmed != "paper" && bgPtr == "" {
				writeErr(w, http.StatusBadRequest, "unknown board background")
				return
			}
		}
		// Merge with stored values so partial patches never wipe fields.
		board, _, s, err := h.getBoardAuth(id, user)
		if err != nil {
			writeErr(w, http.StatusNotFound, "board not found")
			return
		}
		if body.Visibility != nil {
			if !canAdmin(s, board, user) {
				if user == nil {
					writeErr(w, http.StatusUnauthorized, "login required")
				} else {
					writeErr(w, http.StatusForbidden, "only the board owner changes visibility")
				}
				return
			}
			vis := strings.TrimSpace(*body.Visibility)
			updated, err := h.Store.SetBoardVisibility(id, vis)
			if err != nil {
				log.Printf("api: set board visibility %s: %v", id, err)
				writeErr(w, http.StatusBadRequest, "invalid visibility")
				return
			}
			board = updated
			// First ADMIN setter on a legacy unowned board becomes its
			// owner, so the board stays manageable. canAdmin above
			// already restricted this action to admins.
			if board.OwnerID == "" && user != nil && s.Enabled {
				if owned, err := h.Store.SetBoardOwner(id, user.ID); err == nil {
					board = owned
				}
			}
		}
		if body.Title != nil || body.Background != nil {
			if _, ok := h.requireWriteByBoard(w, id, user); !ok {
				return
			}
			cur, err := h.Store.GetTree(id)
			if err != nil {
				log.Printf("api: get tree %s: %v", id, err)
				writeErr(w, http.StatusNotFound, "board not found")
				return
			}
			title, bg := cur.Board.Title, cur.Board.Background
			if body.Title != nil {
				title = titlePtr
			}
			if body.Background != nil {
				bg = bgPtr
			}
			b, err := h.Store.UpdateBoard(id, title, bg)
			if err != nil {
				log.Printf("api: update board %s: %v", id, err)
				writeErr(w, http.StatusNotFound, "board not found")
				return
			}
			// Preserve the visibility/owner changes above in one reply.
			b.Visibility, b.OwnerID = board.Visibility, board.OwnerID
			writeJSON(w, 200, b)
			return
		}
		writeJSON(w, 200, board)
	case http.MethodDelete:
		board, _, s, err := h.getBoardAuth(id, user)
		if err != nil {
			writeErr(w, http.StatusNotFound, "board not found")
			return
		}
		if !canAdmin(s, board, user) {
			if user == nil {
				writeErr(w, http.StatusUnauthorized, "login required")
			} else {
				writeErr(w, http.StatusForbidden, "only the board owner deletes it")
			}
			return
		}
		// Collect uploads referenced by this board before dropping it so
		// the optional image ACL store can clean them up.
		if tree, err := h.Store.GetTree(id); err == nil {
			defer h.dropImages(imageIDsFromTree(tree))
		}
		if err := h.Store.DeleteBoard(id); err != nil {
			log.Printf("api: delete board %s: %v", id, err)
			writeErr(w, http.StatusNotFound, "board not found")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// columnSub handles /api/columns/{id} and /api/columns/{id}/cards.
func (h *Handler) columnSub(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/columns/")
	id, sub, _ := strings.Cut(rest, "/")
	if id == "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	if sub == "cards" {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		boardID, err := h.Store.BoardIDForColumn(id)
		if err != nil {
			writeErr(w, http.StatusNotFound, "column not found")
			return
		}
		if _, ok := h.requireWriteByBoard(w, boardID, h.CurrentUser(r)); !ok {
			return
		}
		var body struct {
			Blocks []model.Block `json:"blocks"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		if err := validateBlocks(body.Blocks); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid or too-large card content")
			return
		}
		card, err := h.Store.CreateCard(id, body.Blocks)
		if err != nil {
			log.Printf("api: create card in %s: %v", id, err)
			writeErr(w, 500, "could not create card")
			return
		}
		h.bindImages(boardID, imageIDsFromBlocks(card.Blocks))
		writeJSON(w, 201, card)
		return
	}
	if sub != "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	boardID, err := h.Store.BoardIDForColumn(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "column not found")
		return
	}
	if _, ok := h.requireWriteByBoard(w, boardID, h.CurrentUser(r)); !ok {
		return
	}
	switch r.Method {
	case http.MethodPatch:
		var col model.Column
		if !decodeJSON(w, r, &col) {
			return
		}
		if !checkRunes(strings.TrimSpace(col.Title), maxTitleRunes) {
			writeErr(w, http.StatusBadRequest, "title too long")
			return
		}
		if !validColumnColor(col.Color) {
			writeErr(w, http.StatusBadRequest, "invalid column color")
			return
		}
		col.ID = id
		updated, err := h.Store.UpdateColumn(col)
		if err != nil {
			log.Printf("api: update column %s: %v", id, err)
			writeErr(w, http.StatusNotFound, "column not found")
			return
		}
		writeJSON(w, 200, updated)
	case http.MethodDelete:
		if tree, err := h.Store.GetTree(boardID); err == nil {
			var ids []string
			for _, c := range tree.Cards[id] {
				ids = append(ids, imageIDsFromBlocks(c.Blocks)...)
			}
			defer h.dropImages(ids)
		}
		if err := h.Store.DeleteColumn(id); err != nil {
			log.Printf("api: delete column %s: %v", id, err)
			writeErr(w, http.StatusNotFound, "column not found")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// cardSub handles /api/cards/{id} and /api/cards/{id}/move.
func (h *Handler) cardSub(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/cards/")
	id, sub, _ := strings.Cut(rest, "/")
	if id == "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	boardID, err := h.Store.BoardIDForCard(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "card not found")
		return
	}
	user := h.CurrentUser(r)
	if _, ok := h.requireWriteByBoard(w, boardID, user); !ok {
		return
	}
	if sub == "move" {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var body struct {
			ColumnID string `json:"column_id"`
			Position int    `json:"position"`
		}
		if !decodeJSON(w, r, &body) {
			return
		}
		dstBoardID, err := h.Store.BoardIDForColumn(body.ColumnID)
		if err != nil {
			writeErr(w, http.StatusNotFound, "destination column not found")
			return
		}
		// Moving INTO another board is a write on that board, so the
		// caller must be allowed to write it (same-board moves were
		// already authorized above). This closes the cross-board IDOR.
		if dstBoardID != boardID {
			if _, ok := h.requireWriteByBoard(w, dstBoardID, user); !ok {
				return
			}
		}
		card, err := h.Store.MoveCard(id, body.ColumnID, body.Position)
		if err != nil {
			log.Printf("api: move card %s: %v", id, err)
			writeErr(w, http.StatusNotFound, "card not found")
			return
		}
		h.bindImages(dstBoardID, imageIDsFromBlocks(card.Blocks))
		writeJSON(w, 200, card)
		return
	}
	if sub != "" {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	switch r.Method {
	case http.MethodPatch:
		var card model.Card
		if !decodeJSON(w, r, &card) {
			return
		}
		if err := validateBlocks(card.Blocks); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid or too-large card content")
			return
		}
		card.ID = id
		oldIDs := imageIDsFromBlocks(h.cardBlocks(boardID, id))
		updated, err := h.Store.UpdateCard(card)
		if err != nil {
			log.Printf("api: update card %s: %v", id, err)
			writeErr(w, http.StatusNotFound, "card not found")
			return
		}
		newIDs := imageIDsFromBlocks(updated.Blocks)
		h.bindImages(boardID, newIDs)
		// Drop uploads the card no longer references.
		kept := map[string]bool{}
		for _, nid := range newIDs {
			kept[nid] = true
		}
		var removed []string
		for _, oid := range oldIDs {
			if !kept[oid] {
				removed = append(removed, oid)
			}
		}
		h.dropImages(removed)
		writeJSON(w, 200, updated)
	case http.MethodDelete:
		ids := imageIDsFromBlocks(h.cardBlocks(boardID, id))
		if err := h.Store.DeleteCard(id); err != nil {
			log.Printf("api: delete card %s: %v", id, err)
			writeErr(w, http.StatusNotFound, "card not found")
			return
		}
		h.dropImages(ids)
		w.WriteHeader(http.StatusNoContent)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (h *Handler) importV1(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	// Authorize before reading the (potentially large) body.
	s, ok := h.authSettingsOr503(w)
	if !ok {
		return
	}
	user := h.CurrentUser(r)
	if s.Enabled && user == nil {
		writeErr(w, http.StatusUnauthorized, "login required")
		return
	}
	defer r.Body.Close()
	r.Body = http.MaxBytesReader(w, r.Body, maxImportJSONBytes)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeErr(w, http.StatusRequestEntityTooLarge, "import too large")
			return
		}
		log.Printf("api: read import: %v", err)
		writeErr(w, http.StatusBadRequest, "invalid import body")
		return
	}
	tree, err := model.ImportV1(raw)
	if err != nil {
		log.Printf("api: parse v1 import: %v", err)
		writeErr(w, http.StatusBadRequest, "invalid v1 export")
		return
	}
	if len(tree.Columns) > maxImportColumns {
		writeErr(w, http.StatusBadRequest, "import has too many columns")
		return
	}
	total := 0
	for _, cards := range tree.Cards {
		total += len(cards)
		for _, c := range cards {
			if err := validateBlocks(c.Blocks); err != nil {
				writeErr(w, http.StatusBadRequest, "import contains an invalid or too-large URL")
				return
			}
		}
	}
	if total > maxImportCards {
		writeErr(w, http.StatusBadRequest, "import has too many cards")
		return
	}
	// Imports land private + owned when auth is on, like new boards.
	if s.Enabled {
		tree.Board.OwnerID = user.ID
		tree.Board.Visibility = model.VisibilityPrivate
	}
	stored, err := h.Store.ImportTree(tree)
	if err != nil {
		log.Printf("api: import tree: %v", err)
		writeErr(w, 500, "could not import")
		return
	}
	h.bindImages(stored.Board.ID, imageIDsFromTree(stored))
	writeJSON(w, 201, stored)
}

func (h *Handler) export(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	boards, err := h.visibleBoards(h.CurrentUser(r))
	if err != nil {
		log.Printf("api: export boards: %v", err)
		writeErr(w, 500, "could not export")
		return
	}
	type v2 struct {
		Version int               `json:"version"`
		Boards  []model.BoardTree `json:"boards"`
	}
	out := v2{Version: 2, Boards: []model.BoardTree{}}
	for _, b := range boards {
		tree, err := h.Store.GetTree(b.ID)
		if err != nil {
			continue
		}
		out.Boards = append(out.Boards, tree)
	}
	writeJSON(w, 200, out)
}

// uploadImage accepts one multipart file field ("file", jpeg/png/gif,
// <=12MB), stores original + JPEG thumbnail, and returns the image
// block payload to attach to a card.
func (h *Handler) uploadImage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	// Uploads attach to cards later, so they need a session when auth
	// is on. Serving is ACL-checked per board below when the store
	// implements ImageAccess.
	s, ok := h.authSettingsOr503(w)
	if !ok {
		return
	}
	if s.Enabled && h.CurrentUser(r) == nil {
		writeErr(w, http.StatusUnauthorized, "login required")
		return
	}
	backend, ok := h.Store.(ImageBackend)
	if !ok {
		writeErr(w, http.StatusNotImplemented, "image uploads require the SQLite backend")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, images.MaxUploadBytes+1024)
	if err := r.ParseMultipartForm(images.MaxUploadBytes); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid multipart upload")
		return
	}
	f, hdr, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "missing file field")
		return
	}
	defer f.Close()
	raw, err := io.ReadAll(f)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "cannot read upload")
		return
	}
	proc, err := images.Process(raw, hdr.Header.Get("Content-Type"))
	if err != nil {
		log.Printf("api: process image: %v", err)
		writeErr(w, http.StatusBadRequest, "unsupported or invalid image")
		return
	}
	rec, err := backend.SaveImage(proc.ContentType, proc.Width, proc.Height, proc.ThumbWidth, proc.ThumbHeight, proc.Blob, proc.Thumb)
	if err != nil {
		log.Printf("api: save image: %v", err)
		writeErr(w, 500, "could not store image")
		return
	}
	writeJSON(w, 201, map[string]any{
		"id":        rec.ID,
		"url":       "/images/" + rec.ID,
		"thumb_url": "/images/" + rec.ID + "/thumb",
		"width":     rec.Width, "height": rec.Height,
	})
}

// serveImage serves /images/{id} (original) and /images/{id}/thumb
// (JPEG thumbnail) with immutable long-cache headers. Thumbnails keep
// card grids fast; full originals load only on click-through.
func (h *Handler) serveImage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	backend, ok := h.Store.(ImageBackend)
	if !ok {
		writeErr(w, http.StatusNotImplemented, "image serving requires the SQLite backend")
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/images/")
	id, sub, _ := strings.Cut(rest, "/")
	if id == "" || (sub != "" && sub != "thumb") {
		writeErr(w, http.StatusNotFound, "not found")
		return
	}
	// When the store tracks upload ownership, serve only to readers of
	// that board. Unknown/unbound uploads keep today's behavior.
	if ia, ok := h.Store.(ImageAccess); ok {
		if boardID, err := ia.ImageBoard(id); err == nil && boardID != "" {
			user := h.CurrentUser(r)
			board, role, s, berr := h.getBoardAuth(boardID, user)
			if berr != nil || !canRead(s, board, user, role) {
				writeErr(w, http.StatusNotFound, "image not found")
				return
			}
		}
	}
	rec, err := backend.GetImage(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "image not found")
		return
	}
	blob, ctype := rec.Blob, rec.ContentType
	if sub == "thumb" {
		blob, ctype = rec.ThumbBlob, "image/jpeg"
	}
	setSecurityHeaders(w)
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Content-Length", itoa(len(blob)))
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.WriteHeader(200)
	_, _ = w.Write(blob)
}

// validColumnColor accepts the hex presets the UI writes and the legacy
// CSS color names preserved by v1 imports. Anything containing spaces,
// separators or CSS functions (a style-injection attempt) is rejected.
func validColumnColor(c string) bool {
	c = strings.TrimSpace(c)
	if c == "" || reHexColor.MatchString(c) {
		return true
	}
	return legacyColors[strings.ToLower(c)]
}

// checkRunes enforces a rune cap (not a byte cap, so multi-byte text is
// not unfairly truncated).
func checkRunes(s string, max int) bool { return utf8.RuneCountInString(s) <= max }

// hasControl reports control characters that browsers may strip or
// reinterpret inside a URL.
func hasControl(s string) bool {
	return strings.ContainsFunc(s, func(r rune) bool { return unicode.IsControl(r) })
}

// validateLinkURL enforces the strict link scheme allowlist: http,
// https, mailto and tel. Empty is allowed (draft link composer).
func validateLinkURL(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	if len(raw) > maxURLRunes || hasControl(raw) {
		return errors.New("invalid link URL")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" {
		return errors.New("invalid link URL")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "mailto", "tel":
		return nil
	default:
		return errors.New("unsupported link scheme")
	}
}

// validateImageURL allows http(s) images and site-relative /images/…
// uploads (original or /thumb). data: and javascript: are rejected.
func validateImageURL(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	if len(raw) > maxURLRunes || hasControl(raw) {
		return errors.New("invalid image URL")
	}
	if strings.HasPrefix(raw, "/") {
		if reImagePath.MatchString(raw) {
			return nil
		}
		return errors.New("invalid image URL")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("invalid image URL")
	}
	return nil
}

// validateBlocks enforces URL schemes and length/count caps on card
// content before it is stored.
func validateBlocks(blocks []model.Block) error {
	if len(blocks) > maxBlocksPerCard {
		return errors.New("too many blocks")
	}
	for _, b := range blocks {
		if !checkRunes(b.Title, maxBlockTitleRune) || !checkRunes(b.Alt, maxAltRunes) ||
			!checkRunes(b.Content, maxNoteRunes) {
			return errors.New("block content too long")
		}
		switch b.Type {
		case model.BlockLink:
			if err := validateLinkURL(b.URL); err != nil {
				return err
			}
		case model.BlockImage:
			if err := validateImageURL(b.ImageURL); err != nil {
				return err
			}
			if err := validateImageURL(b.ThumbURL); err != nil {
				return err
			}
		case model.BlockTodo:
			if len(b.Items) > maxTodoItems {
				return errors.New("too many todo items")
			}
			for _, it := range b.Items {
				if !checkRunes(it.Content, maxTodoItemRunes) {
					return errors.New("todo item too long")
				}
			}
		}
	}
	return nil
}

// imageIDsFromBlocks lists /images/<id> references in card content.
func imageIDsFromBlocks(blocks []model.Block) []string {
	var ids []string
	seen := map[string]bool{}
	add := func(raw string) {
		for _, m := range reImageIDRef.FindAllStringSubmatch(raw, -1) {
			if len(m) == 2 && !seen[m[1]] {
				seen[m[1]] = true
				ids = append(ids, m[1])
			}
		}
	}
	for _, b := range blocks {
		add(b.ImageURL)
		add(b.ThumbURL)
	}
	return ids
}

// imageIDsFromTree lists image references anywhere in a board tree.
func imageIDsFromTree(tree model.BoardTree) []string {
	var ids []string
	seen := map[string]bool{}
	for _, cards := range tree.Cards {
		for _, c := range cards {
			for _, id := range imageIDsFromBlocks(c.Blocks) {
				if !seen[id] {
					seen[id] = true
					ids = append(ids, id)
				}
			}
		}
	}
	return ids
}

// cardBlocks returns the stored blocks for cardID (nil when unknown).
func (h *Handler) cardBlocks(boardID, cardID string) []model.Block {
	tree, err := h.Store.GetTree(boardID)
	if err != nil {
		return nil
	}
	for _, cards := range tree.Cards {
		for _, c := range cards {
			if c.ID == cardID {
				return c.Blocks
			}
		}
	}
	return nil
}

// bindImages records which board owns each uploaded image (no-op when
// the store does not implement ImageAccess yet).
func (h *Handler) bindImages(boardID string, ids []string) {
	ia, ok := h.Store.(ImageAccess)
	if !ok {
		return
	}
	for _, id := range ids {
		if err := ia.SetImageBoard(id, boardID); err != nil {
			log.Printf("api: bind image %s to board %s: %v", id, boardID, err)
		}
	}
}

// dropImages deletes uploads that are no longer referenced.
func (h *Handler) dropImages(ids []string) {
	ia, ok := h.Store.(ImageAccess)
	if !ok {
		return
	}
	for _, id := range ids {
		if err := ia.DeleteImage(id); err != nil {
			log.Printf("api: delete image %s: %v", id, err)
		}
	}
}

// normalizeBackground validates a board background id against the
// client SWATCHES ids (web/app.js). ” and 'paper' both render as
// paper, so they normalize to ” (no persist needed); unknown ids
// also fall back to ” and are never stored.
func normalizeBackground(bg string) string {
	switch strings.TrimSpace(bg) {
	case "honey", "sage", "sky", "rose", "slate":
		return strings.TrimSpace(bg)
	default:
		return ""
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
