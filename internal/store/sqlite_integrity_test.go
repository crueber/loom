package store

import (
	"bytes"
	"database/sql"
	"log"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/crueber/loom/internal/model"
)

// Ticket 01a243942a63000000af341b53ca51: MAX(position)+1 inside the
// write transaction must keep concurrent creates collision-free.
func TestSQLiteConcurrentCreatePositions(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "pos.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	const n = 25
	for _, kind := range []string{"cards", "columns"} {
		t.Run(kind, func(t *testing.T) {
			b, err := st.CreateBoard("B-" + kind)
			if err != nil {
				t.Fatal(err)
			}
			col, err := st.CreateColumn(b.ID, "C", "")
			if err != nil {
				t.Fatal(err)
			}
			positions := make(chan int, n)
			errs := make(chan error, n)
			var wg sync.WaitGroup
			for i := 0; i < n; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					if kind == "cards" {
						c, err := st.CreateCard(col.ID, nil)
						if err != nil {
							errs <- err
							return
						}
						positions <- c.Position
						return
					}
					c, err := st.CreateColumn(b.ID, "C", "")
					if err != nil {
						errs <- err
						return
					}
					positions <- c.Position
				}()
			}
			wg.Wait()
			close(positions)
			close(errs)
			for err := range errs {
				t.Fatalf("concurrent create: %v", err)
			}
			seen := map[int]bool{}
			for p := range positions {
				if seen[p] {
					t.Fatalf("duplicate position %d", p)
				}
				seen[p] = true
			}
			// Columns start with the seed column at 0, cards with an
			// empty column, so the expected dense range differs.
			lo, hi := 0, n-1
			if kind == "columns" {
				lo, hi = 1, n
			}
			for i := lo; i <= hi; i++ {
				if !seen[i] {
					t.Fatalf("missing position %d (got %v)", i, seen)
				}
			}
		})
	}
}

// Delete then create must not reuse a live position (COUNT-based
// assignment did; MAX+1 does not).
func TestSQLiteDeleteCreatePositionNoCollision(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "delpos.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	b, err := st.CreateBoard("B")
	if err != nil {
		t.Fatal(err)
	}
	col, err := st.CreateColumn(b.ID, "C", "")
	if err != nil {
		t.Fatal(err)
	}
	var cards []model.Card
	for i := 0; i < 4; i++ {
		c, err := st.CreateCard(col.ID, nil)
		if err != nil {
			t.Fatal(err)
		}
		cards = append(cards, c)
	}
	if err := st.DeleteCard(cards[1].ID); err != nil {
		t.Fatal(err)
	}
	fresh, err := st.CreateCard(col.ID, nil)
	if err != nil {
		t.Fatal(err)
	}
	tree, err := st.GetTree(b.ID)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[int]string{}
	for _, c := range tree.Cards[col.ID] {
		if other, dup := seen[c.Position]; dup {
			t.Fatalf("positions collide: %s and %s at %d", other, c.ID, c.Position)
		}
		seen[c.Position] = c.ID
	}
	if seen[fresh.Position] != fresh.ID {
		t.Fatalf("fresh card position %d not in tree: %+v", fresh.Position, seen)
	}
}

// GetTree runs in one snapshot transaction: while a writer churns cards,
// no tree may pair a card with a column it does not belong to, or list a
// column whose card slice is missing. Best-effort consistency probe.
func TestSQLiteGetTreeConsistent(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "tree.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	b, err := st.CreateBoard("B")
	if err != nil {
		t.Fatal(err)
	}
	col, err := st.CreateColumn(b.ID, "C", "")
	if err != nil {
		t.Fatal(err)
	}
	seed, err := st.CreateCard(col.ID, []model.Block{model.NewNoteBlock("seed")})
	if err != nil {
		t.Fatal(err)
	}

	stop := make(chan struct{})
	var wr sync.WaitGroup
	wr.Add(1)
	go func() {
		defer wr.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			c, err := st.CreateCard(col.ID, []model.Block{model.NewNoteBlock("x")})
			if err != nil {
				return
			}
			if i%2 == 0 && c.ID != seed.ID {
				_ = st.DeleteCard(c.ID)
			}
		}
	}()
	for i := 0; i < 100; i++ {
		tree, err := st.GetTree(b.ID)
		if err != nil {
			close(stop)
			wr.Wait()
			t.Fatalf("GetTree: %v", err)
		}
		cols := map[string]bool{}
		for _, c := range tree.Columns {
			cols[c.ID] = true
			if _, ok := tree.Cards[c.ID]; !ok {
				close(stop)
				wr.Wait()
				t.Fatalf("column %s missing card slice", c.ID)
			}
		}
		for colID, cards := range tree.Cards {
			if !cols[colID] {
				close(stop)
				wr.Wait()
				t.Fatalf("cards keyed by unknown column %s", colID)
			}
			for _, c := range cards {
				if c.ColumnID != colID {
					close(stop)
					wr.Wait()
					t.Fatalf("card %s says column %s but is keyed under %s", c.ID, c.ColumnID, colID)
				}
			}
		}
	}
	close(stop)
	wr.Wait()
}

