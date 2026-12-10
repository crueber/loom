// SQLite-backed Store implementation (cgo via mattn/go-sqlite3).
// Same Store interface as the file backend; schema matches schema.sql.
// Selected automatically when --data points at a .db/.sqlite/.sqlite3 file.
package store

import (
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/mattn/go-sqlite3"

	"github.com/crueber/loom/internal/model"
)

//go:embed schema.sql
var sqliteSchema string

// iconsTableCap bounds the server icon cache so it cannot grow without
// limit. The eviction trigger below keeps the most recently fetched
// rows (LRU-ish: access does not refresh fetched_at, only save does).
const iconsTableCap = 500

// SQLiteStore persists boards/columns/cards/blocks in SQLite.
type SQLiteStore struct {
	// db is the write handle: every transaction begins IMMEDIATE
	// (_txlock=immediate) so a read-then-write transaction can never
	// fail to upgrade with SQLITE_BUSY_SNAPSHOT.
	db *sql.DB
	// rdb is the read handle: plain deferred transactions, used for
	// snapshot reads (GetTree) so they take no write lock and do not
	// starve behind writers. WAL keeps readers and the writer apart.
	rdb *sql.DB
}

// OpenSQLite opens (creating if needed) the SQLite database at path
// and applies the schema.
func OpenSQLite(path string) (*SQLiteStore, error) {
	// OSS-96: _foreign_keys=on enforces the schema's ON DELETE CASCADE
	// clauses (columns -> cards -> blocks, boards -> columns). Without
	// it SQLite ignores the clauses and deleting a column/board/card
	// orphans child rows.
	//
	// _txlock=immediate is on the write handle only: every Begin() there
	// takes the write lock up front, so a transaction that starts with
	// reads can never fail to upgrade with SQLITE_BUSY_SNAPSHOT when
	// another connection wrote in between. The read handle keeps
	// deferred transactions (a WAL snapshot read), which must not hold
	// the write lock.
	base := path + "?mode=rwc&_journal_mode=WAL&_busy_timeout=5000&_foreign_keys=on"
	db, err := sql.Open("sqlite3", base+"&_txlock=immediate")
	if err != nil {
		return nil, err
	}
	rdb, err := sql.Open("sqlite3", base)
	if err != nil {
		db.Close()
		return nil, err
	}
	if _, err := db.Exec(sqliteSchema); err != nil {
		db.Close()
		rdb.Close()
		return nil, fmt.Errorf("apply schema: %w", err)
	}
	// Migrations. Only "duplicate column name" (the column already
	// exists) may be ignored; anything else (disk full, locked,
	// constraint, syntax) must fail startup rather than silently leave
	// the database half-migrated.
	migrations := []string{
		// Pre-background databases.
		`ALTER TABLE boards ADD COLUMN background TEXT NOT NULL DEFAULT ''`,
		// Pre-todo databases.
		`ALTER TABLE blocks ADD COLUMN checked INTEGER NOT NULL DEFAULT 0`,
		// Pre-auth databases (OSS-50).
		`ALTER TABLE boards ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE boards ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'`,
		`INSERT OR IGNORE INTO auth_settings(id) VALUES(1)`,
		// Pre-backfill databases (OSS-71): first-sign-in claim flag.
		`ALTER TABLE auth_settings ADD COLUMN oidc_backfill_done INTEGER NOT NULL DEFAULT 0`,
		// Pre-public-URL databases (OSS-137): OIDC callback display.
		`ALTER TABLE auth_settings ADD COLUMN public_url TEXT NOT NULL DEFAULT ''`,
		// Pre-admin databases (OSS-136): admin bit on users.
		`ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0`,
		// Pre-avatar databases (OSS-173): stored Landscape seed,
		// assigned once per user, never regenerated on later visits.
		`ALTER TABLE users ADD COLUMN avatar_seed TEXT NOT NULL DEFAULT ''`,
		// Pre-checklist databases: todo items live as JSON here.
		`ALTER TABLE blocks ADD COLUMN items TEXT NOT NULL DEFAULT ''`,
		// Pre-prefs databases (OSS-83): per-user preferences.
		`CREATE TABLE IF NOT EXISTS user_prefs (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, theme TEXT NOT NULL DEFAULT 'paper', language TEXT NOT NULL DEFAULT 'en', animations INTEGER NOT NULL DEFAULT 1)`,
		// Pre-animation databases (OSS-158): default ON, backfill existing rows.
		`ALTER TABLE user_prefs ADD COLUMN animations INTEGER NOT NULL DEFAULT 1`,
		`UPDATE user_prefs SET animations=1 WHERE animations IS NULL`,
		// Pre-icon-cache databases (OSS-82 child scope).
		`CREATE TABLE IF NOT EXISTS icons (
  host TEXT PRIMARY KEY,
  content_type TEXT NOT NULL DEFAULT '',
  blob BLOB NOT NULL,
  fetched_at TEXT NOT NULL
)`,
		// Cap the icon cache: AFTER INSERT (including INSERT OR REPLACE)
		// evict the least recently fetched rows above iconsTableCap.
		// rowid is the tiebreak because Julianday carries millisecond
		// precision, so a burst of saves can share a timestamp; ties
		// then fall back to insertion order (newest kept).
		`DROP TRIGGER IF EXISTS icons_cap`,
		fmt.Sprintf(`CREATE TRIGGER IF NOT EXISTS icons_cap AFTER INSERT ON icons
WHEN (SELECT COUNT(*) FROM icons) > %d
BEGIN
  DELETE FROM icons WHERE host NOT IN (SELECT host FROM icons ORDER BY julianday(fetched_at) DESC, rowid DESC LIMIT %d);
END`, iconsTableCap, iconsTableCap),
		// Ticket 8: images may belong to a board (nullable; legacy rows
		// and unbound uploads keep NULL).
		`ALTER TABLE images ADD COLUMN board_id TEXT`,
	}
	for _, stmt := range migrations {
		if err := applyMigration(db, stmt); err != nil {
			db.Close()
			rdb.Close()
			return nil, err
		}
	}
	return &SQLiteStore{db: db, rdb: rdb}, nil
}

