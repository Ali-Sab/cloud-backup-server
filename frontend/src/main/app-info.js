'use strict';

const { VERSION_RULE } = require('./updater');
const REPO = 'https://github.com/Ali-Sab/cloud-backup-server';

/** The fixed URL for 'source', 'issues' or 'licence', else null. info: {version, platform, arch}. */
function linkUrl(id, info = {}) {
  // A switch, so that an id such as __proto__ gives null.
  switch (id) {
    case 'source':
      return REPO;
    case 'licence':
      return REPO + '/blob/main/LICENSE';
    case 'issues': {
      const system = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[info.platform]
        || info.platform || 'unknown';
      // Only the version, system and arch: this text becomes public.
      const body = `Cloud Backup ${info.version || 'unknown'}, ${system}, ${info.arch || 'unknown'}\n\n`;
      return REPO + '/issues/new?body=' + encodeURIComponent(body);
    }
    default:
      return null;
  }
}

/** The GitHub release page of a plain version, else null. */
function releaseNotesUrl(version) {
  return typeof version === 'string' && VERSION_RULE.test(version)
    ? REPO + '/releases/tag/v' + encodeURIComponent(version) : null;
}

/** @returns {{version:string, electron:string, chromium:string, platform:string, arch:string, repo:string}} */
function appInfo({ version, versions = process.versions, platform = process.platform, arch = process.arch }) {
  return {
    version: version || '', electron: versions.electron || '', chromium: versions.chrome || '', platform, arch,
    repo: REPO.replace(/^https:\/\//, ''),
  };
}

module.exports = { REPO, linkUrl, releaseNotesUrl, appInfo };
