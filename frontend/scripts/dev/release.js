'use strict';

// Why: a release tag that does not equal the package version would publish an
// update feed under the wrong version, so installed apps update to nonsense.

function checkTag(tag, version) {
  if (typeof tag !== 'string' || tag === '') return 'no tag name';
  if (tag !== 'v' + version) return `tag ${tag} does not match version ${version}`;
  return null;
}

module.exports = { checkTag };

if (require.main === module) {
  const version = require('../../package.json').version;
  const error = checkTag(process.env.GITHUB_REF_NAME, version);
  if (error) {
    console.error(error);
    process.exit(1);
  }
}
