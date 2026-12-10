//go:build unix

package importer

import (
	"encoding/binary"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// writeSynthetic streams a file of size bytes whose content is unique to seed.
func writeSynthetic(t *testing.T, path string, size int64, seed uint64) {
	t.Helper()
	out, err := os.Create(path)
	require.NoError(t, err)
	defer out.Close()
	block := make([]byte, 1<<20)
	for n := uint64(0); size > 0; n++ {
		binary.LittleEndian.PutUint64(block, seed)
		binary.LittleEndian.PutUint64(block[8:], n)
		k, err := out.Write(block[:min(size, int64(len(block)))])
		require.NoError(t, err)
		size -= int64(k)
		// Dirty page cache from an unsynced writer can OOM-kill a small container.
		if n%8 == 7 {
			require.NoError(t, out.Sync())
		}
	}
	require.NoError(t, out.Sync())
	require.NoError(t, out.Close())
}

// TestImportMeasure reports throughput and memory. See docs/development.md.
func TestImportMeasure(t *testing.T) {
	env := os.Getenv("IMPORT_MEASURE_BYTES")
	if env == "" {
		t.Skip("set IMPORT_MEASURE_BYTES to measure")
	}
	total, err := strconv.ParseInt(env, 10, 64)
	require.NoError(t, err)
	f := newFixture(t)
	f.opts.MaxFileBytes = total
	writeSynthetic(t, f.path("large.mov"), total/4, 0)
	files, rest := 1, total-total/4
	for ; rest > 0; files++ {
		size := min(rest, 5<<20)
		writeSynthetic(t, f.path(fmt.Sprintf("IMG_%05d.JPG", files)), size, uint64(files))
		rest -= size
	}

	start := time.Now()
	i := f.importer()
	require.NoError(t, i.Start(f.uid))
	i.Wait()
	seconds := time.Since(start).Seconds()
	s := i.Status()
	require.Empty(t, s.Error)
	require.Equal(t, counts{Ingested: int64(files), Bytes: total}, countsOf(s))
	t.Logf("files %d, bytes %d, seconds %.1f, %.1f MiB/s", files, total, seconds, float64(total)/(1<<20)/seconds)

	if status, err := os.ReadFile("/proc/self/status"); err == nil {
		for _, line := range strings.Split(string(status), "\n") {
			if strings.HasPrefix(line, "VmHWM") {
				t.Log(line)
			}
		}
	}
	if peak, err := os.ReadFile("/sys/fs/cgroup/memory.peak"); err == nil {
		t.Logf("memory.peak %s", strings.TrimSpace(string(peak)))
	}
}
