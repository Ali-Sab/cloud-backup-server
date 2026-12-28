'use strict';

/** The menu template for a 'context-menu' event, else null. */
function contextMenuTemplate(params) {
  const p = params || {};
  const flags = p.editFlags || {};
  const item = (role, flag) => ({ role, enabled: flags[flag] === true });
  if (p.isEditable) {
    return [item('undo', 'canUndo'), item('redo', 'canRedo'), { type: 'separator' },
      item('cut', 'canCut'), item('copy', 'canCopy'), item('paste', 'canPaste'), { type: 'separator' },
      item('selectAll', 'canSelectAll')];
  }
  if (typeof p.selectionText === 'string' && p.selectionText.trim()) {
    return [item('copy', 'canCopy')];
  }
  return null;
}

module.exports = { contextMenuTemplate };
