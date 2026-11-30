package api

// At most two scan requests are decoded and applied at the same time, each with bounded memory.

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

const (
	entryCountMsg = "entries must be 1 to 1000"
	busyMsg       = "server is busy"
)

// Guard.
func TestNewSetsRequestLimits(t *testing.T) {
	e := newEnv(t)
	require.Equal(t, 2, cap(e.s.scanSem))
	require.Equal(t, 30*time.Second, e.s.jsonTimeout)
	require.Equal(t, 2*time.Minute, e.s.scanTimeout)
	require.Equal(t, 2*time.Minute, e.s.uploadIdle)
	require.Equal(t, 30*time.Second, e.s.scanWait)
}

// postWithin sends a JSON body and fails when no response arrives in time.
func (a *actor) postWithin(target, body string, limit time.Duration) *result {
	t := a.e.t
	t.Helper()
	r, err := a.e.newRequest("POST", target, strings.NewReader(body), a.headers(nil))
	require.NoError(t, err)
	reqCtx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	res, err := a.e.roundTrip(r.WithContext(reqCtx))
	require.NoError(t, err, "no response within %v", limit)
	return res
}

func fillScanSlots(e *env) {
	for range 2 {
		e.s.scanSem <- struct{}{}
	}
}

func requireBusy(t *testing.T, r *result) {
	t.Helper()
	requireError(t, r, http.StatusServiceUnavailable, busyMsg)
	require.Equal(t, "5", r.header.Get("Retry-After"))
}

func TestScanWithoutSlotIsRefused(t *testing.T) {
	e := newEnv(t)
	e.s.scanWait = 100 * time.Millisecond
	a := e.bearer("alice", 7)
	target := scanSetup(a)
	before := a.dataState()
	fillScanSlots(e)

	requireBusy(t, a.postWithin(target, scanBody("a.txt"), heldDeadline))
	require.Equal(t, before, a.dataState(), "nothing is applied")
	require.Len(t, e.s.scanSem, 2, "a request that got no slot releases none")
}

func TestScanWithoutSlotDoesNotWaitForTheBody(t *testing.T) {
	e := newEnv(t)
	e.s.scanWait = 100 * time.Millisecond
	a := e.bearer("alice", 7)
	target := scanSetup(a)
	before := a.dataState()
	fillScanSlots(e)

	body := scanBody("a.txt")
	r, closes := a.hold("POST", target, nil, len(body), body[:20], heldDeadline).response()
	requireBusy(t, r)
	require.True(t, closes, "Connection: close")
	require.Equal(t, before, a.dataState())
	require.Len(t, e.s.scanSem, 2)
}

func TestScanWaitsForAFreeSlot(t *testing.T) {
	e := newEnv(t)
	e.s.scanWait = 5 * time.Second
	a := e.bearer("alice", 7)
	target := scanSetup(a)
	fillScanSlots(e)

	var released atomic.Bool
	timer := time.AfterFunc(200*time.Millisecond, func() {
		released.Store(true)
		<-e.s.scanSem
	})
	defer timer.Stop()
	r := a.postWithin(target, scanBody("a.txt"), 10*time.Second)
	require.True(t, released.Load(), "the request was answered while both slots were in use")
	requireStatus(t, r, http.StatusOK)
	require.Eventually(t, func() bool { return len(e.s.scanSem) == 1 }, 5*time.Second, 10*time.Millisecond)
}

// Guard: with one slot taken by the test, a slot that is not released would block the next request.
func TestScanSlotIsReleased(t *testing.T) {
	e := newEnv(t)
	e.s.scanWait = 100 * time.Millisecond
	a := e.bearer("alice", 7)
	target := scanSetup(a)
	e.s.scanSem <- struct{}{}
	tooMany := `{"entries":[` + strings.Repeat(`{},`, 1000) + `{}]}`

	for i := range 2 {
		for _, tc := range []struct {
			body   string
			status int
		}{
			{scanBody("a.txt"), http.StatusOK},
			{scanBody("../bad"), http.StatusBadRequest},
			{tooMany, http.StatusBadRequest},
			{`not JSON`, http.StatusBadRequest},
			{scanBody("b.txt"), http.StatusOK},
		} {
			requireStatus(t, a.postWithin(target, tc.body, heldDeadline), tc.status)
			require.Eventually(t, func() bool { return len(e.s.scanSem) == 1 }, 5*time.Second, 10*time.Millisecond,
				"round %d, status %d", i, tc.status)
		}
	}
}

func TestScanWithManyEmptyEntriesUsesLittleMemory(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	target := scanSetup(a)
	body := `{"entries":[` + strings.Repeat(`{},`, 690_000) + `{}]}`
	require.Less(t, len(body), maxScanBody)
	const limit = uint64(64 << 20)

	start := totalAlloc()
	r := a.postWithin(target, body, time.Minute)
	used := totalAlloc() - start
	t.Logf("allocated %d bytes (%.1f MiB) for a body of %d bytes", used, float64(used)/(1<<20), len(body))
	requireError(t, r, http.StatusBadRequest, entryCountMsg)
	require.Less(t, used, limit, "the request allocated %d bytes", used)
}

func TestScanEntryCountAndShape(t *testing.T) {
	e := newEnv(t)
	a := e.bearer("alice", 7)
	target := scanSetup(a)
	list := func(n int) string {
		entries := make([]scanEntryJSON, n)
		for i := range entries {
			entries[i] = scanEntry("n/"+itoa(int64(i)), "not stored")
		}
		b, err := json.Marshal(map[string]any{"entries": entries})
		require.NoError(t, err)
		return string(b)
	}
	send := func(body string) *result { return a.postWithin(target, body, time.Minute) }
	before := a.dataState()

	requireStatus(t, send(list(1000)), http.StatusOK)
	requireError(t, send(list(1001)), http.StatusBadRequest, entryCountMsg)
	for _, body := range []string{`{"entries":null}`, `{"entries":[]}`, `{"entries": [ ] }`, `{}`} {
		requireError(t, send(body), http.StatusBadRequest, entryCountMsg)
	}
	good := strings.TrimSuffix(strings.TrimPrefix(scanBody("a.txt"), `{"entries":[`), `]}`)
	for _, body := range []string{
		`{"entries":{}}`,
		`{"entries":` + good + `}`,
		`{"entries":"abc"}`,
		`{"entries":5}`,
		`{"entries":true}`,
		`{"entries":[1]}`,
		`{"entries":["a"]}`,
		`{"entries":[` + good + `,]}`,
		// The decoder of the list also refuses unknown fields.
		`{"entries":[` + strings.TrimSuffix(good, "}") + `,"extra":1}]}`,
		`{"entries":[` + good + `,{"extra":1}]}`,
	} {
		r := send(body)
		require.Equal(t, http.StatusBadRequest, r.code, "%s: %.200s", body, r.body)
		require.JSONEq(t, `{"error":"invalid request body"}`, string(r.body), body)
	}
	require.Equal(t, before, a.dataState(), "no refused or unknown entry is applied")
}
