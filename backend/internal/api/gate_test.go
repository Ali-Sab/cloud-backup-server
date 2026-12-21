package api

// A change is saved only if the session still exists and is checked just before the save.

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/auth"
)

// change is one valid request that changes data.
type change struct {
	method, target, body string
	hdr                  map[string]string
	check                func(t *testing.T) // extra check that nothing changed
}

func (c change) send(a *actor) *result {
	a.e.t.Helper()
	var body io.Reader
	if c.body != "" {
		body = strings.NewReader(c.body)
	}
	return a.do(c.method, c.target, body, c.hdr)
}

func uploadChange(a *actor) change {
	fid := a.mkFolder("docs")
	a.put(fid, "a.txt", "old")
	scan := a.startScan(fid)
	content := "new content that must not be saved"
	return change{
		method: "PUT", target: fp(fid, "/file/content", "path", "a.txt", "scan_id", itoa(scan)),
		body: content, hdr: uploadHeaders([]byte(content)),
	}
}

// binnedFile gives a folder with one bin entry. Only that entry uses its blob.
func binnedFile(a *actor) (fid, trashID int64) {
	fid = a.mkFolder("docs")
	a.put(fid, "keep.txt", "kept")
	a.put(fid, "gone.txt", "only in the bin")
	return fid, a.trashFile(fid, "gone.txt")
}

func purgeChange(a *actor) change {
	_, id := binnedFile(a)
	return change{method: "DELETE", target: "/backup/api/bin/" + itoa(id)}
}

func emptyBinChange(a *actor) change {
	binnedFile(a)
	return change{method: "DELETE", target: "/backup/api/bin", body: `{"confirm":"EMPTY BIN"}`}
}

const folderRoute = "/backup/api/folders/{id}"

// changes has one entry for each route that changes data.
var changes = map[string]func(a *actor) change{
	"POST /backup/api/folders": func(*actor) change {
		return change{method: "POST", target: "/backup/api/folders", body: `{"name":"new"}`}
	},
	"PATCH " + folderRoute: func(a *actor) change {
		return change{method: "PATCH", target: fp(a.mkFolder("docs"), ""), body: `{"name":"renamed"}`}
	},
	"DELETE " + folderRoute: func(a *actor) change {
		return change{method: "DELETE", target: fp(a.mkFolder("docs"), ""), body: `{"confirm_name":"docs"}`}
	},
	"PUT " + folderRoute + "/exclusions": func(a *actor) change {
		fid := a.mkFolder("docs")
		return change{
			method: "PUT", target: fp(fid, "/exclusions"), body: `{"patterns":["a"]}`,
			hdr: map[string]string{"Content-Type": "application/json"},
		}
	},
	"DELETE " + folderRoute + "/exclusions": func(a *actor) change {
		fid := a.mkFolder("docs")
		a.putExclusions(fid, []string{"a"})
		return change{method: "DELETE", target: fp(fid, "/exclusions")}
	},
	"DELETE " + folderRoute + "/file": func(a *actor) change {
		fid := a.mkFolder("docs")
		a.put(fid, "a.txt", "a")
		return change{method: "DELETE", target: fp(fid, "/file", "path", "a.txt")}
	},
	"PUT " + folderRoute + "/file/content": uploadChange,
	"DELETE " + folderRoute + "/versions/{versionID}": func(a *actor) change {
		fid := a.mkFolder("docs")
		a.put(fid, "a.txt", "one")
		v := a.put(fid, "a.txt", "two").VersionID
		return change{method: "DELETE", target: fp(fid, "/versions/"+itoa(v))}
	},
	"POST " + folderRoute + "/scans": func(a *actor) change {
		return change{method: "POST", target: fp(a.mkFolder("docs"), "/scans")}
	},
	"POST " + folderRoute + "/scans/{scanID}/entries": func(a *actor) change {
		fid := a.mkFolder("docs")
		a.put(fid, "a.txt", "seed")
		scan := a.startScan(fid)
		entry := func(p string) string {
			return `{"path":"` + p + `","sha256":"` + shaOf([]byte("seed")) + `","size":4,"mtime_ms":1}`
		}
		// The first entry labels a file as seen. The second one links a new file.
		return change{
			method: "POST", target: fp(fid, "/scans/"+itoa(scan)+"/entries"),
			body: `{"entries":[` + entry("a.txt") + `,` + entry("copy.txt") + `]}`,
		}
	},
	"POST " + folderRoute + "/scans/{scanID}/finish": func(a *actor) change {
		fid := a.mkFolder("docs")
		a.put(fid, "a.txt", "a")
		scan := a.startScan(fid)
		return change{method: "POST", target: fp(fid, "/scans/"+itoa(scan)+"/finish"), body: `{"complete":true}`}
	},
	"DELETE /backup/api/devices/{sessionID}": func(a *actor) change {
		second := a.e.session("alice", 7, auth.KindDevice, "Laptop", true)
		return change{
			method: "DELETE", target: "/backup/api/devices/" + itoa(second.sid),
			check: func(t *testing.T) {
				require.Equal(t, 1, a.e.count("SELECT COUNT(*) FROM sessions WHERE id=?", second.sid))
			},
		}
	},
	"DELETE /backup/api/account/data": func(a *actor) change {
		a.mkFolder("docs")
		return change{method: "DELETE", target: "/backup/api/account/data", body: `{"confirm":"DELETE ALL"}`}
	},
	"POST /backup/api/bin/{id}/restore": func(a *actor) change {
		_, id := binnedFile(a)
		return change{method: "POST", target: "/backup/api/bin/" + itoa(id) + "/restore"}
	},
	"DELETE /backup/api/bin/{id}": purgeChange,
	"DELETE /backup/api/bin":      emptyBinChange,
	"POST /backup/api/import": func(a *actor) change {
		imp, staging := a.e.enableImport(a.mkFolder("docs"))
		writeStaged(a.e.t, staging, "a.jpg", "must not be imported")
		return change{
			method: "POST", target: "/backup/api/import",
			check: func(t *testing.T) {
				require.Zero(t, imp.Status().StartedAt, "no run started")
				require.Zero(t, a.e.count("SELECT COUNT(*) FROM import_ledger"))
			},
		}
	},
}

