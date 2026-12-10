package store

import "strings"

// uriEscaper keeps '%', '?' and '#' as part of the file name in a SQLite URI.
var uriEscaper = strings.NewReplacer("%", "%25", "?", "%3F", "#", "%23")

type dsnMode int

const (
	dsnServe    dsnMode = iota // creates a missing database
	dsnRead                    // never creates
	dsnSnapshot                // never creates
	dsnReadOnly                // never creates, never writes
)

// dsn returns the SQLite connection string for path in the given mode.
func dsn(path string, mode dsnMode) string {
	params := ""
	switch mode {
	case dsnServe:
		params = "_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-2048)&_txlock=immediate"
	case dsnRead:
		params = "mode=rw&_pragma=busy_timeout(5000)"
	case dsnSnapshot:
		params = "mode=rw&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)&_pragma=cache_size(-2048)"
	case dsnReadOnly:
		params = "mode=ro&_pragma=busy_timeout(5000)&_pragma=query_only(1)"
	}
	return "file:" + uriEscaper.Replace(path) + "?" + params
}
