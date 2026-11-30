package blobstore

import (
	"errors"
	"io/fs"
	"os"
)

// ErrorText returns the text of err without file paths. A blob path holds the user ID and the file hash.
func ErrorText(err error) string {
	if err == nil {
		return ""
	}
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Op + ": " + ErrorText(pe.Err)
	}
	var le *os.LinkError
	if errors.As(err, &le) {
		return le.Op + ": " + ErrorText(le.Err)
	}
	return err.Error()
}