// applyMigration runs one startup migration. A "duplicate column name"
// error means the target column already exists and is the only expected
// error; every other failure is returned so startup fails loudly.
func applyMigration(db *sql.DB, stmt string) error {
	if _, err := db.Exec(stmt); err != nil {
		if isDuplicateColumnErr(err) {
			return nil
		}
		return fmt.Errorf("migrate %q: %w", stmt, err)
	}
	return nil
}

func isDuplicateColumnErr(err error) bool {
	var se sqlite3.Error
	if errors.As(err, &se) {
		return se.Code == sqlite3.ErrError && strings.Contains(strings.ToLower(se.Error()), "duplicate column name")
	}
	return strings.Contains(strings.ToLower(err.Error()), "duplicate column name")
}

// Close releases both database handles.
func (s *SQLiteStore) Close() error {
	err := s.db.Close()
	if rerr := s.rdb.Close(); err == nil {
		err = rerr
	}
	return err
}

func ts(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func parseTS(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}

// queryer is satisfied by *sql.DB and *sql.Tx, so the same read helpers
// serve both pooled reads and snapshot reads inside GetTree.
type queryer interface {
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

// nextPosition returns MAX(position)+1 for rows matching the trusted
// internal where clause, inside the caller's write transaction. Using
// MAX+1 instead of COUNT keeps positions collision-free after deletes
// (COUNT would reuse a live position and violate ordering).
func nextPosition(tx *sql.Tx, table, where string, args ...any) (int, error) {
	q := `SELECT COALESCE(MAX(position)+1,0) FROM ` + table
	if where != "" {
		q += ` WHERE ` + where
	}
	var pos int
	if err := tx.QueryRow(q, args...).Scan(&pos); err != nil {
		return 0, err
	}
	return pos, nil
}

func (s *SQLiteStore) ListBoards() ([]model.Board, error) {
	rows, err := s.db.Query(`SELECT id,title,COALESCE(background,''),position,COALESCE(owner_id,''),COALESCE(visibility,'public'),created_at,updated_at FROM boards ORDER BY position`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.Board
	for rows.Next() {
		var b model.Board
		var ca, ua string
		if err := rows.Scan(&b.ID, &b.Title, &b.Background, &b.Position, &b.OwnerID, &b.Visibility, &ca, &ua); err != nil {
			return nil, err
		}
		b.CreatedAt, b.UpdatedAt = parseTS(ca), parseTS(ua)
		out = append(out, b)
	}
	if out == nil {
		out = []model.Board{}
	}
	return out, rows.Err()
}

func (s *SQLiteStore) CreateBoard(title string) (model.Board, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return model.Board{}, err
	}
	defer tx.Rollback()
	pos, err := nextPosition(tx, "boards", "")
	if err != nil {
		return model.Board{}, err
	}
	b := model.NewBoard(title, pos)
	b.Visibility = model.VisibilityPublic
	if _, err := tx.Exec(`INSERT INTO boards(id,title,background,position,owner_id,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
		b.ID, b.Title, b.Background, b.Position, b.OwnerID, b.Visibility, ts(b.CreatedAt), ts(b.UpdatedAt)); err != nil {
		return model.Board{}, err
	}
	return b, tx.Commit()
}

func getBoard(q queryer, id string) (model.Board, error) {
	var b model.Board
	var ca, ua string
	err := q.QueryRow(`SELECT id,title,COALESCE(background,''),position,COALESCE(owner_id,''),COALESCE(visibility,'public'),created_at,updated_at FROM boards WHERE id=?`, id).
		Scan(&b.ID, &b.Title, &b.Background, &b.Position, &b.OwnerID, &b.Visibility, &ca, &ua)
	if err == sql.ErrNoRows {
		return b, fmt.Errorf("board not found")
	}
	b.CreatedAt, b.UpdatedAt = parseTS(ca), parseTS(ua)
	return b, err
}

func listColumns(q queryer, boardID string) ([]model.Column, error) {
	rows, err := q.Query(`SELECT id,board_id,title,color,position,collapsed,created_at FROM columns WHERE board_id=? ORDER BY position`, boardID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.Column
	for rows.Next() {
		var c model.Column
		var collapsed int
		var ca string
		if err := rows.Scan(&c.ID, &c.BoardID, &c.Title, &c.Color, &c.Position, &collapsed, &ca); err != nil {
			return nil, err
		}
		c.Collapsed = collapsed != 0
		c.CreatedAt = parseTS(ca)
		out = append(out, c)
	}
	if out == nil {
		out = []model.Column{}
	}
	return out, rows.Err()
}

func listCards(q queryer, columnID string) ([]model.Card, error) {
	rows, err := q.Query(`SELECT id,column_id,position,created_at,updated_at FROM cards WHERE column_id=? ORDER BY position`, columnID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.Card
	for rows.Next() {
		var c model.Card
		var ca, ua string
		if err := rows.Scan(&c.ID, &c.ColumnID, &c.Position, &ca, &ua); err != nil {
			return nil, err
		}
		c.CreatedAt, c.UpdatedAt = parseTS(ca), parseTS(ua)
		blocks, err := listBlocks(q, c.ID)
		if err != nil {
			return nil, err
		}
		c.Blocks = blocks
		out = append(out, c)
	}
	if out == nil {
		out = []model.Card{}
	}
	return out, rows.Err()
}

func listBlocks(q queryer, cardID string) ([]model.Block, error) {
	rows, err := q.Query(`SELECT id,type,position,url,title,content,image_url,thumb_url,alt,COALESCE(checked,0),COALESCE(items,'') FROM blocks WHERE card_id=? ORDER BY position`, cardID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.Block
	for rows.Next() {
		var b model.Block
		var checked int
		var itemsRaw string
		if err := rows.Scan(&b.ID, &b.Type, &b.Position, &b.URL, &b.Title, &b.Content, &b.ImageURL, &b.ThumbURL, &b.Alt, &checked, &itemsRaw); err != nil {
			return nil, err
		}
		b.Checked = checked != 0
		if itemsRaw != "" {
			if err := json.Unmarshal([]byte(itemsRaw), &b.Items); err != nil {
				// Surface corruption instead of silently dropping the
				// checklist; the rest of the board still loads.
				log.Printf("store: block %s: malformed items JSON: %v", b.ID, err)
			}
		}
		out = append(out, b)
	}
	if out == nil {
		out = []model.Block{}
	}
	// Migrate consecutive legacy todo rows into single checklist blocks.
	out = model.NormalizeTodoBlocks(out)
	return out, rows.Err()
}

func (s *SQLiteStore) GetTree(boardID string) (model.BoardTree, error) {
	// One deferred read transaction on the read handle = one WAL
	// snapshot: a concurrent delete/create can no longer produce a tree
	// with columns/cards that disagree, and the read takes no write
	// lock (so it cannot starve writers).
	tx, err := s.rdb.Begin()
	if err != nil {
		return model.BoardTree{}, err
	}
	defer tx.Rollback()
	b, err := getBoard(tx, boardID)
	if err != nil {
		return model.BoardTree{}, err
	}
	cols, err := listColumns(tx, boardID)
	if err != nil {
		return model.BoardTree{}, err
	}
	tree := model.BoardTree{Board: b, Columns: cols, Cards: map[string][]model.Card{}}
	if tree.Columns == nil {
		tree.Columns = []model.Column{}
	}
	for _, c := range cols {
		cards, err := listCards(tx, c.ID)
		if err != nil {
			return model.BoardTree{}, err
		}
		tree.Cards[c.ID] = cards
	}
	return tree, nil
}

func (s *SQLiteStore) UpdateBoard(id, title, background string) (model.Board, error) {
	res, err := s.db.Exec(`UPDATE boards SET title=?, background=?, updated_at=? WHERE id=?`, title, background, ts(time.Now().UTC()), id)
	if err != nil {
		return model.Board{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return model.Board{}, fmt.Errorf("board not found")
	}
	return getBoard(s.db, id)
}

func (s *SQLiteStore) DeleteBoard(id string) error {
	res, err := s.db.Exec(`DELETE FROM boards WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return fmt.Errorf("board not found")
	}
	return nil
}

func (s *SQLiteStore) CreateColumn(boardID, title, color string) (model.Column, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return model.Column{}, err
	}
	defer tx.Rollback()
	pos, err := nextPosition(tx, "columns", "board_id=?", boardID)
	if err != nil {
		return model.Column{}, err
	}
	col := model.NewColumn(boardID, title, color, pos)
	if _, err := tx.Exec(`INSERT INTO columns(id,board_id,title,color,position,collapsed,created_at) VALUES(?,?,?,?,?,?,?)`,
		col.ID, col.BoardID, col.Title, col.Color, col.Position, 0, ts(col.CreatedAt)); err != nil {
		return model.Column{}, err
	}
	return col, tx.Commit()
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (s *SQLiteStore) UpdateColumn(col model.Column) (model.Column, error) {
	res, err := s.db.Exec(`UPDATE columns SET title=?, color=?, position=?, collapsed=? WHERE id=?`,
		col.Title, col.Color, col.Position, boolInt(col.Collapsed), col.ID)
	if err != nil {
		return model.Column{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return model.Column{}, fmt.Errorf("column not found")
	}
	var updated model.Column
	var collapsed int
	var ca string
	err = s.db.QueryRow(`SELECT id,board_id,title,color,position,collapsed,created_at FROM columns WHERE id=?`, col.ID).
		Scan(&updated.ID, &updated.BoardID, &updated.Title, &updated.Color, &updated.Position, &collapsed, &ca)
	updated.Collapsed = collapsed != 0
	updated.CreatedAt = parseTS(ca)
	return updated, err
}

func (s *SQLiteStore) DeleteColumn(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var boardID string
	var pos int
	err = tx.QueryRow(`SELECT board_id,position FROM columns WHERE id=?`, id).Scan(&boardID, &pos)
	if err == sql.ErrNoRows {
		return fmt.Errorf("column not found")
	}
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM columns WHERE id=?`, id); err != nil {
		return err
	}
	// Close the hole so positions stay dense and the next create cannot
	// collide with a surviving row.
	if _, err := tx.Exec(`UPDATE columns SET position=position-1 WHERE board_id=? AND position>?`, boardID, pos); err != nil {
		return err
	}
	return tx.Commit()
}

// uniqueBlockID returns want when it is free (non-empty, unused in this
// batch, not already stored), otherwise mints a fresh id. A duplicate
// client-supplied id is replaced instead of failing the primary-key
// insert; used tracks ids assigned earlier in the same operation.
func uniqueBlockID(tx *sql.Tx, want string, used map[string]struct{}) (string, error) {
	id := want
	for {
		if id == "" {
			id = model.NewID()
			continue
		}
		if _, dup := used[id]; dup {
			id = model.NewID()
			continue
		}
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM blocks WHERE id=?`, id).Scan(&n); err != nil {
			return "", err
		}
		if n == 0 {
			return id, nil
		}
		id = model.NewID()
	}
}

func insertBlock(tx *sql.Tx, cardID string, b *model.Block, pos int, used map[string]struct{}) error {
	id, err := uniqueBlockID(tx, b.ID, used)
	if err != nil {
		return err
	}
	b.ID = id
	used[id] = struct{}{}
	var itemsRaw string
	if len(b.Items) > 0 {
		raw, err := json.Marshal(b.Items)
		if err != nil {
			return err
		}
		itemsRaw = string(raw)
	}
	_, err = tx.Exec(`INSERT INTO blocks(id,card_id,type,position,url,title,content,image_url,thumb_url,alt,checked,items) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		b.ID, cardID, b.Type, pos, b.URL, b.Title, b.Content, b.ImageURL, b.ThumbURL, b.Alt, boolInt(b.Checked), itemsRaw)
	return err
}

func (s *SQLiteStore) CreateCard(columnID string, blocks []model.Block) (model.Card, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return model.Card{}, err
	}
	defer tx.Rollback()
	pos, err := nextPosition(tx, "cards", "column_id=?", columnID)
	if err != nil {
		return model.Card{}, err
	}
	blocks = model.NormalizeTodoBlocks(blocks)
	card := model.NewCard(columnID, pos, blocks)
	if _, err := tx.Exec(`INSERT INTO cards(id,column_id,position,created_at,updated_at) VALUES(?,?,?,?,?)`,
		card.ID, card.ColumnID, card.Position, ts(card.CreatedAt), ts(card.UpdatedAt)); err != nil {
		return model.Card{}, err
	}
	used := map[string]struct{}{}
	for i := range card.Blocks {
		if err := insertBlock(tx, card.ID, &card.Blocks[i], i, used); err != nil {
			return model.Card{}, err
		}
	}
	return card, tx.Commit()
}

func (s *SQLiteStore) UpdateCard(card model.Card) (model.Card, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return model.Card{}, err
	}
	defer tx.Rollback()
	var existingCol string
	err = tx.QueryRow(`SELECT column_id FROM cards WHERE id=?`, card.ID).Scan(&existingCol)
	if err == sql.ErrNoRows {
		return model.Card{}, fmt.Errorf("card not found")
	}
	if err != nil {
		return model.Card{}, err
	}
	card.ColumnID = existingCol
	if _, err := tx.Exec(`DELETE FROM blocks WHERE card_id=?`, card.ID); err != nil {
		return model.Card{}, err
	}
	card.Blocks = model.NormalizeTodoBlocks(card.Blocks)
	used := map[string]struct{}{}
	for i := range card.Blocks {
		card.Blocks[i].Position = i
		if err := insertBlock(tx, card.ID, &card.Blocks[i], i, used); err != nil {
			return model.Card{}, err
		}
	}
	if _, err := tx.Exec(`UPDATE cards SET updated_at=? WHERE id=?`, ts(time.Now().UTC()), card.ID); err != nil {
		return model.Card{}, err
	}
	if err := tx.Commit(); err != nil {
		return model.Card{}, err
	}
	cards, err := listCards(s.db, card.ColumnID)
	if err != nil {
		return model.Card{}, err
	}
	for _, c := range cards {
		if c.ID == card.ID {
			return c, nil
		}
	}
	return model.Card{}, fmt.Errorf("card not found")
}

func (s *SQLiteStore) DeleteCard(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var columnID string
	var pos int
	err = tx.QueryRow(`SELECT column_id,position FROM cards WHERE id=?`, id).Scan(&columnID, &pos)
	if err == sql.ErrNoRows {
		return fmt.Errorf("card not found")
	}
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM cards WHERE id=?`, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE cards SET position=position-1 WHERE column_id=? AND position>?`, columnID, pos); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SQLiteStore) MoveCard(id, toColumnID string, position int) (model.Card, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return model.Card{}, err
	}
	defer tx.Rollback()
	var fromCol string
	var fromPos int
	err = tx.QueryRow(`SELECT column_id, position FROM cards WHERE id=?`, id).Scan(&fromCol, &fromPos)
	if err == sql.ErrNoRows {
		return model.Card{}, fmt.Errorf("card not found")
	}
	if err != nil {
		return model.Card{}, err
	}
	if _, err := tx.Exec(`UPDATE cards SET position = position - 1 WHERE column_id=? AND position > ?`, fromCol, fromPos); err != nil {
		return model.Card{}, err
	}
	var n int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM cards WHERE column_id=?`, toColumnID).Scan(&n); err != nil {
		return model.Card{}, err
	}
	if position < 0 || position > n {
		position = n
	}
	if _, err := tx.Exec(`UPDATE cards SET position = position + 1 WHERE column_id=? AND position >= ?`, toColumnID, position); err != nil {
		return model.Card{}, err
	}
	now := time.Now().UTC()
	if _, err := tx.Exec(`UPDATE cards SET column_id=?, position=?, updated_at=? WHERE id=?`, toColumnID, position, ts(now), id); err != nil {
		return model.Card{}, err
	}
	if err := tx.Commit(); err != nil {
		return model.Card{}, err
	}
	// The move is committed; the re-read is only to return the full card
	// (blocks). A failed or empty re-read must not report the successful
	// commit as an error.
	cards, err := listCards(s.db, toColumnID)
	if err == nil {
		for _, c := range cards {
			if c.ID == id {
				return c, nil
			}
		}
	}
	return model.Card{ID: id, ColumnID: toColumnID, Position: position, Blocks: []model.Block{}, UpdatedAt: now}, nil
}

func (s *SQLiteStore) ImportTree(tree model.BoardTree) (model.BoardTree, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return model.BoardTree{}, err
	}
	defer tx.Rollback()
	pos, err := nextPosition(tx, "boards", "")
	if err != nil {
		return model.BoardTree{}, err
	}
	tree.Board.Position = pos
	if tree.Board.Visibility == "" {
		tree.Board.Visibility = model.VisibilityPublic
	}
	if _, err := tx.Exec(`INSERT INTO boards(id,title,background,position,owner_id,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
		tree.Board.ID, tree.Board.Title, tree.Board.Background, tree.Board.Position, tree.Board.OwnerID, tree.Board.Visibility, ts(tree.Board.CreatedAt), ts(tree.Board.UpdatedAt)); err != nil {
		return model.BoardTree{}, err
	}
	for _, c := range tree.Columns {
		if _, err := tx.Exec(`INSERT INTO columns(id,board_id,title,color,position,collapsed,created_at) VALUES(?,?,?,?,?,?,?)`,
			c.ID, tree.Board.ID, c.Title, c.Color, c.Position, boolInt(c.Collapsed), ts(c.CreatedAt)); err != nil {
			return model.BoardTree{}, err
		}
	}
	used := map[string]struct{}{}
	for colID := range tree.Cards {
		cards := tree.Cards[colID]
		for ci := range cards {
			card := &cards[ci]
			if _, err := tx.Exec(`INSERT INTO cards(id,column_id,position,created_at,updated_at) VALUES(?,?,?,?,?)`,
				card.ID, colID, card.Position, ts(card.CreatedAt), ts(card.UpdatedAt)); err != nil {
				return model.BoardTree{}, err
			}
			for i := range card.Blocks {
				if err := insertBlock(tx, card.ID, &card.Blocks[i], i, used); err != nil {
					return model.BoardTree{}, err
				}
			}
		}
		tree.Cards[colID] = cards
	}
	return tree, tx.Commit()
}

// ImageRecord is one stored upload plus its thumbnail.
type ImageRecord struct {
	ID          string
	ContentType string
	SizeBytes   int
	Width       int
	Height      int
	ThumbWidth  int
	ThumbHeight int
	Blob        []byte
	ThumbBlob   []byte
	CreatedAt   time.Time
}

// SaveImage stores an upload and its thumbnail, returning the id.
func (s *SQLiteStore) SaveImage(contentType string, w, h, tw, th int, blob, thumb []byte) (ImageRecord, error) {
	rec := ImageRecord{
		ID: model.NewID(), ContentType: contentType,
		SizeBytes: len(blob), Width: w, Height: h,
		ThumbWidth: tw, ThumbHeight: th,
		Blob: blob, ThumbBlob: thumb, CreatedAt: time.Now().UTC(),
	}
	_, err := s.db.Exec(`INSERT INTO images(id,content_type,size_bytes,width,height,thumb_width,thumb_height,blob,thumb_blob,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		rec.ID, rec.ContentType, rec.SizeBytes, rec.Width, rec.Height, rec.ThumbWidth, rec.ThumbHeight, rec.Blob, rec.ThumbBlob, ts(rec.CreatedAt))
	return rec, err
}

// GetImage loads an upload by id.
func (s *SQLiteStore) GetImage(id string) (ImageRecord, error) {
	var rec ImageRecord
	var ca string
	err := s.db.QueryRow(`SELECT id,content_type,size_bytes,width,height,thumb_width,thumb_height,blob,thumb_blob,created_at FROM images WHERE id=?`, id).
		Scan(&rec.ID, &rec.ContentType, &rec.SizeBytes, &rec.Width, &rec.Height, &rec.ThumbWidth, &rec.ThumbHeight, &rec.Blob, &rec.ThumbBlob, &ca)
	if err == sql.ErrNoRows {
		return rec, fmt.Errorf("image not found")
	}
	rec.CreatedAt = parseTS(ca)
	return rec, err
}

// SetImageBoard associates an upload with the board it was made on.
// An empty boardID clears the association.
func (s *SQLiteStore) SetImageBoard(imageID, boardID string) error {
	res, err := s.db.Exec(`UPDATE images SET board_id=? WHERE id=?`, boardID, imageID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return fmt.Errorf("image not found")
	}
	return nil
}

// ImageBoard returns the board an upload belongs to; "" for unbound or
// legacy uploads.
func (s *SQLiteStore) ImageBoard(imageID string) (string, error) {
	var boardID sql.NullString
	err := s.db.QueryRow(`SELECT board_id FROM images WHERE id=?`, imageID).Scan(&boardID)
	if err == sql.ErrNoRows {
		return "", fmt.Errorf("image not found")
	}
	if err != nil {
		return "", err
	}
	return boardID.String, nil
}

// DeleteImage removes one stored upload (original + thumbnail).
func (s *SQLiteStore) DeleteImage(imageID string) error {
	res, err := s.db.Exec(`DELETE FROM images WHERE id=?`, imageID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return fmt.Errorf("image not found")
	}
	return nil
}

// AllImageIDs lists every stored upload id so the API can build the
// keep set for pruning.
func (s *SQLiteStore) AllImageIDs() ([]string, error) {
	rows, err := s.db.Query(`SELECT id FROM images`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// PruneUnreferencedImages deletes every upload whose id is not in keep
// and returns how many rows it removed.
func (s *SQLiteStore) PruneUnreferencedImages(keep map[string]struct{}) (int, error) {
	ids, err := s.AllImageIDs()
	if err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	removed := 0
	for _, id := range ids {
		if _, ok := keep[id]; ok {
			continue
		}
		res, err := tx.Exec(`DELETE FROM images WHERE id=?`, id)
		if err != nil {
			return 0, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			removed++
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return removed, nil
}

// PruneImagesOlderThan deletes uploads among ids created before the
// cutoff and returns how many rows it removed (age-based companion to
// PruneUnreferencedImages; creating timestamps come from SQLite so
// time zones and fractional seconds compare correctly).
func (s *SQLiteStore) PruneImagesOlderThan(ids []string, before time.Time) (int, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	removed := 0
	for _, id := range ids {
		res, err := tx.Exec(`DELETE FROM images WHERE id=? AND julianday(created_at) < julianday(?)`, id, ts(before))
		if err != nil {
			return 0, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			removed++
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return removed, nil
}

// SQLiteStore satisfies the Store interface.
var _ Store = (*SQLiteStore)(nil)
