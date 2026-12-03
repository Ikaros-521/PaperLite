/**
 * 工作区状态机（桌面 App.jsx 与移动端 #/m 共用一份编排）。
 *
 * 为什么必须共享而不是各写一份：标签形状、脏判定、草稿落盘、historyKey 迁移
 * （草稿 → 文件时 copyHistory）、权限失效提示这些细节，两份实现迟早漂移，
 * 而漂移的代价是丢稿（audit-1 就是这类）。
 *
 * UI 相关的副作用（提示、确认、输入框、文件树刷新、切侧栏页签）全部通过 ui 注入，
 * 桌面用 <dialog> 实现，移动端用 antd-mobile 的 Dialog / 表单实现。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as fs from '../fs.js';
import { infoFor } from '../fileTypes.js';
import { validName } from '../fileActions.js';
import { downloadFile } from '../exporter.js';
import { recordVersion, copyHistory, takeCorruptNotice, migrateHistoryScope } from '../historyStorage.js';
import { migrateMainDocKey } from '../mainDoc.js';
import { noteLiveTabs } from '../liveTabs.js';
import { samples } from '../engines/samples.js';
import { tr, getLang, detectLang } from '../i18n.js';
import { makeTab, restoreDraftTabs, persistDrafts, markDraftsStored, hasUnsavedWork, renameHistoryKey, mergeRemoteDrafts, takeDraftCorruptNotice, LS_DRAFTS } from './tabModel.js';
import { flushDiskAutoSave, hasPendingDiskAutoSave, DEFAULT_AUTO_SAVE_DELAY } from './autoSave.js';

/** 未落盘标签进历史键的稳定路径前缀：本地化的「(未保存)」会随界面语言漂移，
 * 直接当键用，切一次语言历史就全部查无此键 */
const UNSAVED_DIR = 'unsaved';

/**
 * @param ui {{
 *   t: (key: string, params?: object) => string,
 *   flash: (msg: string) => void,
 *   alertBox: (msg: string) => void,
 *   confirm: (msg: string) => Promise<boolean>,
 *   prompt: (msg: string, fallback?: string) => Promise<string|null>,
 *   onTreeChanged: () => void,
 *   onSideTab: (tab: string) => void,
 *   onPathsRenamed?: (from: string, to: string) => void,  // 顶层改名：让别的按路径存的设置（主文档 pin）跟上
 *   onPathsDeleted?: (path: string, isDir: boolean) => void,  // 文件树删除：同上
 *   autoSave?: 'off' | 'afterDelay' | 'onFocusChange',
 *   autoSaveDelay?: number,
 * }}
 */
