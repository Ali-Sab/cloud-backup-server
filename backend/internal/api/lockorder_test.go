package api

// Saving a version and removing unused blobs both run under the blob lock.

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

// lockProbe records, for each call, whether the blob lock was held.
type lockProbe struct {
	mu   sync.Mutex
	held []bool
}

// look is only valid when no other goroutine can hold the lock at the time of the call.
func (p *lockProbe) look(s *Server) {
	held := !s.blobMu.TryLock()
	if !held {
		s.blobMu.Unlock()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.held = append(p.held, held)
}

func (p *lockProbe) calls() []bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]bool(nil), p.held...)
}

func TestVersionIsRecordedUnderTheBlobLock(t *testing.T) {
	e, a, fid := setupFolder(t)
	probe := &lockProbe{}
	record := e.s.recordVersion
	e.s.recordVersion = func(ctx context.Context, v store.NewVersion) (*store.RecordResult, error) {
		probe.look(e.s)
		return record(ctx, v)
	}

	a.put(fid, "a.txt", "content")

	require.Equal(t, []bool{true}, probe.calls(), "one call, with the lock held")
}

// Guard.
func TestGCListsBlobsUnderTheBlobLock(t *testing.T) {
	cases := map[string]func(t *testing.T, a *actor, trashID int64){
		"gc": func(_ *testing.T, a *actor, _ int64) { a.e.s.GCBlobs(ctx, a.uid) },
		"purge": func(t *testing.T, a *actor, trashID int64) {
			requireStatus(t, a.sendPurge(trashID), http.StatusNoContent)
		},
		"empty": func(t *testing.T, a *actor, _ int64) {
			requireStatus(t, a.sendEmptyBin(), http.StatusNoContent)
		},
	}
	for name, run := range cases {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			a := e.bearer("alice", 7)
			_, trashID := binnedFile(a)
			probe := &lockProbe{}
			e.s.unreferenced = func(context.Context, int64) ([]string, error) {
				probe.look(e.s)
				return nil, nil
			}

			run(t, a, trashID)

			require.Equal(t, []bool{true}, probe.calls())
		})
	}
}

// Guard: a request that waits for GC must not delay the sign-out notice of its user.
func TestNoticeWhileGCHoldsTheBlobLock(t *testing.T) {
	binRowGone := func(a *actor) bool {
		var n int
		err := a.e.db.QueryRow("SELECT COUNT(*) FROM trash WHERE user_id=?", a.uid).Scan(&n)
		return err == nil && n == 0
	}
	cases := map[string]struct {
		build   func(a *actor) change
		waiting func(a *actor) bool // true when the request has reached the wait for GC
		status  int
	}{
		"upload": {uploadChange, func(a *actor) bool { return a.e.tmpEntries() > 0 }, http.StatusOK},
		"purge":  {purgeChange, binRowGone, http.StatusNoContent},
		"empty":  {emptyBinChange, binRowGone, http.StatusNoContent},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			a := e.bearer("alice", 7)
			bob := e.bearer("bob", 8)
			c := tc.build(a)

			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			t.Cleanup(unblock)
			var calls atomic.Int32
			e.s.unreferenced = func(context.Context, int64) ([]string, error) {
				if calls.Add(1) == 1 {
					close(entered)
					<-release
				}
				return nil, nil
			}
			gcDone := make(chan struct{})
			go func() { defer close(gcDone); e.s.GCBlobs(ctx, bob.uid) }()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				require.FailNow(t, "GC did not start")
			}

			var body io.Reader
			if c.body != "" {
				body = strings.NewReader(c.body)
			}
			req, err := e.newRequest(c.method, c.target, body, a.headers(c.hdr))
			require.NoError(t, err)
			type answer struct {
				r   *result
				err error
			}
			done := make(chan answer, 1)
			go func() {
				r, err := e.roundTrip(req)
				done <- answer{r, err}
			}()

			require.Eventually(t, func() bool { return tc.waiting(a) }, 5*time.Second, 10*time.Millisecond)
			select {
			case got := <-done:
				require.FailNow(t, "the request did not wait for the blob lock", "%+v", got)
			case <-time.After(500 * time.Millisecond):
			}

			status, err := e.sendNotice("bob", 2*time.Second)
			require.NoError(t, err, "the notice waited")
			require.Equal(t, http.StatusOK, status)

			unblock()
			select {
			case got := <-done:
				require.NoError(t, got.err)
				requireStatus(t, got.r, tc.status)
			case <-time.After(10 * time.Second):
				require.FailNow(t, "the request did not finish")
			}
			select {
			case <-gcDone:
			case <-time.After(10 * time.Second):
				require.FailNow(t, "GC did not finish")
			}
		})
	}
}
