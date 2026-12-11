'use strict';

// One transient failure (a network that is not up yet) is not worth a notice.
const FAILURES_BEFORE_NOTICE = 2;

/**
 * @param {{isEnabled:()=>boolean, nameOf:(id:number)=>string,
 *          show:(notice:{title:string, body:string})=>void}} deps
 * @returns {{onRecord:(record:{folderId?:number, state:string})=>void}}
 */
function createFailureNotifier({ isEnabled, nameOf, show }) {
  const failures = new Map();

  function onRecord(record) {
    const { folderId, state } = record;
    if (state === 'stopped' || state === 'disabled') {
      failures.clear();
    } else if (state === 'done') {
      failures.delete(folderId);
    } else if (state === 'error') {
      const count = (failures.get(folderId) || 0) + 1;
      failures.set(folderId, count);
      if (count !== FAILURES_BEFORE_NOTICE || !isEnabled()) return;
      try {
        show({
          title: 'Backup failed',
          body: 'Automatic backup of "' + nameOf(folderId) + '" keeps failing. Open Cloud Backup to check it.',
        });
      } catch (err) {
        // Ignored: a notice must not stop the scheduler.
      }
    }
  }

  return { onRecord };
}

module.exports = { createFailureNotifier, FAILURES_BEFORE_NOTICE };
