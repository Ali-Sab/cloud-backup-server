package store

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// summaryOf returns the ListFolders row of one folder.
func summaryOf(t *testing.T, st *Store, uid, fid int64) FolderSummary {
	t.Helper()
	list, err := st.ListFolders(ctx, uid)
	require.NoError(t, err)
	for _, f := range list {
		if f.ID == fid {
			return f
		}
	}
	require.FailNow(t, "folder is not listed")
	return FolderSummary{}
}

// checkScan runs one scan with no entries and finishes it at now.
func checkScan(t *testing.T, st *Store, fid int64, complete, clean bool, now int64) {
	t.Helper()
	_, err := st.FinishScanChecked(ctx, fid, startScan(t, st, fid), complete, clean, now)
	require.NoError(t, err)
}

func recAt(t *testing.T, st *Store, uid, fid int64, path, content string, mtime int64) {
	t.Helper()
	v := nv(uid, fid, path, content)
	v.MtimeMs = mtime
	_, err := st.RecordVersion(ctx, v)
	require.NoError(t, err)
}

func TestFolderStatusIsNullForAnEmptyFolder(t *testing.T) {
	st, uid, fid := setup(t)
	sum := summaryOf(t, st, uid, fid)
	require.Nil(t, sum.LastBackupAt)
	require.Nil(t, sum.LastCheckedAt)
	require.Nil(t, sum.NewestFileAt)
}

func TestOnlyACompleteCleanScanCountsAsChecked(t *testing.T) {
	for _, tc := range []struct {
		name            string
		complete, clean bool
		stored          int64
	}{
		{"incomplete", false, false, 0},
		{"incomplete and clean", false, true, 0},
		{"complete with file errors", true, false, 1},
		{"complete and clean", true, true, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st, uid, fid := setup(t)
			checkScan(t, st, fid, tc.complete, tc.clean, 5000)
			require.Equal(t, tc.stored, count(t, st, "SELECT complete FROM scans WHERE folder_id=?", fid))
			got := summaryOf(t, st, uid, fid).LastCheckedAt
			if tc.stored != 2 {
				require.Nil(t, got)
				return
			}
			require.NotNil(t, got)
			require.Equal(t, int64(5000), *got)
		})
	}
}

func TestFinishScanAndOldRowsDoNotCountAsChecked(t *testing.T) {
	st, uid, fid := setup(t)
	finish(t, st, fid, startScan(t, st, fid), true, 4000)
	// A row that an old server wrote.
	exec(t, st, "INSERT INTO scans(folder_id, started_at, finished_at, complete) VALUES(?,?,?,1)", fid, 4100, 4200)
	require.Nil(t, summaryOf(t, st, uid, fid).LastCheckedAt)
}

// Only the newest finished scan counts: a later run with errors, or an incomplete one, shows
// that the earlier check no longer holds.
func TestLastCheckedComesOnlyFromTheNewestFinishedScan(t *testing.T) {
	type run struct {
		complete, clean bool
		at              int64
	}
	for _, tc := range []struct {
		name string
		runs []run
		want int64 // 0 means null
	}{
		{"a later run with file errors", []run{{true, true, 5000}, {true, false, 6000}}, 0},
		{"a later incomplete run", []run{{true, true, 5000}, {false, true, 6000}}, 0},
		{"a later clean run", []run{{true, false, 5000}, {true, true, 6000}}, 6000},
		{"two clean runs", []run{{true, true, 5000}, {true, true, 6000}}, 6000},
		{"the finish time decides, not the order of the scans", []run{{true, false, 7000}, {true, true, 6000}}, 0},
		{"at the same time the later scan wins, unclean", []run{{true, true, 5000}, {true, false, 5000}}, 0},
		{"at the same time the later scan wins, clean", []run{{true, false, 5000}, {true, true, 5000}}, 5000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st, uid, fid := setup(t)
			other := folder(t, st, uid, "other").ID
			checkScan(t, st, other, true, true, 9000)
			for _, r := range tc.runs {
				checkScan(t, st, fid, r.complete, r.clean, r.at)
			}
			got := summaryOf(t, st, uid, fid).LastCheckedAt
			if tc.want == 0 {
				require.Nil(t, got)
			} else {
				require.NotNil(t, got)
				require.Equal(t, tc.want, *got)
			}
			require.NotNil(t, summaryOf(t, st, uid, other).LastCheckedAt)
		})
	}
}

