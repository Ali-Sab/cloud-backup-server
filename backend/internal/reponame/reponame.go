// Package reponame checks the name of a GitHub repository.
package reponame

import (
	"regexp"
	"strings"
)

var pattern = regexp.MustCompile(`^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$`)

// Valid reports whether repo is owner/name.
func Valid(repo string) bool {
	if !pattern.MatchString(repo) {
		return false
	}
	_, name, _ := strings.Cut(repo, "/")
	return name != "." && name != ".."
}
