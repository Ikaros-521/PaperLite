/* PaperLite · 研究工作台总装 hook（useStudio）
 *
 * 状态所有权：知识库行、挂载清单、研究清单（studio.json）、门禁、流水线运行态
 * 都在这里；App 只负责把工作区基础设施（rootDir/tabs/树刷新/编译引擎）与 AI
 * 面板的既有装配（渠道、agentEnv、审批）注进来。
 *
 * 渐进式披露在 buildStudioBrief 里落地：给模型的常驻简报只有元数据
 * （知识库 N 篇 M 块按类型、research/ 与 draft/ 的路径+行数、门禁计数、阶段
 * 状态），正文一律由模型经 kb_search/kb_read/read_file 按需取。
 *
 * 流水线的检查点拆成两次调用：先 ['outline']，检查点（用户可改提纲）之后续跑
 * 其余阶段；全程自动则第一次就把 ids 全量传给 runPipeline。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as fs from '../fs.js';
import { tr, getLang } from '../i18n.js';
import { compileXeLaTeX } from '../engines/xelatex.js';
import { collectCompileFiles } from '../compileProject.js';
import { searchLiterature, webSearch, LIT_SOURCES } from './litSearch.js';
import { loadStudioSettings } from './studioSettings.js';
import { openKbDriver, syncKbSource, importKbFile, loadKbRows, searchKb, removeKbDoc, kbTypeSummary } from './kbStore.js';
import { defaultManifest, parseManifest, stringifyManifest, parseSpecText, parseAnnotations, parseReview } from './studioStore.js';
import { runPipeline } from './studioPipeline.js';
import { runGates } from './paperGates.js';
import { makeStudioExecutor } from './studioTools.js';

const MANIFEST_PATH = 'research/studio.json';
const HOT_DEBOUNCE_MS = 600;

// 跳过原因码 → 文案键（kbStore 返回稳定码，界面按当前语言翻译）
const REASON_KEYS = {
  unsupported: 'rs.kb.reasonUnsupported',
  too_large: 'rs.kb.reasonTooLarge',
  limit: 'rs.kb.reasonLimit',
  io: 'rs.kb.reasonIo',
  binary: 'rs.kb.reasonBinary',
  empty: 'rs.kb.reasonEmpty',
};
const reasonKey = code => (code && REASON_KEYS[code]) || 'rs.kb.reasonGeneric';

export function useStudio(deps) {
  const {
    rootDir, projectId, tabsRef, setTabs, tabPath, setTreeKey, snapshotTab,
    agentEnv, agentCfgRef, onChatBusy,
  } = deps;

  const [kbRows, setKbRows] = useState([]);
  const [kbBusy, setKbBusy] = useState(false);          // {done,total,current} 或 true/false
  const [kbNotice, setKbNotice] = useState('');
  const [mounts, setMounts] = useState([]);
  const [manifest, setManifest] = useState(() => defaultManifest());
  const [gates, setGates] = useState([]);
  const [annotations, setAnnotations] = useState([]);
  const [reviews, setReviews] = useState([]);
  const [pipeline, setPipeline] = useState({ running: false, checkpoint: false, failed: null });
  const [stageState, setStageState] = useState({});      // id -> running|done|failed|aborted
  const [activity, setActivity] = useState([]);          // [{stage, tool, ok, at}] 最近的工具回执

  const kbRowsRef = useRef([]);
  kbRowsRef.current = kbRows;
  const manifestRef = useRef(manifest);
  manifestRef.current = manifest;
  const driverRef = useRef(null);
  const runCtlRef = useRef(null);        // AbortController for pipeline
  const busyDeepRef = useRef(0);
  const hotTimerRef = useRef(null);

  /* ---- 磁盘读写助手（工作台固定相对项目根） ---- */

  const readByPath = useCallback(async (path) => {
    const root = typeof rootDir === 'function' ? rootDir() : rootDir;
    if (!root) return null;
    const parts = String(path).split('/').filter(Boolean);
    try {
      let dir = root;
      for (let i = 0; i < parts.length - 1; i++) dir = await dir.getDirectoryHandle(parts[i]);
      const fh = await dir.getFileHandle(parts[parts.length - 1]);
      return await fs.readFileText(fh);
    } catch (e) { return null; }
  }, [rootDir]);

  const writeByPath = useCallback(async (path, content) => {
    const root = typeof rootDir === 'function' ? rootDir() : rootDir;
    if (!root) return { ok: false, msg: 'no folder', code: 'no_folder' };
    const parts = String(path).split('/').filter(Boolean);
    if (!parts.length) return { ok: false, msg: 'bad path', code: 'bad_name' };
    try {
      let dir = root;
      for (let i = 0; i < parts.length - 1; i++) dir = await fs.createDirectory(dir, parts[i]);
      const name = parts[parts.length - 1];
      const pathOf = typeof tabPath === 'function' ? tabPath : (t => t && t.path);
      const tab = (tabsRef.current || []).find(x => x && x.doc && pathOf(x) === path);
      // 已开标签先留版本（可回滚），再整体替换；后台标签的 Doc 不经过编辑器事件，手动收尾
      if (tab && snapshotTab) snapshotTab(tab, tr(getLang(), 'hist.beforeAi'));
      const fh = await dir.getFileHandle(name, { create: true });
      await fs.writeFileText(fh, content);
      if (tab) {
        tab.doc.setValue(content);
        if (setTabs) setTabs(ts => ts.map(x => x.doc === tab.doc ? { ...x, saved: content, dirty: false } : x));
      }
      if (setTreeKey) setTreeKey(n => n + 1);
      scheduleGates();
      return { ok: true, path, msg: path };
    } catch (e) {
      return { ok: false, msg: String((e && e.message) || e), code: 'create_failed' };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootDir, tabsRef, setTabs, tabPath, setTreeKey, snapshotTab]);

  /* ---- 门禁与产物状态 ---- */

  // 落盘后的重算做防抖：流水线写作阶段一次 save_draft_file 连发十几个文件，
  // 每个都全量读 draft/ 重扫门禁是白烧
  function scheduleGates() {
    clearTimeout(hotTimerRef.current);
    hotTimerRef.current = setTimeout(() => { recomputeArtifacts().catch(() => {}); }, HOT_DEBOUNCE_MS);
  }

  const recomputeArtifacts = useCallback(async () => {
    const L = getLang();
    const m = manifestRef.current;
    const sections = (m.spec && m.spec.sections) || [];
    const draftTexts = [];
    try {
      const main = await readByPath('draft/main.tex');
      if (main != null) draftTexts.push({ path: 'draft/main.tex', text: main });
      const draftDir = await subDir('draft/sections');
      if (draftDir) {
        for await (const [name, handle] of draftDir.entries()) {
          if (!/\.tex$/i.test(name) || handle.kind !== 'file') continue;
          try { draftTexts.push({ path: 'draft/sections/' + name, text: await fs.readFileText(handle) }); } catch (e) { /* 跳过 */ }
        }
      }
    } catch (e) { /* draft 还不存在 */ }
    const bib = await readByPath('draft/references.bib');
    const log = await readByPath('research/experiment-log.md');
    setGates(draftTexts.length ? runGates({ specSections: sections, files: draftTexts, bibText: bib || '', logText: log || '' }) : []);
    setAnnotations(parseAnnotations(await readByPath('research/annotations.md') || ''));
    setReviews(parseReview(await readByPath('research/review.md') || ''));
    void L;
  }, [readByPath]);

  async function subDir(path) {
    const root = typeof rootDir === 'function' ? rootDir() : rootDir;
    if (!root) return null;
    const parts = path.split('/').filter(Boolean);
    let dir = root;
    for (const p of parts) {
      try { dir = await dir.getDirectoryHandle(p); } catch (e) { return null; }
    }
    return dir;
  }

  /* ---- 清单（studio.json） ---- */

  const loadManifest = useCallback(async () => {
    const text = await readByPath(MANIFEST_PATH);
    const m = parseManifest(text || '');
    setManifest(m);
    return m;
  }, [readByPath]);

  const saveManifest = useCallback(async (patch) => {
    const next = { ...manifestRef.current, ...patch, updatedAt: Date.now() };
    manifestRef.current = next;
    setManifest(next);
    await writeByPath(MANIFEST_PATH, stringifyManifest(next));
    return next;
  }, [writeByPath]);

  /* ---- 知识库 ---- */

  const refreshKbRows = useCallback(async () => {
    if (!driverRef.current) driverRef.current = await openKbDriver();
    const rows = await loadKbRows({ projectId, driver: driverRef.current });
    setKbRows(rows);
    return rows;
  }, [projectId]);

  // 同步项目 literature/ 与全部挂载文件夹（增量 + 对账）。
  // 跳过/失败要如实报告——「部分文件读不到」静默等于让用户猜原因
  const syncKb = useCallback(async () => {
    const root = typeof rootDir === 'function' ? rootDir() : rootDir;
    if (!root) return;
    setKbBusy(true);
    setKbNotice('');
    try {
      if (!driverRef.current) driverRef.current = await openKbDriver();
      const L = getLang();
      const issues = [];
      const onProgress = p => {
        if (p.skip) issues.push({ name: p.current, code: p.skip });
        else if (p.fail) issues.push({ name: p.current, code: 'crashed' });
      };
      const litDir = await root.getDirectoryHandle('literature', { create: true });
      const stats = await syncKbSource({ root: { kind: 'project', projectId, dirHandle: litDir }, driver: driverRef.current, onProgress });
      for (const m of mountsRef.current) {
        const perm = await fs.queryPermission(m.handle, 'read');
        if (perm !== 'granted') continue;   // 没授权的挂载本轮跳过，等「重新授权」
        await syncKbSource({ root: { kind: 'mount', mountId: m.id, dirHandle: m.handle }, driver: driverRef.current, onProgress });
      }
      await refreshKbRows();
      const parts = [];
      if (stats.added) parts.push(tr(L, 'rs.kb.added', { n: stats.added }));
      if (stats.removed) parts.push(tr(L, 'rs.kb.removed', { n: stats.removed }));
      const shown = issues.slice(0, 3);
      for (const it of shown) parts.push(tr(L, 'rs.kb.skip', { name: it.name, reason: tr(L, reasonKey(it.code)) }));
      if (issues.length > shown.length) parts.push(tr(L, 'rs.kb.skipMore', { n: issues.length - shown.length }));
      setKbNotice(parts.join('；'));
    } catch (e) {
      setKbNotice(String((e && e.message) || e));
    } finally {
      setKbBusy(false);
    }
  }, [rootDir, projectId, refreshKbRows]);

  const mountsRef = useRef(mounts);
  mountsRef.current = mounts;

  useEffect(() => {
    (async () => {
      setMounts(await fs.loadKbMounts());
      await refreshKbRows();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 打开工作台/换项目时：载清单 + 同步一次知识库 + 重算产物
  useEffect(() => {
    if (!rootDir) return undefined;
    let alive = true;
    (async () => {
      await loadManifest();
      await syncKb();
      if (alive) await recomputeArtifacts();
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootDir, projectId]);

  // 单文件导入必须逐个隔离失败：一个加密 PDF 抛错不该吞掉同批其它文献，
  // 更不该跳过末尾的 refreshKbRows（那样已成功的也看不见——「导入没有用」的主诉之一）。
  // fileList 必须在函数第一行转成普通数组：input 的 FileList 会被 value='' 重置清空、
  // dataTransfer 在 drop 事件结束后进入禁用态——任何 await 之后再读都是空列表
  // （点选导入静默失败的根因就是它）
  const importFiles = useCallback(async (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return { ok: false };
    const root = typeof rootDir === 'function' ? rootDir() : rootDir;
    if (!root) return { ok: false };
    setKbBusy(true);
    let added = 0;
    const issues = [];
    try {
      if (!driverRef.current) driverRef.current = await openKbDriver();
      if (!projectId) {
        // 身份没落地时写入的行挂在错误的 key 下，之后永远看不见——如实让用户等一拍
        setKbNotice(tr(getLang(), 'rs.kb.waitingIdentity'));
        return { ok: false };
      }
      const litDir = await root.getDirectoryHandle('literature', { create: true });
      for (const f of files) {
        try {
          const r = await importKbFile({ dirHandle: litDir, projectId, file: f, driver: driverRef.current });
          if (r && r.ok) added++;
          else if (r && r.skip) issues.push({ name: f.name, code: r.skip });
        } catch (e) {
          issues.push({ name: f.name, code: 'crashed', msg: String((e && e.message) || e) });
        }
      }
      await refreshKbRows();
      const L = getLang();
      const parts = [];
      if (added) parts.push(tr(L, 'rs.kb.added', { n: added }));
      const shown = issues.slice(0, 3);
      for (const it of shown) parts.push(tr(L, 'rs.kb.skip', { name: it.name, reason: it.msg || tr(L, reasonKey(it.code)) }));
      if (issues.length > shown.length) parts.push(tr(L, 'rs.kb.skipMore', { n: issues.length - shown.length }));
      if (parts.length) setKbNotice(parts.join('；'));
      return { ok: true, added };
    } catch (e) {
      setKbNotice(tr(getLang(), 'rs.kb.fail', { msg: String((e && e.message) || e) }));
      return { ok: false };
    } finally { setKbBusy(false); }
  }, [rootDir, projectId, refreshKbRows]);

  const mountFolder = useCallback(async () => {
    const handle = await fs.pickKbDirectory();
    if (!handle) return false;
    const m = { id: 'km-' + Date.now().toString(36), name: handle.name, handle, addedAt: Date.now() };
    const next = [...mountsRef.current, m];
    setMounts(next);
    await fs.saveKbMounts(next);
    await syncKb();
    return true;
  }, [syncKb]);

  const unmountFolder = useCallback(async (id) => {
    const next = mountsRef.current.filter(m => m.id !== id);
    setMounts(next);
    await fs.saveKbMounts(next);
    await syncKb();
  }, [syncKb]);

  const relitMounts = useCallback(async () => {
    let ok = 0;
    for (const m of mountsRef.current) {
      try {
        if (await fs.requestPermission(m.handle, 'read') === 'granted') ok++;
      } catch (e) { /* 用户拒绝 */ }
    }
    if (ok) await syncKb();
    return ok;
  }, [syncKb]);

  const removeKbRow = useCallback(async (id) => {
    if (!driverRef.current) driverRef.current = await openKbDriver();
    await removeKbDoc(id, driverRef.current);
    await refreshKbRows();
  }, [refreshKbRows]);

  const kbSearch = useCallback((query, k) => searchKb(kbRowsRef.current, query, k), []);

  const kbRead = useCallback((doc, chunk, around) => {
    const rows = kbRowsRef.current;
    let row = rows.find(r => r.id === doc);
    if (!row) {
      const byName = rows.filter(r => r.name === doc || r.id.endsWith(':' + doc));
      if (byName.length === 1) row = byName[0];
    }
    if (!row) return null;
    const chunks = row.chunks || [];
    let idx = typeof chunk === 'number' ? chunk : -1;
    if (idx < 0) {
      // 没给块号：取第一个含文本的块（bib 类只有一两块，正文类退化为开头）
      idx = chunks.findIndex(c => c && c.text);
      if (idx < 0) idx = 0;
    }
    if (!chunks[idx]) return null;
    const lo = around ? Math.max(0, idx - 1) : idx;
    const hi = around ? Math.min(chunks.length - 1, idx + 1) : idx;
    const parts = [];
    for (let i = lo; i <= hi; i++) {
      const c = chunks[i];
      if (!c || !c.text) continue;
      const loc = c.loc || (c.page ? 'p.' + c.page : '#' + (i + 1));
      parts.push((i !== idx ? '[来源: ' + row.name + ' · ' + loc + '（相邻块）]\n' : '') + c.text);
    }
    return { name: row.name, loc: chunks[idx].loc || (chunks[idx].page ? 'p.' + chunks[idx].page : '#' + (idx + 1)), text: parts.join('\n\n') };
  }, []);

  /* ---- 简报（渐进式披露：只有元数据） ---- */

  const buildStudioBrief = useCallback(() => {
    const L = getLang();
    const lines = [tr(L, 'rs.briefHeader')];
    const rows = kbRowsRef.current;
    const chunks = rows.reduce((a, r) => a + (r.chunks || []).length, 0);
    lines.push(rows.length
      ? tr(L, 'rs.briefKb', { docs: rows.length, chunks, types: kbTypeSummary(rows, tr) })
      : tr(L, 'rs.briefKbEmpty'));
    // 研究产物元数据：folderIndex 的 research/draft 子集（路径 + 行数），不带正文
    const fi = (deps.folderIndexRef && deps.folderIndexRef.current) || {};
    const files = [...(fi.texFiles || []), ...(fi.bibFiles || []), ...(fi.textFiles || [])]
      .filter(f => f && (f.path.startsWith('research/') || f.path.startsWith('draft/')));
    lines.push(tr(L, 'rs.briefFiles'));
    if (!files.length) lines.push(tr(L, 'rs.briefNoFiles'));
    else for (const f of files.slice(0, 24)) {
      const n = typeof f.source === 'string' ? f.source.split('\n').length : '?';
      lines.push(tr(L, 'rs.briefFileLine', { path: f.path, lines: n }));
    }
    const g = gatesRef.current;
    const kind = k => g.filter(x => x.kind === k).length;
    lines.push(tr(L, 'rs.briefGates', { n: g.length, a: kind('structure'), b: kind('orphan'), c: kind('number') }));
    const m = manifestRef.current;
    const done = Object.entries(m.stages || {}).filter(([, s]) => s === 'done').map(([id]) => id);
    lines.push(done.length
      ? tr(L, 'rs.briefStage', { stage: done.join(', ') })
      : tr(L, 'rs.briefStageIdle'));
    lines.push(tr(L, 'rs.briefHint'));
    return lines.join('\n');
  }, [deps.folderIndexRef]);

  const gatesRef = useRef(gates);
  gatesRef.current = gates;

  /* ---- 编译 draft/main.tex（工作台自己的入口，绕开与活动标签绑定的 useCompile） ---- */

  const compileDraft = useCallback(async () => {
    const root = typeof rootDir === 'function' ? rootDir() : rootDir;
    if (!root) return { ok: false, errors: [{ line: null, msg: 'no folder' }] };
    let draftDir, mainHandle, source;
    try {
      draftDir = await root.getDirectoryHandle('draft');
      mainHandle = await draftDir.getFileHandle('main.tex');
      source = await fs.readFileText(mainHandle);
    } catch (e) {
      return { ok: false, errors: [{ line: null, msg: tr(getLang(), 'rs.compile.noDraft') }] };
    }
    const entry = { name: 'main.tex', handle: mainHandle, parentDir: draftDir };
    for (let attempt = 0; attempt < 2; attempt++) {
      let files;
      try { files = await collectCompileFiles(entry, tabsRef.current || [], null); } catch (e) {
        return { ok: false, errors: [{ line: null, msg: String((e && e.message) || e) }] };
      }
      const r = await compileXeLaTeX(source, files);
      if (r.error === 'busy') { await new Promise(res => setTimeout(res, 1500)); continue; }
      // 页数引擎不单独给：日志里「Output written on main.pdf (N pages」是唯一出处
      const pages = ((r.log || '').match(/\((\d+)\s+pages?/) || [])[1] || null;
      if (r.ok) return { ok: true, pages, log: r.log || '' };
      const errors = r.errors || [];
      const kinds = classifyErrors(errors);
      return { ok: false, errors, kinds, logTail: (r.log || '').split('\n').slice(-30).join('\n') };
    }
    return { ok: false, errors: [{ line: null, msg: 'engine busy' }] };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootDir, tabsRef]);

  function classifyErrors(errors) {
    const text = errors.map(e => e.msg || '').join('\n');
    const kinds = [];
    if (/undefined control sequence|undefined environment|missing |extra |runaway/i.test(text)) kinds.push(tr(getLang(), 'rs.compile.errSyntax'));
    if (/citation .* undefined|reference .* undefined|no file .*\.bbl|label\(s\) may have changed/i.test(text)) kinds.push(tr(getLang(), 'rs.compile.errRef'));
    if (/file .* not found|not loadable|\.sty|\.cls/i.test(text)) kinds.push(tr(getLang(), 'rs.compile.errPkg'));
    return kinds.join(' · ');
  }

  /* ---- studio 执行器 + agentEnv（ChatPanel 用） ---- */

  const studioExecute = useMemo(() => {
    const base = agentEnv ? agentEnv.execute : null;
    const settings = loadStudioSettings();
    return makeStudioExecutor({
      base: base || (async () => ({ ok: false, result: 'no base', code: 'unknown_tool' })),
      kb: { rows: () => kbRowsRef.current, search: kbSearch, read: kbRead },
      lit: (source, query, limit, signal) => searchLiterature(
        LIT_SOURCES.includes(source) ? source : 'openalex', query, { signal, limit }),
      web: (query, limit, signal) => (settings.webSearch && settings.webSearch.apiKey)
        ? webSearch(settings.webSearch, query, { signal, limit })
        : Promise.resolve(null),
      compile: compileDraft,
      saveFile: writeByPath,
      signal: () => (runCtlRef.current && runCtlRef.current.signal) || null,
    });
  }, [agentEnv, kbSearch, kbRead, compileDraft, writeByPath]);

  const MODE_PROMPT = { idea: 'rs.systemIdea', experiment: 'rs.systemExperiment', write: 'rs.systemWrite' };

  const buildStudioAgentEnv = useCallback((mode) => {
    if (!agentEnv) return null;
    const L = getLang();
    return {
      ...agentEnv,
      execute: studioExecute,
      systemPrompt: () => tr(L, MODE_PROMPT[mode] || 'rs.systemWrite', { lang: L === 'zh' ? '中文' : 'English' }),
      docHeader: tr(L, 'rs.briefHeader'),
      buildBrief: buildStudioBrief,
    };
  }, [agentEnv, studioExecute, buildStudioBrief]);

  /* ---- 流水线 ---- */

  const pushActivity = useCallback((stage, list) => {
    if (!list || !list.length) return;
    const last = list[list.length - 1];
    if (last && last.kind === 'tool-result') {
      setActivity(a => [...a.slice(-14), { stage, tool: last.tool, ok: last.ok, at: Date.now() }]);
    }
  }, []);

  const runStageList = useCallback(async (ids, spec, auto) => {
    if (!agentEnv) return;
    const ac = new AbortController();
    runCtlRef.current = ac;
    busyDeepRef.current++;
    onChatBusy && onChatBusy(true);
    setPipeline({ running: true, checkpoint: false, failed: null });
    try {
      const r = await runPipeline({
        ids,
        channel: deps.channelRef ? deps.channelRef.current : null,
        execute: studioExecute,
        readFile: readByPath,
        brief: buildStudioBrief(),
        spec,
        approval: (agentCfgRef.current && agentCfgRef.current.approval) || 'auto',
        maxSteps: agentCfgRef.current && agentCfgRef.current.maxSteps,
        keepResults: agentCfgRef.current && agentCfgRef.current.keepResults,
        signal: ac.signal,
        onStage: async (id, status) => {
          setStageState(s => ({ ...s, [id]: status }));
          const m = manifestRef.current;
          await saveManifest({ stages: { ...m.stages, [id]: status === 'done' ? 'done' : status === 'running' ? 'running' : status === 'failed' ? 'failed' : m.stages[id] } });
          if (status === 'done') scheduleGates();
        },
        onMessage: pushActivity,
      });
      if (r.aborted) {
        setPipeline({ running: false, checkpoint: false, failed: null });
      } else if (r.failed) {
        setPipeline({ running: false, checkpoint: false, failed: r.failed });
      } else if (!auto && ids[0] === 'outline' && ids.length === 1) {
        setPipeline({ running: false, checkpoint: true, failed: null });
      } else {
        setPipeline({ running: false, checkpoint: false, failed: null });
      }
      await recomputeArtifacts();
      return r;
    } finally {
      runCtlRef.current = null;
      busyDeepRef.current--;
      onChatBusy && onChatBusy(false);
    }
  }, [agentEnv, studioExecute, readByPath, buildStudioBrief, saveManifest, pushActivity, recomputeArtifacts, agentCfgRef, onChatBusy, deps.channelRef]);

  const startPipeline = useCallback(async (spec, auto) => {
    await saveManifest({ ...spec, stages: defaultStages() });
    setStageState({});
    setActivity([]);
    const ids = auto ? ['outline', 'lit', 'figs', 'write', 'refine', 'compile'] : ['outline'];
    return runStageList(ids, spec, auto);
  }, [saveManifest, runStageList]);

  const continuePipeline = useCallback(async () => {
    const m = manifestRef.current;
    setPipeline(p => ({ ...p, checkpoint: false }));
    return runStageList(['lit', 'figs', 'write', 'refine', 'compile'], m, true);
  }, [runStageList]);

  const retryStage = useCallback(async (id) => {
    return runStageList([id], manifestRef.current, true);
  }, [runStageList]);

  const stopPipeline = useCallback(() => {
    if (runCtlRef.current) runCtlRef.current.abort();
  }, []);

  return {
    kbRows, kbBusy, kbNotice, mounts, kbSearch, kbRead,
    importFiles, mountFolder, unmountFolder, relitMounts, removeKbRow, syncKb,
    manifest, loadManifest, saveManifest,
    gates, annotations, reviews, recomputeArtifacts,
    compileDraft,
    buildStudioAgentEnv, buildStudioBrief, studioExecute,
    pipeline, stageState, activity, startPipeline, continuePipeline, retryStage, stopPipeline,
    readByPath, writeByPath,
  };
}

function defaultStages() {
  const s = {};
  for (const id of ['outline', 'lit', 'figs', 'write', 'refine', 'compile']) s[id] = 'idle';
  return s;
}
