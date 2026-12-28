package releases

import (
	"bytes"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

var (
	feedVersionLine = regexp.MustCompile(`^version: (\S+)$`)
	feedURLLine     = regexp.MustCompile(`^  - url: (\S+)$`)
	feedPathLine    = regexp.MustCompile(`^path: (\S+)$`)
	feedOtherLines  = regexp.MustCompile(`^(|files:|(    )?sha512: [A-Za-z0-9+/]+={0,2}|    (size|blockMapSize): [0-9]+|releaseDate: '[0-9TZ:.+-]+')$`)
)

// validateFeed accepts only the lines that electron-builder writes. An absolute URL in a feed
// would send the desktop app, with its bearer token, to another host.
func validateFeed(data []byte, version string, allowed []string) error {
	if bytes.Contains(data, []byte("://")) {
		return errors.New("feed holds an address")
	}
	versions, urls := 0, 0
	for i, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSuffix(line, "\r")
		ok := false
		if v := feedVersionLine.FindStringSubmatch(line); v != nil {
			versions++
			ok = v[1] == version
		} else if u := feedURLLine.FindStringSubmatch(line); u != nil {
			urls++
			ok = slices.Contains(allowed, u[1])
		} else if p := feedPathLine.FindStringSubmatch(line); p != nil {
			ok = slices.Contains(allowed, p[1])
		} else {
			ok = feedOtherLines.MatchString(line)
		}
		if !ok {
			return fmt.Errorf("feed line %d is not accepted", i+1)
		}
	}
	if versions != 1 || urls == 0 {
		return errors.New("feed needs one version line and a url line")
	}
	return nil
}