type dataState struct {
	counts map[string]int
	rows   map[string][]string
}

func (a *actor) dataState() dataState {
	a.e.t.Helper()
	return dataState{counts: a.e.tableCounts(), rows: a.e.snapshot(a.uid)}
}

// gateHook counts the calls of beforeGate and keeps the errors of its action.
type gateHook struct {
	mu    sync.Mutex
	calls int
	errs  []error
}

func hookGate(e *env, action func() error) *gateHook {
	h := &gateHook{}
	e.s.beforeGate = func() {
		err := action()
		h.mu.Lock()
		defer h.mu.Unlock()
		h.calls++
		if err != nil {
			h.errs = append(h.errs, err)
		}
	}
	return h
}

func (h *gateHook) requireOnce(t *testing.T) {
	t.Helper()
	h.mu.Lock()
	defer h.mu.Unlock()
	require.Equal(t, 1, h.calls, "calls of beforeGate")
	require.Empty(t, h.errs)
}

// requireRefused ends the access of the caller during the request and expects no change.
func requireRefused(t *testing.T, build func(a *actor) change, end func(a *actor) error, status int, msg string) {
	t.Helper()
	e := newEnv(t)
	a := e.bearer("alice", 7)
	c := build(a)
	before := a.dataState()
	hook := hookGate(e, func() error { return end(a) })

	r := c.send(a)
	requireError(t, r, status, msg)
	hook.requireOnce(t)
	require.Equal(t, before, a.dataState(), "nothing changes")
	if c.check != nil {
		c.check(t)
	}
	e.requireTmpEmpty()
}

func deleteSession(a *actor) error { return a.e.st.DeleteSessionByID(ctx, a.sid) }

const authRequired = "authentication required"

func TestSessionEndedDuringRequest(t *testing.T) {
	for route, build := range changes {
		t.Run(route, func(t *testing.T) {
			requireRefused(t, build, deleteSession, http.StatusUnauthorized, authRequired)
		})
	}
}

// Guard: a new route that changes data must be added to the table.
func TestEveryChangingRouteIsInTheTable(t *testing.T) {
	e := newEnv(t)
	var want []string
	for _, route := range walkRoutes(t, e) {
		method, _, _ := strings.Cut(route, " ")
		if method == http.MethodGet || method == http.MethodHead ||
			route == "POST /backup/api/auth/logout" || slices.Contains(publicRoutes, route) {
			continue
		}
		want = append(want, route)
	}
	var got []string
	for route := range changes {
		got = append(got, route)
	}
	require.ElementsMatch(t, want, got)
}