// Concurrent first sign-ins for one identity must yield exactly one row
// and one stable user id (single-statement upsert).
func TestSQLiteUpsertUserBySubjectConcurrent(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "users.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	const n = 20
	ids := make(chan string, n)
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			u, err := st.UpsertUserBySubject("iss", "sub", "a@test", "A")
			if err != nil {
				errs <- err
				return
			}
			ids <- u.ID
		}(i)
	}
	wg.Wait()
	close(ids)
	close(errs)
	for err := range errs {
		t.Fatalf("upsert: %v", err)
	}
	var first string
	for id := range ids {
		if first == "" {
			first = id
		}
		if id != first {
			t.Fatalf("user id changed across upserts: %q vs %q", first, id)
		}
	}
	var count int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM users WHERE issuer='iss' AND subject='sub'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("expected 1 user row, got %d", count)
	}
	// Empty updates must keep stored email/name and the avatar seed must
	// stay stable (OSS-173).
	u, err := st.UpsertUserBySubject("iss", "sub", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if u.Email != "a@test" || u.Name != "A" || u.AvatarSeed == "" {
		t.Fatalf("empty upsert clobbered user: %+v", u)
	}
}

// Startup migrations must ignore only duplicate-column errors.
func TestMigrationErrorHandling(t *testing.T) {
	db, err := sql.Open("sqlite3", filepath.Join(t.TempDir(), "mig.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE t(a TEXT)`); err != nil {
		t.Fatal(err)
	}
	if err := applyMigration(db, `ALTER TABLE t ADD COLUMN a TEXT`); err != nil {
		t.Fatalf("duplicate column must be ignored: %v", err)
	}
	if err := applyMigration(db, `ALTER TABLE missing ADD COLUMN x TEXT`); err == nil {
		t.Fatal("missing-table migration error was swallowed")
	}
	if err := applyMigration(db, `ALTER TABLE t ADD COLUMN`); err == nil {
		t.Fatal("syntax-error migration was swallowed")
	}

	// Re-opening an existing database re-runs every migration and must
	// stay clean (idempotent), including the images.board_id ALTER.
	path := filepath.Join(t.TempDir(), "reopen.db")
	st, err := OpenSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	st2, err := OpenSQLite(path)
	if err != nil {
		t.Fatalf("re-open: %v", err)
	}
	defer st2.Close()
}

func TestSQLiteImageBoardAndPrune(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "img.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var recs []ImageRecord
	for i := 0; i < 3; i++ {
		rec, err := st.SaveImage("image/png", 1, 1, 1, 1, []byte{1}, []byte{2})
		if err != nil {
			t.Fatal(err)
		}
		recs = append(recs, rec)
	}
	b, err := st.CreateBoard("B")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetImageBoard(recs[0].ID, b.ID); err != nil {
		t.Fatal(err)
	}
	got, err := st.ImageBoard(recs[0].ID)
	if err != nil || got != b.ID {
		t.Fatalf("ImageBoard: %q %v", got, err)
	}
	if got, err := st.ImageBoard(recs[1].ID); err != nil || got != "" {
		t.Fatalf("unbound ImageBoard: %q %v", got, err)
	}

	all, err := st.AllImageIDs()
	if err != nil || len(all) != 3 {
		t.Fatalf("AllImageIDs: %v %v", all, err)
	}

	removed, err := st.PruneUnreferencedImages(map[string]struct{}{recs[0].ID: {}})
	if err != nil {
		t.Fatal(err)
	}
	if removed != 2 {
		t.Fatalf("pruned %d, want 2", removed)
	}
	if _, err := st.GetImage(recs[0].ID); err != nil {
		t.Fatalf("kept image gone: %v", err)
	}
	if _, err := st.GetImage(recs[1].ID); err == nil {
		t.Fatal("pruned image still readable")
	}

	// Age-based companion: only ids older than the cutoff go.
	extra, err := st.SaveImage("image/png", 1, 1, 1, 1, []byte{3}, []byte{4})
	if err != nil {
		t.Fatal(err)
	}
	if n, err := st.PruneImagesOlderThan([]string{extra.ID}, time.Now().Add(time.Hour)); err != nil || n != 1 {
		t.Fatalf("PruneImagesOlderThan: n=%d err=%v", n, err)
	}
	if _, err := st.GetImage(extra.ID); err == nil {
		t.Fatal("old image survived prune")
	}
	remaining, err := st.SaveImage("image/png", 1, 1, 1, 1, []byte{5}, []byte{6})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.DeleteImage(remaining.ID); err != nil {
		t.Fatalf("DeleteImage: %v", err)
	}
	if err := st.DeleteImage(recs[2].ID); err == nil {
		// recs[2] was already pruned above; deleting it again must fail.
		t.Fatal("DeleteImage of missing row should error")
	}
}

// The icon cache is capped at iconsTableCap rows by an insert trigger.
func TestIconTableCapSQLite(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "iconcap.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	for i := 0; i < iconsTableCap+20; i++ {
		host := "host-" + strconv.Itoa(i)
		if _, err := st.SaveIcon(host, "image/png", []byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM icons`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count > iconsTableCap {
		t.Fatalf("icon table grew past cap: %d > %d", count, iconsTableCap)
	}
	if count < iconsTableCap-1 {
		t.Fatalf("icon table evicted too aggressively: %d", count)
	}
	if _, err := st.GetIcon("host-" + strconv.Itoa(iconsTableCap+19)); err != nil {
		t.Fatalf("newest icon was evicted: %v", err)
	}
	if _, err := st.GetIcon("host-0"); err == nil {
		t.Fatal("oldest icon survived eviction")
	}

	// Force one timestamp (SQLite date functions keep millisecond
	// precision, so a fast burst of saves ties). Eviction must still be
	// deterministic: ties fall back to insertion order, oldest first.
	if _, err := st.db.Exec(`UPDATE icons SET fetched_at=?`, ts(time.Now().UTC())); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		if _, err := st.SaveIcon("tie-"+strconv.Itoa(i), "image/png", []byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM icons`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != iconsTableCap {
		t.Fatalf("tied insert should keep exactly %d icons, got %d", iconsTableCap, count)
	}
	if _, err := st.GetIcon("tie-4"); err != nil {
		t.Fatalf("newest tied icon evicted: %v", err)
	}
	// 500 rows remain of 505; phase 1 left host-20 as its oldest row,
	// so the five oldest insertions (host-20..host-24) must be gone.
	if _, err := st.GetIcon("host-20"); err == nil {
		t.Fatal("oldest tied icon survived eviction")
	}
}

// Duplicate client-supplied block ids must be re-minted, not fail the
// primary-key insert, and must never steal another card's block row.
func TestSQLiteBlockIDCollisions(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "ids.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	b, err := st.CreateBoard("B")
	if err != nil {
		t.Fatal(err)
	}
	col, err := st.CreateColumn(b.ID, "C", "")
	if err != nil {
		t.Fatal(err)
	}
	other, err := st.CreateCard(col.ID, []model.Block{{ID: "shared", Type: model.BlockNote, Content: "keep"}})
	if err != nil {
		t.Fatal(err)
	}

	card, err := st.CreateCard(col.ID, []model.Block{
		{ID: "dup", Type: model.BlockNote, Content: "one"},
		{ID: "dup", Type: model.BlockNote, Content: "two"},
		{ID: "shared", Type: model.BlockNote, Content: "three"},
	})
	if err != nil {
		t.Fatalf("colliding ids must not fail create: %v", err)
	}
	seen := map[string]bool{}
	for _, blk := range card.Blocks {
		if blk.ID == "" || seen[blk.ID] {
			t.Fatalf("block ids not unique: %+v", card.Blocks)
		}
		seen[blk.ID] = true
	}
	if seen["shared"] {
		t.Fatal("client id was reused instead of re-minted")
	}

	tree, err := st.GetTree(b.ID)
	if err != nil {
		t.Fatal(err)
	}
	var otherBlocks int
	for _, c := range tree.Cards[col.ID] {
		if c.ID == other.ID {
			for _, blk := range c.Blocks {
				if blk.ID == "shared" && blk.Content == "keep" {
					otherBlocks++
				}
			}
		}
	}
	if otherBlocks != 1 {
		t.Fatalf("other card's block was clobbered")
	}

	// UpdateCard with another card's id must also re-mint.
	updated, err := st.UpdateCard(model.Card{ID: card.ID, ColumnID: col.ID, Blocks: []model.Block{
		{ID: "shared", Type: model.BlockNote, Content: "updated"},
	}})
	if err != nil {
		t.Fatalf("update with colliding id: %v", err)
	}
	if len(updated.Blocks) != 1 || updated.Blocks[0].ID == "shared" {
		t.Fatalf("update did not re-mint id: %+v", updated.Blocks)
	}
}

// Malformed blocks.items JSON is logged, not silently dropped.
func TestMalformedBlockItemsLogged(t *testing.T) {
	st, err := OpenSQLite(filepath.Join(t.TempDir(), "items.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	b, err := st.CreateBoard("B")
	if err != nil {
		t.Fatal(err)
	}
	col, err := st.CreateColumn(b.ID, "C", "")
	if err != nil {
		t.Fatal(err)
	}
	card, err := st.CreateCard(col.ID, []model.Block{model.NewNoteBlock("x")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Exec(`UPDATE blocks SET items='{not json' WHERE id=?`, card.Blocks[0].ID); err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	old := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(old)

	tree, err := st.GetTree(b.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(tree.Cards[col.ID]) != 1 {
		t.Fatalf("block dropped: %+v", tree.Cards[col.ID])
	}
	if !strings.Contains(buf.String(), "malformed items JSON") {
		t.Fatalf("corrupt items JSON not logged, log=%q", buf.String())
	}
}