// A scan that is still open says nothing yet.
func TestAnOpenScanKeepsTheLastCheck(t *testing.T) {
	st, uid, fid := setup(t)
	checkScan(t, st, fid, true, true, 5000)
	startScan(t, st, fid)
	got := summaryOf(t, st, uid, fid).LastCheckedAt
	require.NotNil(t, got)
	require.Equal(t, int64(5000), *got)
}

func TestMissingFileCountLeavesOutTheDirs(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID
	rec(t, st, uid, fid, "a.txt", "one")
	rec(t, st, uid, fid, "b.txt", "two")
	rec(t, st, uid, other, "c.txt", "sea")
	scan := startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, dirEntry("empty"))
	finish(t, st, fid, scan, true, tick())
	require.Equal(t, int64(2), summaryOf(t, st, uid, fid).MissingFileCount)

	// The next scan sees one file and a different dir, so the first dir is missing too.
	scan = startScan(t, st, fid)
	apply(t, st, uid, fid, scan, blobsOK, entry("a.txt", "one"), dirEntry("another"))
	finish(t, st, fid, scan, true, tick())

	sum := summaryOf(t, st, uid, fid)
	require.Equal(t, int64(1), sum.MissingFileCount)
	require.Equal(t, int64(2), sum.MissingCount)
	require.Zero(t, summaryOf(t, st, uid, other).MissingFileCount)

	// A binned file is not listed as missing.
	trashFile(t, st, uid, fid, "b.txt")
	sum = summaryOf(t, st, uid, fid)
	require.Zero(t, sum.MissingFileCount)
	require.Equal(t, int64(1), sum.MissingCount)
}

func TestMissingMarkingDependsOnCompleteOnly(t *testing.T) {
	for _, tc := range []struct {
		name            string
		complete, clean bool
		missing         int64
	}{
		{"complete with file errors", true, false, 1},
		{"complete and clean", true, true, 1},
		{"incomplete and clean", false, true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st, uid, fid := setup(t)
			rec(t, st, uid, fid, "a.txt", "one")
			scan := startScan(t, st, fid)
			n, err := st.FinishScanChecked(ctx, fid, scan, tc.complete, tc.clean, tick())
			require.NoError(t, err)
			require.Equal(t, tc.missing, n)
			require.Equal(t, tc.missing, summaryOf(t, st, uid, fid).MissingCount)

			_, err = st.FinishScanChecked(ctx, fid, scan, true, true, tick())
			require.ErrorIs(t, err, ErrScanClosed)
		})
	}
}

func TestNewestFileAtIsTheNewestCurrentLiveFile(t *testing.T) {
	st, uid, fid := setup(t)
	other := folder(t, st, uid, "other").ID

	// No file date is known.
	recAt(t, st, uid, fid, "zero.txt", "z", 0)
	require.Nil(t, summaryOf(t, st, uid, fid).NewestFileAt)

	// An older version has the later date. It does not count.
	recAt(t, st, uid, fid, "a.txt", "one", 9000)
	recAt(t, st, uid, fid, "a.txt", "two", 100)
	recAt(t, st, uid, fid, "b.txt", "bee", 300)
	recAt(t, st, uid, other, "c.txt", "sea", 8000)
	// A binned file does not count.
	recAt(t, st, uid, fid, "binned.txt", "bin", 7000)
	trashFile(t, st, uid, fid, "binned.txt")

	sum := summaryOf(t, st, uid, fid)
	require.NotNil(t, sum.NewestFileAt)
	require.Equal(t, int64(300), *sum.NewestFileAt)
	require.Equal(t, int64(3), sum.FileCount)
}
