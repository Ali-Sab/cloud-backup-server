// Package exclude compiles ordered glob rules and matches them against paths
// relative to a backup source root.
package exclude

import (
	"strings"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const (
	MaxExclusions   = 200
	MaxPatternBytes = 1024
)

// seg is one compiled pattern segment. A wildcard segment matches with globMatch, a
// literal one with ==. A nil seg in a rule matches any depth (**).
type seg struct {
	text string
	wild bool // text has * or ?
}

// matches reports whether the segment matches one path segment.
func (s *seg) matches(part string) bool {
	if !s.wild {
		return s.text == part
	}
	return globMatch(s.text, part)
}

// compileSeg compiles one pattern segment.
func compileSeg(raw string) *seg {
	return &seg{text: raw, wild: strings.ContainsAny(raw, "*?")}
}

// globMatch matches pat against s inside one path segment. * matches any run, ? matches
// one rune, and every other byte is literal. It keeps the last star position and the byte
// that the star has reached, so the work is linear in the length of s for a fixed pattern.
func globMatch(pat, s string) bool {
	star, mark := -1, 0
	i, j := 0, 0
	for j < len(s) {
		if i < len(pat) {
			switch pat[i] {
			case '*':
				star, mark = i, j
				i++
				continue
			case '?':
				_, size := utf8.DecodeRuneInString(s[j:])
				i++
				j += size
				continue
			default:
				if pat[i] == s[j] {
					i++
					j++
					continue
				}
			}
		}
		if star < 0 {
			return false
		}
		// Let the last star eat one more byte and try the rest again.
		i = star + 1
		mark++
		j = mark
	}
	for i < len(pat) && pat[i] == '*' {
		i++
	}
	return i == len(pat)
}

// rule is one compiled pattern.
type rule struct {
	negate  bool
	dirOnly bool
	segs    []*seg
}

// Matcher is a compiled, ordered rule list.
type Matcher struct {
	rules           []rule
	caseInsensitive bool
}

// Compile builds the rules once.
func Compile(patterns []string, caseInsensitive bool) *Matcher {
	m := &Matcher{caseInsensitive: caseInsensitive}
	for _, raw := range patterns {
		p := canonical(raw)
		if caseInsensitive {
			p = asciiLower(p)
		}
		r := rule{}
		if strings.HasPrefix(p, "!") {
			r.negate = true
			p = p[1:]
		}
		if strings.HasSuffix(p, "/") {
			r.dirOnly = true
			p = p[:len(p)-1]
		}
		if p == "" {
			continue
		}
		for _, seg := range strings.Split(p, "/") {
			if seg == "**" {
				// Consecutive ** mean the same depth, so keep one.
				if len(r.segs) == 0 || r.segs[len(r.segs)-1] != nil {
					r.segs = append(r.segs, nil)
				}
				continue
			}
			r.segs = append(r.segs, compileSeg(seg))
		}
		m.rules = append(m.rules, r)
	}
	return m
}

// Match reports whether relPath is excluded, after the last matching rule.
// A backslash counts as "/" and empty segments are ignored, like the JS matcher.
func (m *Matcher) Match(relPath string, isDir bool) bool {
	if len(m.rules) == 0 || relPath == "" {
		return false
	}
	relPath = canonical(relPath)
	if m.caseInsensitive {
		relPath = asciiLower(relPath)
	}
	raw := strings.Split(relPath, "/")
	parts := raw[:0]
	for _, p := range raw {
		if p != "" {
			parts = append(parts, p)
		}
	}
	excluded := false
	for _, r := range m.rules {
		if r.matches(parts, isDir) {
			excluded = !r.negate
		}
	}
	return excluded
}

// matches reports whether the rule matches the path or one of its parent directories.
// maxPrefix is how many path segments it may consume: a folder-only rule never matches
// the last segment of a file.
func (r rule) matches(parts []string, isDir bool) bool {
	maxPrefix := len(parts)
	if r.dirOnly && !isDir {
		maxPrefix--
	}
	if maxPrefix < 1 {
		return false
	}

	if len(r.segs) == 1 {
		// A pattern with no slash matches a name at any depth.
		if r.segs[0] == nil {
			return true
		}
		for i := 0; i < maxPrefix; i++ {
			if r.segs[0].matches(parts[i]) {
				return true
			}
		}
		return false
	}

	for _, seg := range r.segs {
		if seg == nil {
			return matchAnchored(r.segs, parts, maxPrefix)
		}
	}
	if len(r.segs) > maxPrefix {
		return false
	}
	for i, seg := range r.segs {
		if !seg.matches(parts[i]) {
			return false
		}
	}
	return true
}

// matchAnchored reports whether segs consume a prefix of parts of 1 to maxPrefix segments,
// where a nil seg matches any number of segments. It uses a rolling two-row dynamic program,
// so memory is O(maxPrefix) for any rule length.
func matchAnchored(segs []*seg, parts []string, maxPrefix int) bool {
	// A rule that ends in ** accepts any suffix once its prefix matched, so drop them.
	n := len(segs)
	for n > 0 && segs[n-1] == nil {
		n--
	}
	segs = segs[:n]
	if n == 0 {
		return true
	}
	width := maxPrefix + 1
	next := make([]int8, width) // row i+1, 1 for a match
	cur := make([]int8, width)  // row i
	for i := n; i >= 0; i-- {
		for j := maxPrefix; j >= 0; j-- {
			ok := false
			switch {
			case i == n:
				ok = j >= 1
			case segs[i] == nil:
				ok = next[j] == 1 || (j < maxPrefix && cur[j+1] == 1)
			case j < maxPrefix && segs[i].matches(parts[j]):
				ok = next[j+1] == 1
			}
			cur[j] = 0
			if ok {
				cur[j] = 1
			}
		}
		next, cur = cur, next
	}
	return next[0] == 1
}

// Count returns the number of compiled rules.
func (m *Matcher) Count() int { return len(m.rules) }

// canonical is the one form both matchers compare: "/" separators and NFC.
// macOS stores names decomposed (NFD), while a rule is typed composed (NFC).
func canonical(s string) string { return norm.NFC.String(Normalize(s)) }

// Normalize replaces every backslash with a forward slash.
func Normalize(pattern string) string {
	return strings.ReplaceAll(pattern, `\`, "/")
}

// asciiLower folds only A-Z, the same fold as the JS matcher; non-ASCII compares
// exactly on both sides.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

// ValidatePattern returns "" when pattern is valid, else one of the fixed messages.
func ValidatePattern(pattern string) string {
	p := Normalize(pattern)
	if p == "" {
		return "pattern is required"
	}
	if len(p) > MaxPatternBytes {
		return "pattern is too long"
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return "pattern contains a forbidden character"
		}
	}
	p = strings.TrimPrefix(p, "!")
	if p == "" {
		return "pattern is required"
	}
	p = strings.TrimSuffix(p, "/")
	if p == "" {
		return "pattern is required"
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" {
			return "pattern has an empty segment"
		}
	}
	return ""
}