// sendNotice posts a signed notice for subject. It has no assertions, so a hook can use it.
func (e *env) sendNotice(subject string, timeout time.Duration) (int, error) {
	token := signJWT(jwt.MapClaims{
		"iss": testIssuer, "sub": subject, "exp": time.Now().Add(5 * time.Minute).Unix(),
		"events": map[string]any{"http://schemas.openid.net/event/backchannel-logout": map[string]any{}},
		"reason": "password_changed",
	})
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	r, err := e.newRequest("POST", "/backup/api/auth/backchannel-logout",
		strings.NewReader(url.Values{"logout_token": {token}}.Encode()),
		map[string]string{"Content-Type": "application/x-www-form-urlencoded"})
	if err != nil {
		return 0, err
	}
	res, err := e.roundTrip(r.WithContext(reqCtx))
	if err != nil {
		return 0, err
	}
	return res.code, nil
}

func TestNoticeDuringRequest(t *testing.T) {
	for name, build := range map[string]func(a *actor) change{"empty bin": emptyBinChange, "upload": uploadChange} {
		t.Run(name, func(t *testing.T) {
			var status int
			requireRefused(t, build, func(a *actor) error {
				var err error
				status, err = a.e.sendNotice("alice", 5*time.Second)
				return err
			}, http.StatusUnauthorized, authRequired)
			require.Equal(t, http.StatusOK, status, "status of the notice")
		})
	}
}

func TestCheckTooOldDuringRequest(t *testing.T) {
	for name, build := range map[string]func(a *actor) change{"upload": uploadChange, "delete forever": purgeChange} {
		t.Run(name, func(t *testing.T) {
			requireRefused(t, build, func(a *actor) error {
				return a.e.st.MarkSessionChecked(ctx, a.sid, time.Now().Add(-61*time.Minute).UnixMilli())
			}, http.StatusServiceUnavailable, "auth_check_unavailable")
		})
	}
}

func TestSessionExpiredDuringRequest(t *testing.T) {
	for name, build := range map[string]func(a *actor) change{"upload": uploadChange, "empty bin": emptyBinChange} {
		t.Run(name, func(t *testing.T) {
			requireRefused(t, build, func(a *actor) error {
				_, err := a.e.db.Exec("UPDATE sessions SET expires_at=1 WHERE id=?", a.sid)
				return err
			}, http.StatusUnauthorized, authRequired)
		})
	}
}

// A refused upload of new content leaves no blob file.
func TestRefusedUploadLeavesNoBlob(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	c := uploadChange(a)
	hook := hookGate(e, func() error { return deleteSession(a) })
	requireStatus(t, c.send(a), http.StatusUnauthorized)
	hook.requireOnce(t)
	_, err := os.Stat(e.bs.Path(a.uid, shaOf([]byte(c.body))))
	require.ErrorIs(t, err, os.ErrNotExist)
	e.requireTmpEmpty()
}

// Guard: GC holds the blob lock while a change waits for it. A notice must not wait too.
func TestNoticeDoesNotWaitForBlobLock(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	e.bearer("bob", 8)
	fid := a.mkFolder("docs")
	scan := a.startScan(fid)

	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	t.Cleanup(unblock)
	e.s.unreferenced = func(context.Context, int64) ([]string, error) {
		close(entered)
		<-release
		return nil, nil
	}
	gcDone := make(chan struct{})
	go func() { defer close(gcDone); e.s.GCBlobs(ctx, a.uid) }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		require.FailNow(t, "GC did not start")
	}

	body := `{"entries":[{"path":"n.txt","sha256":"` + shaOf([]byte("n")) + `","size":1,"mtime_ms":1}]}`
	req, err := e.newRequest("POST", fp(fid, "/scans/"+itoa(scan)+"/entries"), strings.NewReader(body), a.headers(nil))
	require.NoError(t, err)
	type answer struct {
		r   *result
		err error
	}
	entries := make(chan answer, 1)
	go func() {
		r, err := e.roundTrip(req)
		entries <- answer{r, err}
	}()
	select {
	case got := <-entries:
		require.FailNow(t, "scan entries did not wait for the blob lock", "%+v", got)
	case <-time.After(500 * time.Millisecond):
	}

	status, err := e.sendNotice("bob", 2*time.Second)
	require.NoError(t, err, "the notice waited")
	require.Equal(t, http.StatusOK, status)

	unblock()
	select {
	case got := <-entries:
		require.NoError(t, got.err)
		requireStatus(t, got.r, http.StatusOK)
	case <-time.After(10 * time.Second):
		require.FailNow(t, "scan entries did not finish")
	}
	select {
	case <-gcDone:
	case <-time.After(10 * time.Second):
		require.FailNow(t, "GC did not finish")
	}
}
