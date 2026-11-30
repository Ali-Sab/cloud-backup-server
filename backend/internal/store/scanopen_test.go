package store

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func requireScanOpen(t *testing.T, st *Store, folderID, scanID int64, want bool, why string) {
	t.Helper()
	got, err := st.ScanOpen(ctx, folderID, scanID)
	require.NoError(t, err, why)
	require.Equal(t, want, got, why)
}

func TestScanOpen(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	first, err := st.StartScan(ctx, fid, tick())
	require.NoError(t, err)
	second, err := st.StartScan(ctx, fid, tick())
	require.NoError(t, err)

	requireScanOpen(t, st, fid, first, true, "open scan of its folder")
	requireScanOpen(t, st, fid, second, true, "a folder can have two open scans")
	requireScanOpen(t, st, other, first, false, "scan of another folder")
	requireScanOpen(t, st, fid, second+1000, false, "unknown scan")
	requireScanOpen(t, st, fid, 0, false, "zero is no scan")

	_, err = st.FinishScan(ctx, fid, first, true, tick())
	require.NoError(t, err)
	requireScanOpen(t, st, fid, first, false, "finished complete scan")
	requireScanOpen(t, st, fid, second, true, "the other scan stays open")

	_, err = st.FinishScan(ctx, fid, second, false, tick())
	require.NoError(t, err)
	requireScanOpen(t, st, fid, second, false, "finished incomplete scan")
}
