'use strict';

/**
 * @typedef {{match:(relPath:string, isDir:boolean)=>boolean, count:number,
 *   hasNegation:boolean, hasDirOnly:boolean}} CompiledExclusions
 */

/**
 * Replaces every backslash with a forward slash. A backslash is a separator and
 * empty segments are ignored, in Go too. @param {string} value @returns {string}
 */
function toSlashes(value) {
  return value.replace(/\\/g, '/');
}

/** The one form both matchers compare: "/" separators and NFC. @param {string} value @returns {string} */
function canonical(value) {
  return toSlashes(value).normalize('NFC');
}

// Folds only A-Z, like asciiLower in backend/internal/exclude. Full Unicode case
// folding would disagree with Go for U+0130 and the Greek final sigma.
const asciiLower = (value) => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** @param {string} str @param {number} index @returns {number} 1 or 2 UTF-16 units */
function codePointLengthAt(str, index) {
  return str.codePointAt(index) > 0xffff ? 2 : 1;
}

/**
 * Matches pat against s inside one path segment. A direct port of globMatch in
 * backend/internal/exclude: * matches any run, ? matches one code point, and every
 * other code point is literal. It keeps the last star position and the position that
 * the star has reached, so there is no backtracking and no RegExp.
 * @param {string} pat @param {string} s @returns {boolean}
 */
function globMatch(pat, s) {
  let star = -1;
  let mark = 0;
  let i = 0;
  let j = 0;
  while (j < s.length) {
    if (i < pat.length) {
      const ch = pat[i];
      if (ch === '*') {
        star = i;
        mark = j;
        i += 1;
        continue;
      }
      if (ch === '?') {
        i += 1;
        j += codePointLengthAt(s, j);
        continue;
      }
      const patLen = codePointLengthAt(pat, i);
      const sLen = codePointLengthAt(s, j);
      if (pat.slice(i, i + patLen) === s.slice(j, j + sLen)) {
        i += patLen;
        j += sLen;
        continue;
      }
    }
    if (star < 0) return false;
    // Let the last star eat one more code point and try the rest again.
    i = star + 1;
    mark += codePointLengthAt(s, mark);
    j = mark;
  }
  while (i < pat.length && pat[i] === '*') i += 1;
  return i === pat.length;
}

/**
 * @typedef {{text:string, wild:boolean}} Segment
 */

/** @param {string} raw @returns {Segment} */
function compileSegment(raw) {
  return { text: raw, wild: raw.includes('*') || raw.includes('?') };
}

/** @param {Segment} seg @param {string} part @returns {boolean} */
function segmentMatches(seg, part) {
  return seg.wild ? globMatch(seg.text, part) : seg.text === part;
}

/**
 * True when segs consume a prefix of parts of 1 to maxPrefix segments, where a null
 * seg matches any number of segments. It uses a rolling two-row dynamic program, so
 * memory is O(maxPrefix) and a deep path cannot exhaust the stack.
 * @param {(Segment|null)[]} segs @param {string[]} parts @param {number} maxPrefix
 * @returns {boolean}
 */
function matchAnchored(segs, parts, maxPrefix) {
  // A rule that ends in ** accepts any suffix once its prefix matched, so drop them.
  let n = segs.length;
  while (n > 0 && segs[n - 1] === null) n -= 1;
  if (n === 0) return true;

  const width = maxPrefix + 1;
  let next = new Int8Array(width); // row i+1, 1 for a match
  let cur = new Int8Array(width); // row i
  for (let i = n; i >= 0; i -= 1) {
    for (let j = maxPrefix; j >= 0; j -= 1) {
      let ok = 0;
      if (i === n) {
        ok = j >= 1 ? 1 : 0;
      } else if (segs[i] === null) {
        ok = next[j] === 1 || (j < maxPrefix && cur[j + 1] === 1) ? 1 : 0;
      } else if (j < maxPrefix && segmentMatches(segs[i], parts[j])) {
        ok = next[j + 1] === 1 ? 1 : 0;
      }
      cur[j] = ok;
    }
    const swap = next;
    next = cur;
    cur = swap;
  }
  return next[0] === 1;
}

/**
 * @param {{negated:boolean, dirOnly:boolean, segs:(Segment|null)[]}} rule
 * @param {string[]} parts @param {boolean} isDir @returns {boolean}
 */
function ruleMatches(rule, parts, isDir) {
  const maxPrefix = rule.dirOnly && !isDir ? parts.length - 1 : parts.length;
  if (maxPrefix < 1) return false;

  const { segs } = rule;
  if (segs.length === 1) {
    // A pattern with no slash matches a name at any depth.
    if (segs[0] === null) return true;
    for (let i = 0; i < maxPrefix; i += 1) if (segmentMatches(segs[0], parts[i])) return true;
    return false;
  }

  if (segs.includes(null)) return matchAnchored(segs, parts, maxPrefix);
  if (segs.length > maxPrefix) return false;
  for (let i = 0; i < segs.length; i += 1) {
    if (!segmentMatches(segs[i], parts[i])) return false;
  }
  return true;
}

/**
 * Compiles once; match() builds no RegExp.
 * @param {string[]} patterns
 * @param {{platform?:string, caseInsensitive?:boolean}} [opts]
 * @returns {CompiledExclusions}
 */
function compileExclusions(patterns, { platform = process.platform,
  caseInsensitive = platform === 'win32' } = {}) {
  const rules = [];

  for (const raw of patterns) {
    let p = canonical(raw);
    if (caseInsensitive) p = asciiLower(p);

    const rule = { negated: false, dirOnly: false, segs: [] };
    if (p.startsWith('!')) {
      rule.negated = true;
      p = p.slice(1);
    }
    if (p.endsWith('/')) {
      rule.dirOnly = true;
      p = p.slice(0, -1);
    }
    if (p === '') continue;

    for (const seg of p.split('/')) {
      if (seg === '**') {
        // Consecutive ** mean the same depth, so keep one.
        if (rule.segs.length === 0 || rule.segs[rule.segs.length - 1] !== null) rule.segs.push(null);
        continue;
      }
      rule.segs.push(compileSegment(seg));
    }
    rules.push(rule);
  }

  const count = rules.length;
  const hasNegation = rules.some((r) => r.negated);
  return {
    count,
    hasNegation,
    hasDirOnly: rules.some((r) => r.dirOnly),
    match(relPath, isDir) {
      if (count === 0 || relPath === '') return false;
      let p = canonical(relPath);
      if (caseInsensitive) p = asciiLower(p);
      const parts = p.split('/').filter((s) => s !== '');
      let excluded = false;
      for (const rule of rules) {
        if (ruleMatches(rule, parts, isDir)) excluded = !rule.negated;
      }
      return excluded;
    },
  };
}

module.exports = { compileExclusions, toSlashes };
