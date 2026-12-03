import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { saveState } from '../src/saveState.js';
import {
  AUTO_SAVE_DELAYS,
  AUTO_SAVE_MODES,
  DEFAULT_AUTO_SAVE,
  DEFAULT_AUTO_SAVE_DELAY,
  autoSaveDiskTab,
  flushDiskAutoSave,
  hasPendingDiskAutoSave,
  isDirtyDiskTab,
  loadEditorSettings,
  normalizeAutoSave,
  normalizeAutoSaveDelay,
  saveEditorSettings,
} from '../src/workspace/autoSave.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

// 1. Settings normalization & persistence
assert.deepEqual(AUTO_SAVE_MODES, ['off', 'afterDelay', 'onFocusChange']);
assert.equal(normalizeAutoSave('invalid'), DEFAULT_AUTO_SAVE);
assert.equal(normalizeAutoSave('onFocusChange'), 'onFocusChange');
assert.equal(normalizeAutoSave('off'), 'off');
assert.equal(normalizeAutoSaveDelay(999), DEFAULT_AUTO_SAVE_DELAY);
assert.equal(normalizeAutoSaveDelay(String(AUTO_SAVE_DELAYS[0])), AUTO_SAVE_DELAYS[0]);

{
  const map = new Map();
  globalThis.localStorage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
  };
  try {
    const dflt = loadEditorSettings();
    assert.equal(dflt.autoSave, 'afterDelay');
    assert.equal(dflt.autoSaveDelay, 1500);
    assert.equal(dflt.autoCompile, 'off');

    // Legacy settings without autoSave fields still upgrade cleanly
    map.set('paperlite.editor-settings', JSON.stringify({ fontSize: 16, autoCompile: 'save' }));
    const upgraded = loadEditorSettings();
    assert.equal(upgraded.fontSize, 16);
    assert.equal(upgraded.autoCompile, 'save');
    assert.equal(upgraded.autoSave, 'afterDelay');
    assert.equal(upgraded.autoSaveDelay, 1500);

    saveEditorSettings({ ...upgraded, autoSave: 'onFocusChange', autoSaveDelay: 3000 });
    const reloaded = loadEditorSettings();
    assert.equal(reloaded.autoSave, 'onFocusChange');
    assert.equal(reloaded.autoSaveDelay, 3000);
  } finally {
    delete globalThis.localStorage;
  }
}

