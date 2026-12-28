/** @jest-environment node */

'use strict';

const { contextMenuTemplate } = require('../src/main/context-menu');

const SEP = { type: 'separator' };
const editable = (on) => [
  { role: 'undo', enabled: on }, { role: 'redo', enabled: on }, SEP,
  { role: 'cut', enabled: on }, { role: 'copy', enabled: on }, { role: 'paste', enabled: on }, SEP,
  { role: 'selectAll', enabled: on },
];
const FLAGS = ['canUndo', 'canRedo', 'canCut', 'canCopy', 'canPaste', 'canSelectAll'];
const all = (value) => Object.fromEntries(FLAGS.map((f) => [f, value]));

describe('contextMenuTemplate', () => {
  test('an editable field gives the eight entries, enabled from the flags', () => {
    expect(contextMenuTemplate({ isEditable: true, editFlags: all(true) })).toStrictEqual(editable(true));
    expect(contextMenuTemplate({ isEditable: true, editFlags: all(false) })).toStrictEqual(editable(false));
  });

  test.each([
    ['canUndo', 0], ['canRedo', 1], ['canCut', 3], ['canCopy', 4], ['canPaste', 5], ['canSelectAll', 7],
  ])('%s enables its own entry only', (flag, index) => {
    const template = contextMenuTemplate({ isEditable: true, editFlags: { [flag]: true } });
    expect(template.map((item, i) => (item.enabled ? i : null)).filter((i) => i !== null)).toEqual([index]);
  });

  test('without flags every entry is disabled', () => {
    expect(contextMenuTemplate({ isEditable: true })).toStrictEqual(editable(false));
  });

  test('an editable field wins over a selection', () => {
    expect(contextMenuTemplate({ isEditable: true, selectionText: 'abc' })).toStrictEqual(editable(false));
  });

  test.each([[true], [false]])('selected text gives Copy alone, enabled: %s', (canCopy) => {
    expect(contextMenuTemplate({ isEditable: false, selectionText: 'abc', editFlags: { canCopy } }))
      .toStrictEqual([{ role: 'copy', enabled: canCopy }]);
  });

  test.each([
    ['white space', { selectionText: '  \n\t' }],
    ['an empty selection', { selectionText: '' }],
    ['a selection that is not text', { selectionText: 5 }],
    ['an empty object', {}],
    ['null', null],
    ['nothing', undefined],
  ])('%s gives null', (_label, params) => {
    expect(contextMenuTemplate(params)).toBeNull();
  });
});
