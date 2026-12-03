/**
 * 磁盘文件自动保存（借鉴 VS Code files.autoSave 与 Obsidian 停顿落盘）。
 *
 * 与浏览器草稿（tabModel.js 的 800ms localStorage 落盘）互补：
 * - 浏览器草稿始终自动存入 localStorage；磁盘自动保存只针对已绑定本地句柄（tab.handle）的标签。
 * - 成功时静默更新 saved / disk / dirty，不弹轻提示打扰写作；
 * - 发现外部修改冲突（diskStamp 变化）或权限/写入失败时绝不弹阻塞弹窗，
 *   而是记入 tab.saveError 并对该标签当前内容暂停重试，待内容再次修改或用户手动 Ctrl+S 解决。
 */

export const LS_EDITOR_SETTINGS = 'paperlite.editor-settings';
export const AUTO_SAVE_MODES = ['off', 'afterDelay', 'onFocusChange'];
export const AUTO_SAVE_DELAYS = [1000, 1500, 2000, 3000, 5000];
export const DEFAULT_AUTO_SAVE = 'afterDelay';
export const DEFAULT_AUTO_SAVE_DELAY = 1500;

export function normalizeAutoSave(mode) {
  return AUTO_SAVE_MODES.includes(mode) ? mode : DEFAULT_AUTO_SAVE;
}

export function normalizeAutoSaveDelay(ms) {
  const n = Number(ms);
  return AUTO_SAVE_DELAYS.includes(n) ? n : DEFAULT_AUTO_SAVE_DELAY;
}

/** 读取并校验共享编辑器配置（桌面与移动端共用 localStorage 键） */
export function loadEditorSettings() {
  let s = {};
  try {
    s = JSON.parse(localStorage.getItem(LS_EDITOR_SETTINGS) || '{}') || {};
  } catch (e) {
    s = {};
  }
  return {
    fontSize: [12, 14, 16, 18, 20].includes(s.fontSize) ? s.fontSize : 14,
    lineWrapping: s.lineWrapping !== false,
    syncScroll: s.syncScroll !== false,
    spellcheck: s.spellcheck !== false,
    autoCompile: ['off', 'save', 'idle'].includes(s.autoCompile) ? s.autoCompile : 'off',
    autoSave: normalizeAutoSave(s.autoSave),
    autoSaveDelay: normalizeAutoSaveDelay(s.autoSaveDelay),
    vimMode: s.vimMode === true,
    grammarCheck: s.grammarCheck === true,
    aiProofread: s.aiProofread === true,
    typewriter: s.typewriter === true,
  };
}

export function saveEditorSettings(settings) {
  try {
    localStorage.setItem(LS_EDITOR_SETTINGS, JSON.stringify(settings));
  } catch (e) { /* ignore */ }
}

/** 仅判断是否为待落盘的磁盘文件标签（排除草稿、无句柄内存标签与正在写入中的标签） */
export function isDirtyDiskTab(tab) {
  return Boolean(
    tab && tab.doc && tab.kind !== 'draft' && tab.handle
    && !tab.saving && tab.doc.getValue() !== tab.saved
  );
}

/** 是否存在尚未被错误/冲突暂停、且等待自动保存的磁盘脏标签 */
export function hasPendingDiskAutoSave(tabs, pausedMap) {
  return (tabs || []).some(tab => {
    if (!isDirtyDiskTab(tab)) return false;
    const value = tab.doc.getValue();
    return !pausedMap || pausedMap.get(tab.id) !== value;
  });
}

/**
 * 静默自动写入单个磁盘标签。
 * @returns {Promise<{ok: boolean, wrote?: boolean, noop?: boolean, skipped?: boolean, conflict?: boolean, error?: string}>}
 */
export async function autoSaveDiskTab(tab, { fs, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang }) {
  if (!tab || !tab.doc || tab.kind === 'draft' || !tab.handle || tab.saving) {
    return { ok: false, skipped: true };
  }
  if (inFlightSet && inFlightSet.has(tab.id)) {
    return { ok: false, skipped: true };
  }
  const value = tab.doc.getValue();
  if (value === tab.saved) {
    // 已手动保存成功或回退到已存内容：清理该标签的暂停记录，避免日后同文本被卡住
    if (!tab.saveError && pausedMap) pausedMap.delete(tab.id);
    return { ok: true, noop: true };
  }
  if (pausedMap && pausedMap.get(tab.id) === value) {
    return { ok: false, skipped: true };
  }

  if (inFlightSet) inFlightSet.add(tab.id);
  setTabs(ts => ts.map(x => (x.id === tab.id ? { ...x, saving: true } : x)));
  try {
    const live = tabsRef.current.find(x => x.id === tab.id);
    if (!live || !live.doc || live.kind === 'draft' || !live.handle) {
      setTabs(ts => ts.map(x => (x.id === tab.id ? { ...x, saving: false } : x)));
      return { ok: false, skipped: true };
    }
    const now = await fs.diskStamp(live.handle);
    if (now && live.disk && (now.m !== live.disk.m || now.s !== live.disk.s)) {
      if (pausedMap) pausedMap.set(tab.id, value);
      const msg = tr(getLang(), 'app.diskChangedAuto', { name: live.name });
      setTabs(ts => ts.map(x => (x.id === tab.id ? {
        ...x,
        saving: false,
        saveError: msg,
        dirty: x.doc ? x.doc.getValue() !== x.saved : true,
      } : x)));
      return { ok: false, conflict: true, error: msg };
    }

    await fs.writeFileText(live.handle, value);
    const stamp = await fs.diskStamp(live.handle);
    if (pausedMap) pausedMap.delete(tab.id);
    setTabs(ts => ts.map(x => (x.id === tab.id ? {
      ...x,
      saved: value,
      disk: stamp || x.disk,
      dirty: x.doc ? x.doc.getValue() !== value : false,
      saving: false,
      saveError: '',
      updatedAt: Date.now(),
    } : x)));
    return { ok: true, wrote: true };
  } catch (e) {
    if (pausedMap) pausedMap.set(tab.id, value);
    const msg = (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError'))
      ? tr(getLang(), 'app.savePermissionAuto', { name: tab.name })
      : tr(getLang(), 'app.saveFailed', { msg: (e && e.message) || e });
    setTabs(ts => ts.map(x => (x.id === tab.id ? {
      ...x,
      saving: false,
      saveError: msg,
      dirty: x.doc ? x.doc.getValue() !== x.saved : x.dirty,
    } : x)));
    return { ok: false, error: msg };
  } finally {
    if (inFlightSet) inFlightSet.delete(tab.id);
  }
}

/** 批量静默写入当前脏磁盘标签（可选限定 targetIds） */
export async function flushDiskAutoSave({ tabsRef, setTabs, fs, pausedMap, inFlightSet, tr, getLang, targetIds }) {
  const filter = targetIds ? new Set(targetIds) : null;
  const targets = (tabsRef.current || []).filter(tab => (
    (!filter || filter.has(tab.id))
    && tab.doc && tab.kind !== 'draft' && tab.handle && !tab.saving
  ));
  if (!targets.length) return [];
  return Promise.all(targets.map(tab => autoSaveDiskTab(tab, {
    fs, tabsRef, setTabs, pausedMap, inFlightSet, tr, getLang,
  })));
}