// 2. Disk auto-save core behavior
{
  let val1 = 'hello';
  let val2 = 'draft text';
  let val3 = 'memory text';
  let disk1 = 'old';
  let stamp = { m: 10, s: 5 };
  let finishWrite = null;
  let writeError = null;
  let writeCalls = 0;

  let tabs = [
    { id: 1, kind: 'tex', name: 'main.tex', handle: { name: 'main.tex' }, saved: 'old', dirty: true, disk: { m: 10, s: 5 }, doc: { getValue: () => val1 } },
    { id: 2, kind: 'draft', name: 'draft.tex', handle: null, saved: '', dirty: true, doc: { getValue: () => val2 } },
    { id: 3, kind: 'tex', name: 'untitled.tex', handle: null, saved: '', dirty: true, doc: { getValue: () => val3 } },
  ];
  const tabsRef = { get current() { return tabs; } };
  const setTabs = fn => { tabs = fn(tabs); };
  const pausedMap = new Map();
  const inFlightSet = new Set();
  const fsStub = {
    diskStamp: async () => stamp,
    writeFileText: async (_, text) => {
      writeCalls++;
      if (finishWrite) await new Promise(resolve => { finishWrite = resolve; });
      if (writeError) throw writeError;
      disk1 = text;
    },
  };
  const tr = (_, key, params) => (params?.name ? `${key}:${params.name}` : key);
  const getLang = () => 'zh';

  assert.equal(isDirtyDiskTab(tabs[0]), true);
  assert.equal(isDirtyDiskTab(tabs[1]), false, 'Draft tabs never enter disk auto-save');
  assert.equal(isDirtyDiskTab(tabs[2]), false, 'Unbacked memory tabs never enter disk auto-save');

  // Async write while user keeps typing: preserves dirty for newer edit & blocks concurrent duplicate write
  let release;
  finishWrite = () => {};
  fsStub.writeFileText = async (_, text) => {
    writeCalls++;
    await new Promise(resolve => { release = resolve; });
    if (writeError) throw writeError;
    disk1 = text;
  };
  const p1 = autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(saveState(tabs[0]), 'saving');
  assert.equal(hasPendingDiskAutoSave(tabs, pausedMap), false, 'While write is in-flight, tab is busy rather than pending');
  const dup = await autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(dup.skipped, true, 'Concurrent auto-save for same tab is skipped');
  await tick();
  val1 = 'hello world';
  release();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(r1.wrote, true);
  assert.equal(disk1, 'hello');
  assert.equal(tabs[0].saved, 'hello');
  assert.equal(tabs[0].dirty, true, 'Edits made during async write remain dirty');
  assert.equal(hasPendingDiskAutoSave(tabs, pausedMap), true, 'After write settles, newer in-flight edit is pending follow-up save');
  assert.equal(saveState(tabs[0]), 'diskUnsaved');

  // Follow-up flush writes the newer content and clears dirty
  fsStub.writeFileText = async (_, text) => {
    writeCalls++;
    if (writeError) throw writeError;
    disk1 = text;
  };
  const r2 = await flushDiskAutoSave({ tabsRef, setTabs, fs: fsStub, pausedMap, inFlightSet, tr, getLang });
  assert.equal(r2.length, 1);
  assert.equal(r2[0].wrote, true);
  assert.equal(disk1, 'hello world');
  assert.equal(tabs[0].dirty, false);
  assert.equal(saveState(tabs[0]), 'diskSaved');
  assert.equal(writeCalls, 2);

  // External disk modification: non-blocking conflict marks saveError and pauses retries on same text
  val1 = 'local edit';
  stamp = { m: 99, s: 42 };
  const conflict = await autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(disk1, 'hello world', 'External conflict never overwrites disk');
  assert.equal(saveState(tabs[0]), 'failed');
  assert.equal(tabs[0].saveError, 'app.diskChangedAuto:main.tex');

  const pausedRetry = await autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(pausedRetry.skipped, true, 'Paused conflict does not re-trigger on same content');
  assert.equal(hasPendingDiskAutoSave(tabs, pausedMap), false, 'Paused conflict does not reschedule no-op timers');

  // If disk is synced back / user manually resolved (saveError cleared & saved matches), pause clears
  stamp = { m: 10, s: 5 };
  tabs[0] = { ...tabs[0], disk: { m: 10, s: 5 }, saveError: '', saved: 'local edit' };
  const noop = await autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(noop.noop, true);
  assert.equal(pausedMap.has(1), false);

  // Permission error pauses without throwing and resumes when user edits further
  val1 = 'edit 1';
  const permErr = new Error('denied');
  permErr.name = 'NotAllowedError';
  writeError = permErr;
  const rErr = await autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(rErr.ok, false);
  assert.equal(tabs[0].saveError, 'app.savePermissionAuto:main.tex');
  assert.equal(saveState(tabs[0]), 'failed');
  const skippedErr = await autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(skippedErr.skipped, true, 'Permission failure pauses retries until text changes');

  writeError = null;
  val1 = 'edit 2';
  const recovered = await autoSaveDiskTab(tabs[0], { fs: fsStub, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.wrote, true);
  assert.equal(saveState(tabs[0]), 'diskSaved');
  assert.equal(disk1, 'edit 2');
}

// 3. targetIds filtering on tab switch
{
  let v1 = 'a1', v2 = 'b1', d1 = 'a0', d2 = 'b0';
  let tabs = [
    { id: 10, kind: 'tex', name: 'a.tex', handle: { name: 'a.tex' }, saved: 'a0', dirty: true, doc: { getValue: () => v1 } },
    { id: 20, kind: 'tex', name: 'b.tex', handle: { name: 'b.tex' }, saved: 'b0', dirty: true, doc: { getValue: () => v2 } },
  ];
  const tabsRef = { get current() { return tabs; } };
  const setTabs = fn => { tabs = fn(tabs); };
  const fsStub = {
    diskStamp: async () => ({ m: 1, s: 2 }),
    writeFileText: async (h, text) => { if (h.name === 'a.tex') d1 = text; else d2 = text; },
  };
  await flushDiskAutoSave({
    tabsRef, setTabs, fs: fsStub, pausedMap: new Map(), inFlightSet: new Set(),
    tr: (_, k) => k, getLang: () => 'zh', targetIds: [10],
  });
  assert.equal(d1, 'a1');
  assert.equal(d2, 'b0', 'targetIds limits flush to switched-away tab');
}

// 4. Verify useWorkspace.js exposes and wires disk auto-save hooks
const wsSrc = readFileSync(new URL('../src/workspace/useWorkspace.js', import.meta.url), 'utf8');
assert.ok(wsSrc.includes('flushDiskAutoSave'), 'useWorkspace delegates disk auto-save to autoSave.js');
assert.ok(wsSrc.includes('hasPendingDiskAutoSave'), 'useWorkspace checks paused state before scheduling timers');
assert.ok(wsSrc.includes('diskAutoSaving'), 'useWorkspace re-checks pending edits after an async disk write finishes');
assert.ok(wsSrc.includes("autoSave !== 'afterDelay'"), 'useWorkspace schedules afterDelay debounce');
assert.ok(wsSrc.includes('flushAutoSave'), 'useWorkspace exports flushAutoSave for editor blur');

console.log('Auto-save: settings normalization, silent disk writes, in-flight edits, non-blocking conflicts/errors, targetIds flush and workspace wiring passed.');
