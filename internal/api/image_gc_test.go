package api

import (
	"errors"
	"testing"
	"time"

	"github.com/crueber/loom/internal/model"
	"github.com/crueber/loom/internal/store"
)

// prunerFake adds the optional ImagePruner methods to a Store.
type prunerFake struct {
	store.Store
	images []string
	pruned []string
	cutoff time.Time
}

func (p *prunerFake) AllImageIDs() ([]string, error) {
	return append([]string{}, p.images...), nil
}

func (p *prunerFake) PruneUnreferencedImages(keep map[string]struct{}) (int, error) {
	n := 0
	for _, id := range p.images {
		if _, ok := keep[id]; !ok {
			n++
		}
	}
	return n, nil
}

func (p *prunerFake) PruneImagesOlderThan(ids []string, before time.Time) (int, error) {
	p.pruned = append([]string{}, ids...)
	p.cutoff = before
	return len(ids), nil
}

func TestPruneOrphanImages(t *testing.T) {
	fs, err := store.OpenFile("")
	if err != nil {
		t.Fatal(err)
	}
	board, err := fs.CreateBoard("Images")
	if err != nil {
		t.Fatal(err)
	}
	col, err := fs.CreateColumn(board.ID, "C", "#4c8dff")
	if err != nil {
		t.Fatal(err)
	}
	const keep, keepThumb, orphanOld, orphanNew = "0123456789abcdef0123456789abcdef", "1123456789abcdef0123456789abcdef", "2123456789abcdef0123456789abcdef", "3123456789abcdef0123456789abcdef"
	_, err = fs.CreateCard(col.ID, []model.Block{{
		Type:     model.BlockImage,
		ImageURL: "/images/" + keep,
		ThumbURL: "/images/" + keepThumb + "/thumb",
	}})
	if err != nil {
		t.Fatal(err)
	}

	fake := &prunerFake{Store: fs, images: []string{keep, keepThumb, orphanOld, orphanNew}}
	n, err := PruneOrphanImages(fake)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("pruned %d, want 2", n)
	}
	if len(fake.pruned) != 2 || fake.pruned[0] != orphanOld || fake.pruned[1] != orphanNew {
		t.Fatalf("pruned ids = %v, want only orphans", fake.pruned)
	}
	// The age cutoff must be ~24h ago, not "now" (fresh uploads stay).
	ago := time.Since(fake.cutoff)
	if ago < orphanImageGrace-time.Minute || ago > orphanImageGrace+time.Minute {
		t.Fatalf("cutoff %v is not ~24h ago (%v)", fake.cutoff, ago)
	}
}

func TestPruneOrphanImagesNoPruner(t *testing.T) {
	fs, err := store.OpenFile("")
	if err != nil {
		t.Fatal(err)
	}
	if n, err := PruneOrphanImages(fs); err != nil || n != 0 {
		t.Fatalf("file store: got (%d, %v), want (0, nil)", n, err)
	}
}

// A tree read failure must abort the pass: pruning with an incomplete
// keep set could delete images that are still referenced.
type badTreeStore struct {
	*prunerFake
}

func (b badTreeStore) GetTree(string) (model.BoardTree, error) {
	return model.BoardTree{}, errors.New("boom")
}

func TestPruneOrphanImagesTreeErrorAborts(t *testing.T) {
	fs, err := store.OpenFile("")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fs.CreateBoard("B"); err != nil {
		t.Fatal(err)
	}
	fake := &prunerFake{Store: fs, images: []string{"2123456789abcdef0123456789abcdef"}}
	if n, err := PruneOrphanImages(badTreeStore{prunerFake: fake}); err == nil || n != 0 {
		t.Fatalf("tree error: got (%d, %v), want error and no prune", n, err)
	}
	if len(fake.pruned) != 0 {
		t.Fatalf("pruned despite tree error: %v", fake.pruned)
	}
}
