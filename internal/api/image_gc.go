// Orphaned image cleanup (audit ticket 8).
//
// Uploads are stored before they are attached to a card, and an upload
// can also become unreferenced when a card/board is deleted outside the
// normal API path (import, restore, crash). This helper reconciles the
// images table with the URLs actually present in board trees. It is
// deliberately age-gated so an upload that is still being attached
// survives a restart.
package api

import (
	"fmt"
	"time"

	"github.com/crueber/loom/internal/store"
)

// orphanImageGrace is how old an unreferenced upload must be before it
// is pruned. A freshly uploaded image that has not been attached to a
// card yet survives at least one restart window.
const orphanImageGrace = 24 * time.Hour

// ImagePruner is an OPTIONAL store capability. *store.SQLiteStore
// implements it; the file backend does not. Only AllImageIDs and
// PruneImagesOlderThan are used here — PruneUnreferencedImages is part
// of the same store contract but deletes without an age check, so the
// startup path uses the age-gated variant instead.
type ImagePruner interface {
	AllImageIDs() ([]string, error)
	PruneUnreferencedImages(keep map[string]struct{}) (int, error)
	PruneImagesOlderThan(ids []string, before time.Time) (int, error)
}

// PruneOrphanImages deletes uploads that no board references and that
// are older than orphanImageGrace. It returns the number of images
// removed. Stores without ImagePruner are a no-op (nil error).
//
// If any board tree cannot be read the whole pass is aborted: pruning
// with an incomplete keep set could delete images that are still in
// use. Callers should log the error and continue startup.
func PruneOrphanImages(st store.Store) (int, error) {
	pruner, ok := st.(ImagePruner)
	if !ok {
		return 0, nil
	}
	boards, err := st.ListBoards()
	if err != nil {
		return 0, fmt.Errorf("list boards: %w", err)
	}
	keep := map[string]struct{}{}
	for _, b := range boards {
		tree, err := st.GetTree(b.ID)
		if err != nil {
			return 0, fmt.Errorf("read board %s: %w", b.ID, err)
		}
		for _, id := range imageIDsFromTree(tree) {
			keep[id] = struct{}{}
		}
	}
	all, err := pruner.AllImageIDs()
	if err != nil {
		return 0, fmt.Errorf("list images: %w", err)
	}
	var orphans []string
	for _, id := range all {
		if _, ok := keep[id]; !ok {
			orphans = append(orphans, id)
		}
	}
	if len(orphans) == 0 {
		return 0, nil
	}
	n, err := pruner.PruneImagesOlderThan(orphans, time.Now().Add(-orphanImageGrace))
	if err != nil {
		return 0, fmt.Errorf("prune images: %w", err)
	}
	return n, nil
}
