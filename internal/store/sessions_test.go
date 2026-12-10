package store

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/crueber/loom/internal/model"
)

// DeleteUserSessions revokes every session for one user and leaves other
// users' sessions alone (admin demotion), on both backends, and is a
// no-op when the user has no sessions.
func TestDeleteUserSessions(t *testing.T) {
	fs, err := OpenFile(filepath.Join(t.TempDir(), "loom.json"))
	if err != nil {
		t.Fatal(err)
	}
	sq, err := OpenSQLite(filepath.Join(t.TempDir(), "loom.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer sq.Close()

	for name, st := range map[string]Store{"file": fs, "sqlite": sq} {
		t.Run(name, func(t *testing.T) {
			a, err := st.UpsertUserBySubject("iss", "a-"+name, "a@test", "A")
			if err != nil {
				t.Fatal(err)
			}
			b, err := st.UpsertUserBySubject("iss", "b-"+name, "b@test", "B")
			if err != nil {
				t.Fatal(err)
			}
			expires := time.Now().Add(time.Hour)
			for _, h := range []string{"a1-" + name, "a2-" + name} {
				if _, err := st.CreateSession(a.ID, h, expires); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := st.CreateSession(b.ID, "b1-"+name, expires); err != nil {
				t.Fatal(err)
			}

			d, ok := st.(interface{ DeleteUserSessions(string) error })
			if !ok {
				t.Fatalf("%s store does not implement DeleteUserSessions", name)
			}
			if err := d.DeleteUserSessions(a.ID); err != nil {
				t.Fatalf("delete user sessions: %v", err)
			}
			for _, h := range []string{"a1-" + name, "a2-" + name} {
				if _, err := st.GetSession(h); err == nil {
					t.Fatalf("%s: session %q survived", name, h)
				}
			}
			if se, err := st.GetSession("b1-" + name); err != nil || se.UserID != b.ID {
				t.Fatalf("%s: other user's session affected: %+v %v", name, se, err)
			}
			// Idempotent: clearing an already-empty set is not an error.
			if err := d.DeleteUserSessions(a.ID); err != nil {
				t.Fatalf("%s: repeat delete: %v", name, err)
			}
			if err := d.DeleteUserSessions(model.NewID()); err != nil {
				t.Fatalf("%s: unknown user: %v", name, err)
			}
		})
	}
}
