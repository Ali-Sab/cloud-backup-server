//go:build unix

package importer

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/ali-sab/cloudbackupserver/backend/internal/blobstore"
	"github.com/ali-sab/cloudbackupserver/backend/internal/store"
)

func crashContent(name string) string { return strings.Repeat(name+" 0123456789\n", 200_000) } // over 1 MiB

// TestCrashHelper is the process that TestCrashResume kills.
func TestCrashHelper(t *testing.T) {
	at := os.Getenv("IMPORT_CRASH_AT")
	if at == "" {
		t.Skip("runs only as the child of TestCrashResume")
	}
	dataDir := os.Getenv("IMPORT_CRASH_DATA")
	st, err := store.Open(filepath.Join(dataDir, "db.sqlite"))
	require.NoError(t, err)
	bs, err := blobstore.New(dataDir)
	require.NoError(t, err)
	fid, err := strconv.ParseInt(os.Getenv("IMPORT_CRASH_FOLDER"), 10, 64)
	require.NoError(t, err)
	uid, err := strconv.ParseInt(os.Getenv("IMPORT_CRASH_USER"), 10, 64)
	require.NoError(t, err)
	i := New(Options{
		Store: st, Blobs: bs, BlobLock: &sync.Mutex{}, CheckPath: checkPath,
		StagingDir: os.Getenv("IMPORT_CRASH_STAGING"), DataDir: dataDir, FolderID: fid, MaxFileBytes: 1 << 30,
	})
	block := func() {
		_ = os.WriteFile(os.Getenv("IMPORT_CRASH_READY"), nil, 0o600)
		time.Sleep(time.Hour)
	}
	switch at {
	case "copy":
		// The 4th read pass is the copy of the second file.
		passes := 0
		i.wrapSource = func(r io.Reader) io.Reader {
			if passes++; passes != 4 {
				return r
			}
			reads := 0
			return readerFunc(func(p []byte) (int, error) {
				if reads++; reads > 1 {
					block()
				}
				return r.Read(p)
			})
		}
	case "commit":
		commits := 0
		i.afterCommit = func() {
			if commits++; commits == 2 {
				block()
			}
		}
	}
	require.NoError(t, i.Start(uid))
	i.Wait()
	require.FailNow(t, "the run ended before the block point", "%+v", i.Status())
}

func TestCrashResume(t *testing.T) {
	for _, at := range []string{"copy", "commit"} {
		t.Run(at, func(t *testing.T) {
			f := newFixture(t)
			f.write("a.mov", crashContent("a"))
			f.write("b.mov", crashContent("b"))
			require.NoError(t, f.st.Close())
			ready := filepath.Join(t.TempDir(), "ready")

			var out bytes.Buffer
			cmd := exec.Command(os.Args[0], "-test.run=^TestCrashHelper$")
			cmd.Env = append(os.Environ(),
				"IMPORT_CRASH_AT="+at, "IMPORT_CRASH_DATA="+f.dataDir, "IMPORT_CRASH_STAGING="+f.staging,
				"IMPORT_CRASH_READY="+ready, "IMPORT_CRASH_USER="+strconv.FormatInt(f.uid, 10),
				"IMPORT_CRASH_FOLDER="+strconv.FormatInt(f.fid, 10))
			cmd.Stdout, cmd.Stderr = &out, &out
			require.NoError(t, cmd.Start())
			exited := make(chan struct{})
			go func() { _ = cmd.Wait(); close(exited) }()
			t.Cleanup(func() { _ = cmd.Process.Kill(); <-exited })

			deadline := time.After(60 * time.Second)
			for {
				if _, err := os.Stat(ready); err == nil {
					break
				}
				select {
				case <-exited:
					require.FailNow(t, "the child ended before the block point", out.String())
				case <-deadline:
					require.FailNow(t, "the child did not reach the block point")
				case <-time.After(20 * time.Millisecond):
				}
			}
			require.NoError(t, cmd.Process.Kill())
			<-exited
			if at == "copy" {
				require.NotEmpty(t, f.tmp())
			}
			require.Equal(t, 1, f.versions(), "the first file was recorded before the kill")

			st, err := store.Open(filepath.Join(f.dataDir, "db.sqlite"))
			require.NoError(t, err)
			t.Cleanup(func() { _ = st.Close() })
			f.st = st
			f.bs, err = blobstore.New(f.dataDir)
			require.NoError(t, err)
			f.opts.Store, f.opts.Blobs = st, f.bs

			s := f.run()
			require.Empty(t, s.Error)
			require.Equal(t, counts{Ingested: 1, Bytes: int64(len(crashContent("b"))), Skipped: 1}, countsOf(s))
			require.Equal(t, []string{"a.mov", "b.mov"}, f.paths())
			require.Equal(t, 2, f.versions())
			for _, fi := range f.files() {
				require.Equal(t, 1, f.count("SELECT COUNT(*) FROM versions WHERE file_id=?", fi.ID))
				want := crashContent(strings.TrimSuffix(fi.Path, ".mov"))
				require.True(t, want == f.blobContent(fi.Current.SHA256), "content of %s", fi.Path)
			}
			require.Equal(t, 2, f.count("SELECT COUNT(*) FROM import_ledger WHERE status='ok'"))
			require.Equal(t, 2, f.count("SELECT COUNT(*) FROM import_ledger"))
			require.Empty(t, f.tmp())
		})
	}
}