export function useWorkspace(ui) {
  const {
    t, flash, alertBox, confirm, prompt, onTreeChanged, onSideTab, onPathsRenamed, onPathsDeleted,
    autoSave = 'off', autoSaveDelay = DEFAULT_AUTO_SAVE_DELAY,
  } = ui;

  const [tabs, setTabs] = useState(() => restoreDraftTabs(detectLang()));
  // 焦点落在最后恢复的那篇（最近编辑的）；不依赖模块级计数器，StrictMode 下会被调用两次
  const [activeId, setActiveId] = useState(() => (tabs.length ? tabs[tabs.length - 1].id : 1));
  const [activeValue, setActiveValue] = useState(() => {
    const first = tabs.length ? tabs[tabs.length - 1] : null;
    return first && first.doc ? first.doc.getValue() : '';
  });
  const [rootDir, setRootDir] = useState(null);
  // 项目身份不再用文件夹名：同名目录会串聊天/历史/主文档 pin。UUID 由 fs.ensureProjectId
  // 按句柄身份分配，切换目录时与 rootDir 一起原子更新。
  const [projectId, setProjectId] = useState('');
  const [restorePrompt, setRestorePrompt] = useState(null);
  const [historyTick, setHistoryTick] = useState(0);
  const [historyError, setHistoryError] = useState('');

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // 记录「已被清空历史时文档的内容」，避免清空后又被防抖快照写回去
  const historyClearedRef = useRef(new WeakMap());
  const flashRef = useRef(flash);
  flashRef.current = flash;

  const activeTab = useMemo(() => tabs.filter(x => x.id === activeId)[0] || null, [tabs, activeId]);
  // 历史键的唯一定口径：makeTab 把 [scope, path] 编进 key，快照必须按被改的那个标签算
  const historyKeyOf = useCallback((tab) => (tab && tab.historyKey)
    || JSON.stringify([projectId || '', tab?.kind === 'draft' ? 'draft' : tab?.path]), [projectId]);
  const historyKey = historyKeyOf(activeTab);

  // ---- 草稿自动保存：整组草稿标签各存一份。写失败必须让人看见——静默 catch 等于静默丢稿 ----
  const draftsWarnedRef = useRef(false);
  const draftMembership = tabs.filter(tab => tab.kind === 'draft').map(tab => tab.id).join(',');
  // 后台草稿被改（Agent 的 edit_file/insert_text、历史恢复）不经过编辑器 change 事件：
  // activeValue、tabs.length、draftMembership 三者都不动，防抖不重挂就等于这笔改动不落盘。
  // 由这些写盘点位显式 bump，别把 effect 改成依赖整个 tabs——写失败的 setTabs 会自激重跑。
  const [draftTick, setDraftTick] = useState(0);
  const touchDrafts = useCallback(() => setDraftTick(n => n + 1), []);
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const snap = tabsRef.current;
        persistDrafts(snap);
        draftsWarnedRef.current = false;
        // 在写入的那一刻捕获各草稿的已落盘内容：渲染期执行 markDraftsStored 时
        // 重读 doc 会拿到更新的值，saved 被超前推进后 beforeunload 就不再设防
        const persisted = new Map(snap.filter(x => x.kind === 'draft' && x.doc).map(x => [x.draftId, x.doc.getValue()]));
        setTabs(ts => markDraftsStored(ts, persisted));
      } catch (e) {
        setTabs(ts => ts.map(x => x.kind === 'draft' ? { ...x, saveError: tr(getLang(), 'app.draftSaveFailed') } : x));
        if (!draftsWarnedRef.current) {
          draftsWarnedRef.current = true;
          flashRef.current(tr(getLang(), 'app.draftSaveFailed'));
        }
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [activeValue, tabs.length, draftMembership, draftTick]);

  // 草稿写入失败或尚在防抖等待期间，也必须防止刷新丢稿。
  useEffect(() => {
    if (!hasUnsavedWork(tabs)) return;
    const onUnload = e => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [tabs]);

  // 跨窗口草稿同步：整库写回只发生在「别的窗口」（storage 事件不回声给自己），
  // 按 draftId 合并远端，别让两个窗口各自拿旧快照互相整库覆盖——那是把对方的
  // 新草稿静默抹掉、把对方刚删的草稿原样复活
  useEffect(() => {
    const onStorage = (e) => {
      if (!e || e.key !== LS_DRAFTS) return;
      setTabs(ts => mergeRemoteDrafts(ts, e.newValue));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // 多窗口历史保护：本窗口引用的 historyKey 定期登记心跳（60s），
  // 另一窗口「清理未打开的历史」时会跳过这些键（见 liveTabs.js / historyStorage.js）
  const liveSig = tabs.map(x => x.historyKey || '').join('\n');
  useEffect(() => {
    const beat = () => noteLiveTabs(tabsRef.current.filter(x => x.historyKey).map(x => x.historyKey));
    beat();
    const iv = setInterval(beat, 60_000);
    // 后台窗口的心跳会被浏览器限流：重新可见时立刻补一次，否则 10 分钟 TTL 一到，
    // 另一个窗口的「清理未打开的历史」就把这边还开着的文件判成孤儿，连带删掉版本历史
    const onVisible = () => { if (document.visibilityState === 'visible') beat(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVisible); };
  }, [liveSig]);

  // 启动恢复时发现草稿库坏掉（已备份原文）要说出来：静默回退到示例论文，
  // 800ms 后的自动保存就把原键盖掉了
  useEffect(() => {
    if (takeDraftCorruptNotice()) flashRef.current(tr(getLang(), 'app.draftCorruptKept'));
  }, []);

  // ---- 版本历史快照 ----
  // 失败只在历史对话框页脚常驻；超限文档（>1M 字符）每次快照都失败，对话框外
  // 也要 flash 一次，否则用户以为历史一直在积累。恢复成功后允许再次提醒。
  const histWarnedRef = useRef(false);
  const noteHistory = useCallback(result => {
    // 整库解析失败但原文已备份进隔离键：这条比「存不下」更该先让用户看见
    const corrupt = takeCorruptNotice();
    setHistoryError(corrupt ? tr(getLang(), 'hist.corruptKept') : result.ok ? '' : tr(getLang(), 'hist.storageError'));
    if (corrupt) flashRef.current(tr(getLang(), 'hist.corruptKept'));
    // 超上限淘汰旧版本是静默的（README 记为有意取舍），但用户必须看得见被清了几条
    if (result.ok && result.dropped) flashRef.current(tr(getLang(), 'hist.dropped', { n: result.dropped }));
    if (!result.ok && !histWarnedRef.current) {
      histWarnedRef.current = true;
      flashRef.current(tr(getLang(), 'hist.storageError'));
    } else if (result.ok) {
      histWarnedRef.current = false;
    }
    setHistoryTick(n => n + 1);
  }, []);

  // snapshot / snapshotTab 返回「这一条版本的 id」（失败为 null），不是布尔：
  // Agent 的子任务快照要把「改前是哪一版」交给任务状态，回滚才找得到落点。
  // 调用方一律按真假判断使用，null 与 false 同样表示没存成。
  const snapshot = useCallback((label = '', reason = 'manual', force = true) => {
    if (!activeTab?.doc) return null;
    const result = recordVersion(historyKey, activeTab.doc.getValue(), { label, reason, force });
    noteHistory(result);
    return result.ok ? (result.version && result.version.id) || null : null;
  }, [activeTab, historyKey, noteHistory]);

  /** 给指定标签打快照（agent 编辑后台标签时用）。不这么走的话快照会写到活动文档的
   *  历史键上：改的是 A，留版本的是 B，回滚时两边都对不上。 */
  const snapshotTab = useCallback((tab, label = '') => {
    if (!tab?.doc) return null;
    const result = recordVersion(historyKeyOf(tab), tab.doc.getValue(), { label, reason: 'manual', force: true });
    noteHistory(result);
    return result.ok ? (result.version && result.version.id) || null : null;
  }, [historyKeyOf, noteHistory]);

  useEffect(() => {
    const doc = activeTab?.doc;
    if (!doc) return;
    let timer;
    const capture = () => {
      if (historyClearedRef.current.get(doc) === doc.getValue()) return;
      noteHistory(recordVersion(historyKey, doc.getValue()));
    };
    capture();
    const changed = () => {
      if (historyClearedRef.current.get(doc) !== doc.getValue()) historyClearedRef.current.delete(doc);
      clearTimeout(timer); timer = setTimeout(capture, 3000);
    };
    doc.on('change', changed);
    // 切标签时刷真实文档，绝不记录过期的 activeValue。cleanup 跑在新 render 之后，
    // 另存为/改名换过键的要按标签现键写，否则刚回收的草稿键会被这一下重新建出来
    const flushDoc = () => {
      const key = tabsRef.current.filter(x => x.doc === doc)[0]?.historyKey || historyKey;
      if (historyClearedRef.current.get(doc) !== doc.getValue()) recordVersion(key, doc.getValue());
    };
    window.addEventListener('pagehide', flushDoc);
    return () => { clearTimeout(timer); doc.off('change', changed); window.removeEventListener('pagehide', flushDoc); flushDoc(); };
  }, [activeTab?.doc, historyKey, noteHistory]);

  // ---- 文件夹 ----
  // 旧版本按文件夹名存聊天/历史/主文档 pin；第一次拿到 UUID 时把这些数据搬到新键。
  // 只搬一次：目标键已有数据就跳过（同名文件夹的历史歧义第一次打开时定归属）。
  const migrateLegacyProject = useCallback(async (name, pid) => {
    if (!name || !pid || pid === name || pid.startsWith('name:')) return;
    try { migrateMainDocKey(name, pid); } catch (e) { /* pin 迁移失败就保留旧键 */ }
    try { migrateHistoryScope(name, pid); } catch (e) { /* 历史迁移失败就保留旧键 */ }
    try {
      const { migrateSessions } = await import('./taskStore.js');
      await migrateSessions('dir:' + name, pid);
    } catch (e) { /* IndexedDB 不可用则保留旧会话 */ }
  }, []);

  // 目录与身份必须一起落地：先设 rootDir 再异步补 projectId，会让打开文件的瞬间
  // 用空键建出历史，迁又迁不回来。
  const adoptRootDir = useCallback(async (handle, pid) => {
    await migrateLegacyProject(handle?.name || '', pid);
    setRootDir(handle);
    setProjectId(pid || '');
  }, [migrateLegacyProject]);

  // 身份落定前打开的文件不能建历史键（键里编着 scope，临时 scope 建出的键之后迁不回来，
  // 见 adoptRootDir 的注释）。openFolder 先把文件树放出来，这个 promise 让 openFileTab
  // 等到 UUID 到手再建键；持久化彻底失败时按名称键落定，不至于永远等着
  const identityRef = useRef({ ready: Promise.resolve('') });

  const openFolder = useCallback(async () => {
    let handle;
    try {
      handle = await fs.pickDirectory();
    } catch (e) {
      // AbortError 是用户自己取消，不算失败。单独 catch：下面的持久化步骤无论怎么失败，
      // 都不该把「已经拿到的文件夹」也一起丢掉
      if (e && e.name !== 'AbortError') alertBox(t('app.openFolderFailed', { msg: e.message || e }));
      return;
    }
    // 先让文件树出来：权限是用户刚在系统对话框里亲手给的，界面上却要等完项目身份
    // 迁移、根句柄落库才见得到东西。IndexedDB 慢、被别的标签页挡住、或者企业策略/
    // 隐私模式直接禁掉时，这中间能空等好几秒甚至一直空着——用户看到的就是
    // 「允许之后什么都没有，也没有提示」。所以：rootDir 立刻设，身份在后台补
    const fallbackId = 'name:' + (handle.name || '');
    let settleIdentity;
    identityRef.current = { ready: new Promise(resolve => { settleIdentity = resolve; }) };
    setRestorePrompt(null);
    setRootDir(handle);
    onSideTab('files');
    flashRef.current(t('app.folderOpened', { name: handle.name }));
    try {
      const pid = await fs.ensureProjectId(handle);
      await adoptRootDir(handle, pid || fallbackId);
      await fs.saveRootHandle(handle);
      settleIdentity(pid || fallbackId);
    } catch (e) {
      // 持久化是加分项：句柄已到手、文件树已显示，这里失败不该打断——但要说出来
      console.warn('folder opened, persistence failed:', e);
      setProjectId(fallbackId);
      settleIdentity(fallbackId);
    }
    // 把句柄交给调用方：「新建文件夹」等入口授权后还要继续操作这个目录，
    // 让它们复用这条加固过的路径，而不是各自再写一份 pickDirectory + 落库
    return handle;
  }, [t, alertBox, onSideTab, adoptRootDir]);

  const closeFolder = useCallback(async () => {
    setRootDir(null); setProjectId(''); setRestorePrompt(null); await fs.clearRootHandle();
  }, []);

  const restoreFolder = useCallback(async () => {
    if (!restorePrompt) return;
    let perm;
    try { perm = await fs.requestPermission(restorePrompt, 'readwrite'); }
    catch (e) { perm = 'denied'; }   // requestPermission 在没用户激活时会抛：按拒绝处理，下面有提示
    if (perm === 'granted') {
      const fallbackId = 'name:' + (restorePrompt.name || '');
      // 与 openFolder 同理：先把文件树放出来，身份与迁移在后台落定
      let settleIdentity;
      identityRef.current = { ready: new Promise(resolve => { settleIdentity = resolve; }) };
      const handle = restorePrompt;
      setRestorePrompt(null);
      setRootDir(handle);
      onSideTab('files');
      try {
        const pid = await fs.ensureProjectId(handle);
        await adoptRootDir(handle, pid || fallbackId);
        settleIdentity(pid || fallbackId);
      } catch (e) {
        console.warn('folder restored, identity lookup failed:', e);
        setProjectId(fallbackId);
        settleIdentity(fallbackId);
      }
    }
    // 拒绝授权时也吱一声：点了「恢复」却毫无动静，用户只会以为按钮坏了
    else flashRef.current(t('app.permDenied'));
  }, [restorePrompt, onSideTab, t, adoptRootDir]);

  // ---- 打开文件 ----
  const openFileTab = useCallback(async (fileHandle, path, parentDir) => {
    const name = fileHandle.name || (path ? path.split('/').pop() : tr(getLang(), 'app.untitled'));
    const info = infoFor(name);
    const exist = tabsRef.current.filter(x => x.handle === fileHandle || (!!path && !!x.path && x.path === path))[0];
    // 每次 listDir/扫描都返回新的句柄包装对象，只比身份等于「同一个文件能开无数个标签」：
    // 两份 Doc 各有一套 dirty/saved，后保存的那个静默盖掉前一个的未保存改动
    if (exist) { setActiveId(exist.id); return exist; }
    // 文件夹刚打开、项目身份还在后台落定时：等它落定再建键（见 identityRef）
    let scope = projectId;
    if (parentDir && !scope) scope = await identityRef.current.ready;
    try {
      if (info.kind === 'image' || info.kind === 'pdf') {
        const url = await fs.fileBlobUrl(fileHandle);
        const tab = makeTab({ name, path, kind: info.kind, handle: fileHandle, parentDir, imageUrl: url });
        setTabs(ts => ts.concat([tab])); setActiveId(tab.id); setActiveValue('');
        return tab;
      }
      const text = await fs.readFileText(fileHandle);
      const tab = makeTab({
        name, path, kind: info.kind, handle: fileHandle, parentDir, text,
        modeSpec: info.mode, saved: text, historyScope: scope,
        disk: await fs.diskStamp(fileHandle),
      });
      setTabs(ts => ts.concat([tab])); setActiveId(tab.id); setActiveValue(text);
      return tab;
    } catch (e) {
      alertBox(tr(getLang(), 'app.cannotOpen', { name, msg: e.message || e }));
      return null;
    }
  }, [projectId, alertBox]);

  // ---- 新建 / 复制 / 上传 ----
  const newFile = useCallback(async () => {
    let n = 1;
    const base = t('app.newFileDefault', { n: '' });
    const existNames = new Set(tabsRef.current.map(x => x.name));
    while (existNames.has(base.replace('.tex', (n > 1 ? n : '') + '.tex'))) n++;
    const input = await prompt(t('app.newFilePrompt'), base.replace('.tex', (n > 1 ? n : '') + '.tex'));
    if (!input) return;
    const name = input.trim();
    if (!validName(name)) { alertBox(t('app.badFileName')); return; }
    const info = infoFor(name);
    const tab = makeTab({ name, path: t('app.unsavedPath') + '/' + name, historyPath: UNSAVED_DIR + '/' + name, kind: info.kind, text: '', modeSpec: info.mode, saved: '' });
    setTabs(ts => ts.concat([tab])); setActiveId(tab.id); setActiveValue('');
    flashRef.current(t('app.created', { name }));
  }, [t, prompt, alertBox]);

  const makeCopy = useCallback(() => {
    const source = tabsRef.current.filter(x => x.id === activeId)[0];
    if (!source?.doc) return;
    const original = source.name;
    const dot = original.lastIndexOf('.');
    const base = dot > 0 ? original.slice(0, dot) : original;
    const ext = dot > 0 ? original.slice(dot) : '';
    let name = base + '-copy' + ext, n = 2;
    while (tabsRef.current.some(tab => tab.name === name)) name = base + '-copy-' + n++ + ext;
    const value = source.doc.getValue(), info = infoFor(name);
    const copy = makeTab({ name, path: t('app.unsavedPath') + '/' + name, historyPath: UNSAVED_DIR + '/' + name, kind: info.kind, text: value, modeSpec: info.mode, saved: '' });
    copy.dirty = !!value;
    setTabs(ts => ts.concat(copy)); setActiveId(copy.id); setActiveValue(value);
    flashRef.current(t('app.created', { name }));
  }, [activeId, t]);

  /** 上传文件：已连文件夹时写盘并打开，否则只在内存里开一个标签（移动端主路径） */
  const uploadFiles = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file'; input.multiple = true;
    input.onchange = async () => {
      for (const file of Array.from(input.files || [])) {
        try {
          if (!validName(file.name)) throw new Error(t('app.badFileName'));
          if (rootDir) {
            let exists = false;
            try { await rootDir.getFileHandle(file.name); exists = true; } catch (e) { if (e.name !== 'NotFoundError') throw e; }
            const opened = tabsRef.current.find(tab => tab.handle && tab.path === file.name);
            if ((exists || opened) && !await confirm(t('app.overwriteConfirm', { name: file.name }))) continue;
            const handle = await fs.createFile(rootDir, file.name);
            await fs.writeBlob(handle, file);
            if (opened) {
              if (opened.doc) {
                const value = await file.text();
                // 覆盖前给现有缓冲留一版历史：用户刚敲的内容只差一步就被整文件替换，
                // 3s 防抖快照未必来得及拍到
                snapshotTab(opened, tr(getLang(), 'hist.beforeUpload'));
                opened.doc.setValue(value);
                setTabs(ts => ts.map(x => x.id === opened.id ? { ...x, saved: value, dirty: false } : x));
              } else {
                const url = await fs.fileBlobUrl(handle);
                URL.revokeObjectURL(opened.imageUrl);
                setTabs(ts => ts.map(x => x.id === opened.id ? { ...x, imageUrl: url } : x));
              }
              setActiveId(opened.id);
            } else await openFileTab(handle, file.name, rootDir);
          } else {
            const info = infoFor(file.name);
            let uploaded;
            if (info.kind === 'image' || info.kind === 'pdf') uploaded = makeTab({ name: file.name, kind: info.kind, imageUrl: URL.createObjectURL(file) });
            else {
              const text = file.size <= 2 * 1024 * 1024 ? await file.text() : null;
              uploaded = text !== null && !text.includes('\u0000')
                ? makeTab({ name: file.name, kind: info.kind, text, modeSpec: info.mode })
                : makeTab({ name: file.name, kind: 'asset' });
            }
            uploaded.uploadedFile = file;
            setTabs(ts => ts.concat(uploaded)); setActiveId(uploaded.id); setActiveValue(uploaded.doc?.getValue() || '');
          }
        } catch (e) { alertBox(t('file.uploadFailed', { name: file.name, msg: e.message })); }
      }
      onTreeChanged();
      if (rootDir) onSideTab('files');
    };
    input.click();
  }, [t, rootDir, confirm, alertBox, openFileTab, onTreeChanged, onSideTab, snapshotTab]);

  // ---- 另存为 ----
  const saveTabAs = useCallback(async (tab) => {
    const value = tab.doc ? tab.doc.getValue() : '';
    if (rootDir) {
      try {
        await rootDir.getFileHandle(tab.name);
        if (!await confirm(t('app.overwriteConfirm', { name: tab.name }))) return false;
      } catch (e) { /* 不存在，直接创建 */ }
      try {
        const h = await fs.createFile(rootDir, tab.name);
        setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saving: true } : x));
        await fs.writeFileText(h, value);
        const stamp = await fs.diskStamp(h);
        const nextKey = JSON.stringify([projectId || '', tab.name]);
        // 草稿键按 draftId 索引且只有这一个标签用，转存后标签已不是草稿 → 迁移即回收源键；
        // 未落盘标签的键是 [范围, 路径]，可能与其他同名内存标签共用，照旧只复制
        const copied = copyHistory(tab.historyKey, nextKey, { move: tab.kind === 'draft' });
        if (!copied) setHistoryError(tr(getLang(), 'hist.storageError'));
        setTabs(ts => ts.map(x => x.id === tab.id ? {
          ...x, historyKey: copied ? nextKey : x.historyKey,
          kind: x.kind === 'draft' ? infoFor(tab.name).kind : x.kind,
          handle: h, parentDir: rootDir, path: tab.name, saved: value, disk: stamp || x.disk,
          dirty: x.doc.getValue() !== value, saving: false, saveError: '',
        } : x));
        onTreeChanged();
        flashRef.current(t('app.savedToFolder', { name: tab.name }));
        return true;
      } catch (e) {
        setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saving: false, saveError: String(e.message || e) } : x));
        alertBox(t('app.saveFailed', { msg: e.message || e }));
        return false;
      }
    }
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const h = await window.showSaveFilePicker({ suggestedName: tab.name });
        setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saving: true } : x));
        await fs.writeFileText(h, value);
        const stamp = await fs.diskStamp(h);
        const nextKey = JSON.stringify(['', h.name]);
        const copied = copyHistory(tab.historyKey, nextKey, { move: tab.kind === 'draft' });
        if (!copied) setHistoryError(tr(getLang(), 'hist.storageError'));
        setTabs(ts => ts.map(x => x.id === tab.id ? {
          ...x, historyKey: copied ? nextKey : x.historyKey,
          kind: x.kind === 'draft' ? infoFor(h.name).kind : x.kind,
          name: h.name, handle: h, path: h.name, saved: value, disk: stamp || x.disk,
          dirty: x.doc.getValue() !== value, saving: false, saveError: '',
        } : x));
        flashRef.current(t('app.saved', { name: h.name }));
        return true;
      } catch (e) {
        setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saving: false, ...(e?.name !== 'AbortError' ? { saveError: String(e.message || e) } : {}) } : x));
        if (e && e.name !== 'AbortError') alertBox(t('app.saveFailed', { msg: e.message || e }));
        return false;
      }
    }
    downloadFile(tab.name, value, 'text/plain;charset=utf-8');
    flashRef.current(t('app.downloadFallback', { name: tab.name }));
    return false;
  }, [t, rootDir, projectId, confirm, alertBox, onTreeChanged]);

  // ---- 保存当前标签 ----
  const saveActive = useCallback(async () => {
    const tab = tabsRef.current.filter(x => x.id === activeId)[0];
    if (!tab?.doc || tab.saving) return;
    const recorded = recordVersion(tab.historyKey, tab.doc.getValue(), { reason: 'save' });
    setHistoryError(recorded.ok ? '' : tr(getLang(), 'hist.storageError'));
    setHistoryTick(n => n + 1);
    if (tab.kind === 'draft') {
      try {
        persistDrafts(tabsRef.current);
      } catch (e) {
        setTabs(ts => ts.map(x => x.kind === 'draft' ? { ...x, saveError: tr(getLang(), 'app.draftSaveFailed') } : x));
        flashRef.current(tr(getLang(), 'app.draftSaveFailed'));
        return;
      }
      setTabs(ts => ts.map(x => x.kind === 'draft' && x.doc
        ? { ...x, saved: x.doc.getValue(), browserStored: true, saveError: '', dirty: x.id === tab.id ? false : x.dirty }
        : x));
      flashRef.current(tr(getLang(), 'app.draftSaved'));
      return;
    }
    if (!tab.handle) { await saveTabAs(tab); return; }
    try {
      const value = tab.doc.getValue();
      // 先立 saving 再去问磁盘：问话期间同样挡住第二次保存，UI 不出现「按了没反应」的窗口
      setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saving: true } : x));
      // 外部改动检测：createWritable 是整写截断，文件在我们打开后被别的程序或另一个
      // 窗口改过时照写下去就是把那份改动吃掉，而且一声不吭（用户口中的「保存后我的改动没了」）。
      // 上面已按 save 记过一次历史，所以「重读磁盘」不会丢用户自己的版本。
      const now = await fs.diskStamp(tab.handle);
      if (now && tab.disk && (now.m !== tab.disk.m || now.s !== tab.disk.s)) {
        if (!await confirm(tr(getLang(), 'app.diskChanged', { name: tab.name }))) {
          const reload = await confirm(tr(getLang(), 'app.diskReloadAsk', { name: tab.name }));
          flashRef.current(tr(getLang(), reload ? 'app.diskReloaded' : 'app.diskSkipped', { name: tab.name }));
          setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saving: false } : x));
          if (reload) {
            const diskText = await fs.readFileText(tab.handle);
            tab.doc.setValue(diskText);
            const stamp = await fs.diskStamp(tab.handle);
            setTabs(ts => ts.map(x => x.id === tab.id ? {
              ...x, saved: diskText, disk: stamp || x.disk, dirty: x.doc.getValue() !== diskText, saveError: '',
            } : x));
          }
          return;
        }
      }
      await fs.writeFileText(tab.handle, value);
      const stamp = await fs.diskStamp(tab.handle);
      setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saved: value, disk: stamp || x.disk, dirty: x.doc.getValue() !== value, saving: false, saveError: '' } : x));
      flashRef.current(tr(getLang(), 'app.saved', { name: tab.name }));
    } catch (e) {
      setTabs(ts => ts.map(x => x.id === tab.id ? { ...x, saving: false, saveError: String(e.message || e) } : x));
      // 权限失效是最高频的一种（句柄跨会话/文件夹被移动）：给出口，别抛浏览器英文原文
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) alertBox(tr(getLang(), 'app.savePermission', { name: tab.name }));
      else alertBox(tr(getLang(), 'app.saveFailed', { msg: e.message || e }));
    }
  }, [activeId, rootDir, saveTabAs, alertBox]);

  // ---- 关闭标签 ----
  // 返回是否真正关闭：脏标签在确认框点「取消」时返回 false，调用方（如移动端
  // 删除路径）据此中止后续的「已删除」提示与撤销横幅
  const closeTab = useCallback(async (id) => {
    const tab = tabsRef.current.filter(x => x.id === id)[0];
    if (tab && tab.dirty && !await confirm(tr(getLang(), 'app.dirtyClose', { name: tab.name }))) return false;
    if (tab && tab.imageUrl) URL.revokeObjectURL(tab.imageUrl);
    // 焦点与落盘按 tabsRef 镜像决策；tabs 的增删走纯更新器（并发关两个标签时
    // 两次 filter 各自生效，不互相覆盖）——更新器里再 setState 是 React 禁止的非纯操作
    const mirror = tabsRef.current.filter(x => x.id !== id);
    let replacement = null;
    if (!mirror.length) {
      const text = samples.blank;
      replacement = makeTab({ name: tr(getLang(), 'app.draftName'), path: tr(getLang(), 'app.draftPath'), kind: 'draft', text, modeSpec: 'stex', saved: text });
    }
    setTabs(ts => {
      const rest = ts.filter(x => x.id !== id);
      return rest.length ? rest : [replacement];
    });
    if (replacement) { setActiveId(replacement.id); setActiveValue(samples.blank); }
    else if (id === activeId) {
      const nt = mirror[mirror.length - 1];
      if (nt) { setActiveId(nt.id); setActiveValue(nt.doc ? nt.doc.getValue() : ''); }
    }
    // 关闭即刻写一次草稿键：只等 800ms 防抖的话，「关掉草稿→马上刷新」会复活被删的草稿
    try { persistDrafts(replacement ? [replacement] : mirror); } catch (e) { /* 防抖自动保存会再报 */ }
    return true;
  }, [activeId, confirm]);

  /** 文件树删除后收拾工作区：被删路径下的干净标签直接关掉；有未保存内容的保留
   * （句柄已指向不存在的文件，摘掉 handle 让 Ctrl+S 走另存为挽回）；主文档 pin 交给 onPathsDeleted。
   * @returns {{ closed: number, kept: number }} 供调用方决定提示文案 */
  const dropDeletedTabs = useCallback((path, isDir) => {
    const target = String(path || '').trim();
    if (!target) return { closed: 0, kept: 0 };
    const under = (p) => p === target || (isDir && !!p && p.startsWith(target + '/'));
    const victims = tabsRef.current.filter(x => x.handle && under(x.path || x.name));
    if (!victims.length) return { closed: 0, kept: 0 };
    if (onPathsDeleted) { try { onPathsDeleted(target, isDir); } catch (e) { /* 设置清不动不拖累关标签 */ } }
    const unsaved = (x) => x.dirty || (x.doc ? x.doc.getValue() !== x.saved : false);
    const keepIds = new Set(victims.filter(unsaved).map(x => x.id));
    const closeIds = new Set(victims.filter(x => !keepIds.has(x.id)).map(x => x.id));
    for (const x of victims) if (x.imageUrl && closeIds.has(x.id)) URL.revokeObjectURL(x.imageUrl);
    const mirror = tabsRef.current
      .filter(x => !closeIds.has(x.id))
      .map(x => keepIds.has(x.id) ? { ...x, handle: null, parentDir: null } : x);
    let replacement = null;
    if (!mirror.length) {
      const text = samples.blank;
      replacement = makeTab({ name: tr(getLang(), 'app.draftName'), path: tr(getLang(), 'app.draftPath'), kind: 'draft', text, modeSpec: 'stex', saved: text });
    }
    setTabs(ts => {
      const rest = ts.filter(x => !closeIds.has(x.id)).map(x => keepIds.has(x.id) ? { ...x, handle: null, parentDir: null } : x);
      return rest.length ? rest : [replacement];
    });
    if (replacement) { setActiveId(replacement.id); setActiveValue(samples.blank); }
    else if (closeIds.has(activeId)) {
      const nt = mirror[mirror.length - 1];
      if (nt) { setActiveId(nt.id); setActiveValue(nt.doc ? nt.doc.getValue() : ''); }
    }
    return { closed: closeIds.size, kept: keepIds.size };
  }, [activeId, onPathsDeleted]);

  /** 编辑器内容变化：脏标记 + 让旧的编译诊断失效 */
  const onDocChange = useCallback((doc, value, retireDiagnostics) => {
    retireDiagnostics?.();
    setActiveValue(value);
    setTabs(ts => ts.map(x => x.doc === doc ? { ...x, dirty: value !== x.saved } : x));
  }, []);

  /** 切标签时同步 activeValue（不依赖模块级计数器） */
  const activateTab = useCallback((id) => {
    const tab = tabsRef.current.filter(x => x.id === id)[0];
    setActiveId(id);
    if (tab?.doc) setActiveValue(tab.doc.getValue());
    else if (tab) setActiveValue('');
    return tab || null;
  }, []);

  /** 浏览器草稿：移动端「新建草稿」与桌面空态共用。立即落盘，避免改名/新建后刷新即丢 */
  const addDraft = useCallback((name, text = '') => {
    const tab = makeTab({
      name: name || tr(getLang(), 'app.draftName'),
      path: tr(getLang(), 'app.draftPath'),
      kind: 'draft', text, modeSpec: 'stex', saved: text,
    });
    setTabs(ts => {
      const next = ts.concat(tab);
      try { persistDrafts(next); } catch (e) { /* 自动保存会再报，这里不重复弹 */ }
      return next;
    });
    setActiveId(tab.id);
    setActiveValue(text);
    return tab;
  }, []);

  /**
   * 磁盘上改完名后，把所有指向旧路径的已打开标签对齐到新名字（文件树重命名走这里）。
   * 不能只按 handle 匹配：同一个文件可能分别从文件树和项目搜索打开过，两份句柄是不相等的包装对象，
   * 漏掉的那些会一直顶着旧名/旧路径——而 path 同时是 zip 导出条目名、主文档解析与搜索去重的键。
   * doc 一律不碰：改名不该丢内容，dirty/saved/saving 照旧。
   */
  const renameTabPath = useCallback((oldPath, handle, newName) => {
    const from = String(oldPath || '');
    const name = String(newName || '').trim();
    if (!from || !name) return false;
    const slash = from.lastIndexOf('/');
    const to = (slash >= 0 ? from.slice(0, slash + 1) : '') + name;
    if (to === from) return false;
    // 磁盘已经改名成功，先让「按路径存的其他设置」跟上：主文档 pin 指向的可能是
    // 一个没开成标签的文件（下面 plan 为空），那时更要迁，否则 pin 静默失效
    if (onPathsRenamed) { try { onPathsRenamed(from, to); } catch (e) { /* 别的存储迁移失败不该拖累标签同步 */ } }
    const plan = [];
    for (const tab of tabsRef.current) {
      if (!tab.handle) continue;          // 无磁盘后端的标签（草稿、未落盘的上传件）不跟着改名
      const path = tab.path || tab.name;
      const sameFile = tab.handle === handle || path === from;
      // oldPath 是文件夹：整棵子树换前缀，标签名不变
      const underDir = !sameFile && path.startsWith(from + '/');
      if (!sameFile && !underDir) continue;
      const nextPath = sameFile ? to : to + '/' + path.slice(from.length + 1);
      plan.push({
        id: tab.id, name: sameFile ? name : tab.name, path: nextPath,
        handle: sameFile && handle ? handle : tab.handle,
        fromKey: tab.historyKey, historyKey: renameHistoryKey(tab.historyKey, path, nextPath),
      });
    }
    if (!plan.length) return false;
    // 版本历史按 [文件夹, 路径] 归档，不迁移就等于改名后历史「凭空消失」（与另存为共用 copyHistory）。
    // 磁盘旧路径已经不存在，没有任何标签还会再命中旧键 → 迁移即回收，不留僵尸键占共享配额。
    // 同一旧键被多个标签共用时（同名文件开两次）第二次读到的是空源键，目标键里的版本不受影响。
    const migrated = new Map();
    let historyFailed = false;
    for (const p of plan) {
      if (!p.historyKey) continue;   // 键形状不符（草稿键）：保持原样，历史不迁移
      if (copyHistory(p.fromKey, p.historyKey, { move: true })) migrated.set(p.id, p.historyKey);
      else historyFailed = true;
    }
    if (historyFailed) setHistoryError(tr(getLang(), 'hist.storageError'));
    setTabs(ts => ts.map(tab => {
      const p = plan.filter(x => x.id === tab.id)[0];
      if (!p) return tab;
      return { ...tab, name: p.name, path: p.path, handle: p.handle, historyKey: migrated.get(p.id) || tab.historyKey };
    }));
    return true;
  }, [setHistoryError, onPathsRenamed]);

  /**
   * 改名：磁盘标签先改盘、成功后才同步元数据；草稿与未落盘标签只改显示名。
   * 顺序反了会留下「标签新名 + 磁盘旧名」——保存静默写回旧文件，下轮文件夹扫描又把旧名扫回来。
   * 移动端没有文件树，这里是磁盘文件唯一的重命名通道，所以它是 async 的（调用方要 await）。
   */
  const renameTab = useCallback(async (id, name) => {
    const trimmed = String(name || '').trim();
    if (!trimmed) return false;
    if (!validName(trimmed)) { alertBox(t('app.badFileName')); return false; }
    const tab = tabsRef.current.filter(x => x.id === id)[0];
    if (!tab) return false;
    if (tab.name === trimmed) return true;
    if (tab.handle && tab.kind !== 'draft') {
      const oldPath = tab.path || tab.name;
      try {
        const handle = await fs.renameEntry(tab.handle, trimmed, tab.parentDir);
        onTreeChanged();
        return renameTabPath(oldPath, handle, trimmed);
      } catch (e) {
        alertBox(t('ft.renameFailed', { msg: e.message || e }));
        return false;
      }
    }
    setTabs(ts => {
      const next = ts.map(x => {
        if (x.id !== id) return x;
        if (x.kind === 'draft') return { ...x, name: trimmed };
        // 只换最后一段文件名：chapters/intro.tex 改名不能把子目录段抹掉
        // （path 用于主文档解析、搜索去重与 zip 导出命名，丢了前缀会全线错乱）
        const slash = x.path && x.path.lastIndexOf('/');
        const dir = slash > 0 ? x.path.slice(0, slash + 1) : '';
        return { ...x, name: trimmed, path: dir + trimmed };
      });
      try { persistDrafts(next); } catch (e) { /* 自动保存会再报 */ }
      return next;
    });
    return true;
  }, [alertBox, t, onTreeChanged, renameTabPath]);

  /** 落盘成功后推进 saved（Ctrl+S 的浏览器路径） */
  const persistNow = useCallback(() => {
    try {
      const snap = tabsRef.current;
      persistDrafts(snap);
      const persisted = new Map(snap.filter(x => x.kind === 'draft' && x.doc).map(x => [x.draftId, x.doc.getValue()]));
      setTabs(ts => markDraftsStored(ts, persisted));
      return true;
    } catch (e) {
      setTabs(ts => ts.map(x => x.kind === 'draft' ? { ...x, saveError: tr(getLang(), 'app.draftSaveFailed') } : x));
      return false;
    }
  }, []);

  // 手机端「打完字立刻切后台」正好落在 800ms 防抖窗口里：系统可以在这一刻杀页面，
  // 而进后台不触发 beforeunload（桌面↔移动切换用的就是 reload，也不是 unload）。
  // 可见性一转为 hidden 就走同一条落盘路径，把最后几秒的字接住。
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') persistNow(); };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [persistNow]);

  // ---- 磁盘文件自动保存（VS Code / Obsidian 模式：静默落盘，冲突/失败不阻塞） ----
  const autoSaveModeRef = useRef(autoSave);
  autoSaveModeRef.current = autoSave;
  const autoSavePausedRef = useRef(new Map());
  const autoSaveInFlightRef = useRef(new Set());

  // 手动保存或重读磁盘清掉 saveError 后，解除该标签的自动保存暂停记录
  useEffect(() => {
    const alive = new Set();
    for (const tab of tabs) {
      alive.add(tab.id);
      if (!tab.saveError) autoSavePausedRef.current.delete(tab.id);
    }
    for (const id of autoSavePausedRef.current.keys()) {
      if (!alive.has(id)) autoSavePausedRef.current.delete(id);
    }
  }, [tabs]);

  const flushDiskTabs = useCallback((targetIds) => {
    return flushDiskAutoSave({
      tabsRef,
      setTabs,
      fs,
      pausedMap: autoSavePausedRef.current,
      inFlightSet: autoSaveInFlightRef.current,
      tr,
      getLang,
      targetIds,
    });
  }, []);

  const flushAutoSave = useCallback(() => {
    if (autoSaveModeRef.current === 'off') return;
    flushDiskTabs();
  }, [flushDiskTabs]);

  const diskAutoSaving = tabs.some(x => x.kind !== 'draft' && x.handle && x.saving);

  // 停顿后自动写入（afterDelay）：编辑活动文档、后台标签变动（draftTick）或异步写入收尾都会重查是否还有待落盘改动
  useEffect(() => {
    if (autoSave !== 'afterDelay') return undefined;
    if (!hasPendingDiskAutoSave(tabsRef.current, autoSavePausedRef.current)) return undefined;
    const delay = Number.isFinite(autoSaveDelay) && autoSaveDelay >= 300 ? autoSaveDelay : DEFAULT_AUTO_SAVE_DELAY;
    const timer = setTimeout(() => { flushDiskTabs(); }, delay);
    return () => clearTimeout(timer);
  }, [autoSave, autoSaveDelay, activeValue, tabs.length, draftTick, diskAutoSaving, flushDiskTabs]);

  // 切标签时立即刷上一张脏磁盘标签（afterDelay 与 onFocusChange 均生效）
  const prevActiveIdRef = useRef(activeId);
  useEffect(() => {
    const prev = prevActiveIdRef.current;
    prevActiveIdRef.current = activeId;
    if (prev !== activeId && autoSaveModeRef.current !== 'off') {
      flushDiskTabs([prev]);
    }
  }, [activeId, flushDiskTabs]);

  // 切出窗口 / 切后台时立即刷所有脏磁盘标签
  useEffect(() => {
    if (autoSave === 'off') return undefined;
    const onHide = () => { if (document.visibilityState === 'hidden') flushDiskTabs(); };
    const onBlur = () => { flushDiskTabs(); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('blur', onBlur);
    };
  }, [autoSave, flushDiskTabs]);

  return {
    tabs, setTabs, tabsRef, activeId, setActiveId, activeValue, setActiveValue, activeTab,
    rootDir, setRootDir, projectId, adoptRootDir, restorePrompt, setRestorePrompt,
    historyKey, historyTick, setHistoryTick, historyError, setHistoryError, historyClearedRef,
    noteHistory, snapshot, snapshotTab,
    openFolder, closeFolder, restoreFolder, openFileTab,
    newFile, makeCopy, uploadFiles, saveTabAs, saveActive, closeTab,
    addDraft, renameTab, renameTabPath, dropDeletedTabs,
    onDocChange, activateTab, touchDrafts, flushAutoSave,
  };
}
