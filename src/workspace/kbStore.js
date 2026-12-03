/* PaperLite · 研究工作台知识库索引库（IndexedDB paperlite-kb）
 *
 * 行 = 一份文献文档：{id, name, path, type, size, mtime, numPages, chunks[]}。
 * id 口径：项目 literature/ 下 `lit:<projectId>:<相对路径>`；挂载文件夹
 * `m:<mountId>:<相对路径>`。项目行跟着项目走，挂载行全局共享（同一批文献
 * 不必每篇论文重新抽一遍 PDF）。
 *
 * 为什么不用主库 paperlite：那里只放对话/任务（写入频繁、按 updatedAt 淘汰），
 * 文献块是大而稳定的静态数据，放一起会互相挤兑配额；单独一个库、单独的
 * openDbAt 调用，两边的 schema 演进互不牵连。
 *
 * 抽取是增量口径（size+mtime 没变就跳过），且与磁盘对账——文件删了行也删，
 * 避免「文献夹里已经没有这篇了，agent 还能检索到它」的幽灵引用。
 * PDF 抽取走动态 import（kbPdf 顶层有 Vite 的 ?url 导入，Node 单测碰不到，
 * 也碰不到——测试只喂 md/bib，PDF 分支不执行）。
 */
import { openDbAt } from './idb.js';
import { makeIdbDriver } from './idb.js';
import { buildIndex, search as indexSearch } from './kbIndex.js';
import { pdfPagesToChunks, markdownToChunks, texToChunks, plainToChunks } from './kbExtract.js';
import { parseBib, entrySearchText } from './bibParse.js';
import { stripTexComments } from '../texComments.js';

export const KB_DB_NAME = 'paperlite-kb';
export const KB_DB_VERSION = 1;
export const KB_STORE = 'docs';
export const KB_DOC_MAX = 300;
const KB_PDF_MAX_BYTES = 50 * 1024 * 1024;
const KB_TEXT_MAX_BYTES = 2 * 1024 * 1024;
export const KB_TYPES = { pdf: '.pdf', bib: '.bib', md: '.md', txt: '.txt', tex: '.tex' };
const WALK_DEPTH_MAX = 2;

let driverPromise = null;
/** 浏览器侧单例；测试直接传 driver，不走这里 */
export function openKbDriver() {
  if (!driverPromise) {
    driverPromise = openDbAt(globalThis.indexedDB, KB_DB_NAME, KB_DB_VERSION, [KB_STORE])
      .then(db => makeIdbDriver(db));
  }
  return driverPromise;
}
export function resetKbDriverForTest() { driverPromise = null; }

const typeOf = name => {
  const n = String(name || '').toLowerCase();
  if (n.endsWith('.pdf')) return 'pdf';
  if (n.endsWith('.bib')) return 'bib';
  if (n.endsWith('.md') || n.endsWith('.markdown')) return 'md';
  if (n.endsWith('.txt')) return 'txt';
  if (n.endsWith('.tex')) return 'tex';
  return '';
};

const yieldToUi = () => new Promise(r => setTimeout(r, 0));

/* ---- 文本 → 块 ---- */

export function extractTextChunks(type, text) {
  if (type === 'bib') {
    // .bib 按条目切块：一条文献一个可检索单元，[来源] 粒度天然正确
    return parseBib(text).map(e => ({
      text: entrySearchText(e),
      heading: fieldTitle(e),
      page: undefined,
      loc: '@' + e.key,
      bibKey: e.key,
    })).filter(c => c.text);
  }
  if (type === 'md') return markdownToChunks(text);
  if (type === 'tex') {
    const chunks = texToChunks(text);
    return chunks.length ? chunks : plainToChunks(stripTexComments(text));
  }
  return plainToChunks(text);
}

function fieldTitle(entry) {
  const t = entry.fields && entry.fields.title;
  return t ? String(t).replace(/[{}]/g, '').trim() : '';
}

/* ---- 单文档建行 ---- */

/** @returns row | {skip: reason} | null（不支持类型） */
export async function buildDocRow({ id, name, path, type, size, mtime, handle, file, extractPdf }) {
  // file（已有 File 对象，拖拽导入）优先；否则从句柄取——「先取 blob 再读」，
  // 写成 (file || handle.getFile()).text() 会在空 file 分支对 Promise 取 .text()
  const blob = file || await handle.getFile();
  if (type === 'pdf') {
    if (size > KB_PDF_MAX_BYTES) return { skip: 'too_large' };
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const pdf = extractPdf || (await import('./kbPdf.js')).extractPdfPages;
    const { pages, numPages, truncated } = await pdf(bytes);
    const chunks = pdfPagesToChunks(pages);
    const hasText = chunks.some(c => c.text);
    return {
      id, updatedAt: Date.now(), name, path, type, size, mtime,
      numPages: numPages || pages.length, truncated: !!truncated,
      chunks: chunks.filter(c => c.text),
      textless: hasText ? 0 : chunks.filter(c => c.empty).length || 1,
    };
  }
  if (size > KB_TEXT_MAX_BYTES) return { skip: 'too_large' };
  const text = await blob.text();
  if (text.includes('\u0000')) return { skip: 'binary' };
  const chunks = extractTextChunks(type, text);
  if (!chunks.length) return { skip: 'empty' };
  return {
    id, updatedAt: Date.now(), name, path, type, size, mtime,
    numPages: undefined, chunks, textless: 0,
  };
}

/* ---- 目录遍历与对账 ---- */

async function walkFiles(dirHandle, { depth, prefix = '', onEach } = {}) {
  const out = [];
  if (depth > WALK_DEPTH_MAX) return out;
  for await (const [name, handle] of dirHandle.entries()) {
    if (name.startsWith('.')) continue;
    if (handle.kind === 'directory') {
      out.push(...await walkFiles(handle, { depth: depth + 1, prefix: prefix + name + '/' }));
    } else {
      const type = typeOf(name);
      if (!type) continue;
      const file = { name, path: prefix + name, type, handle };
      out.push(file);
      if (onEach) onEach(file);
    }
  }
  return out;
}

/**
 * 把一份文献清单同步进索引（增量 + 对账）。
 * @param params {{
 *   root: {kind:'project', projectId, dirHandle} | {kind:'mount', mountId, dirHandle},
 *   driver, signal, onProgress ({done,total,current,ok,skip,fail})}
 * @returns {added, updated, skipped, removed, failed}
 */
export async function syncKbSource({ root, driver, signal, onProgress, extractPdf }) {
  const stats = { added: 0, updated: 0, skipped: 0, removed: 0, failed: 0 };
  if (!driver || !root || !root.dirHandle) return stats;
  const prefix = root.kind === 'project' ? 'lit:' + root.projectId + ':' : 'm:' + root.mountId + ':';
  const files = await walkFiles(root.dirHandle, { depth: 1 });
  const wanted = new Map(files.map(f => [prefix + f.path, f]));
  // 对账：这个来源下、磁盘上已消失的行删掉
  const existing = (await driver.all(KB_STORE)).filter(r => r && r.id.startsWith(prefix));
  for (const row of existing) {
    if (!wanted.has(row.id)) {
      await driver.remove(KB_STORE, row.id);
      stats.removed++;
    }
  }
  // 文档数上限：现有总数 + 新增不得超
  let total = (await driver.count(KB_STORE)) - stats.removed;
  let done = 0;
  for (const [id, f] of wanted) {
    if (signal && signal.aborted) break;
    done++;
    if (onProgress) onProgress({ done, total: wanted.size, current: f.name });
    const prev = existing.find(r => r.id === id);
    let size = 0, mtime = 0;
    try {
      const st = await f.handle.getFile();
      size = st.size; mtime = st.lastModified;
    } catch (e) { stats.failed++; continue; }
    if (prev && prev.size === size && prev.mtime === mtime) { stats.skipped++; continue; }
    if (total >= KB_DOC_MAX) { stats.skipped++; if (onProgress) onProgress({ done, total: wanted.size, current: f.name, skip: 'limit' }); continue; }
    try {
      const row = await buildDocRow({ id, name: f.name, path: f.path, type: f.type, size, mtime, handle: f.handle, extractPdf });
      if (row && row.skip) { stats.skipped++; if (onProgress) onProgress({ done, total: wanted.size, current: f.name, skip: row.skip }); }
      else if (row) {
        await driver.put(KB_STORE, row);
        if (prev) stats.updated++; else { stats.added++; total++; }
      } else stats.skipped++;
    } catch (e) {
      stats.failed++;
      if (onProgress) onProgress({ done, total: wanted.size, current: f.name, fail: String((e && e.message) || e) });
    }
    await yieldToUi();
  }
  return stats;
}

/** 单文件导入（拖拽/选择器入口）：写入项目 literature/ 并建索引行 */
export async function importKbFile({ dirHandle, projectId, file, driver, extractPdf }) {
  const name = file.name;
  const type = typeOf(name);
  if (!type) return { skip: 'unsupported' };
  let handle;
  try { handle = await dirHandle.getFileHandle(name, { create: true }); } catch (e) { return { skip: 'io' }; }
  // 复制进 literature/（同名覆盖 = 幂等重导入），再从内容建行
  const writable = await handle.createWritable();
  await writable.write(file);
  await writable.close();
  // 行的 size/mtime 必须取「落盘后」的 stat：拿原 File 的 lastModified 存行，
  // 与磁盘上的新 mtime 对不上，下一次同步会把这份文献整份重抽一遍
  const written = await handle.getFile();
  const row = await buildDocRow({
    id: 'lit:' + projectId + ':' + name,
    name, path: name, type, size: written.size, mtime: written.lastModified,
    file: written, extractPdf,
  });
  if (!driver) return row && !row.skip ? { ok: true, row } : { skip: row && row.skip };
  if (row && !row.skip) {
    if ((await driver.count(KB_STORE)) >= KB_DOC_MAX) return { skip: 'limit' };
    await driver.put(KB_STORE, row);
  }
  return row && !row.skip ? { ok: true, row } : { skip: row && row.skip };
}

/* ---- 检索 ---- */

/** 项目可见的行 = 本项目 literature/ + 全部挂载行 */
export async function loadKbRows({ projectId, driver }) {
  if (!driver) return [];
  const all = (await driver.all(KB_STORE)).filter(Boolean);
  return all.filter(r => r.id.startsWith('lit:' + projectId + ':') || r.id.startsWith('m:'));
}

// 索引是纯内存的：同一批行重复 build 浪费，用「行数 + 块总数 + 最新 updatedAt」
// 做指纹缓存；任何导入/删除都会改变指纹
let indexMemo = { sig: '', index: null };
function indexSig(rows) {
  let chunks = 0, latest = 0;
  for (const r of rows) { chunks += (r.chunks || []).length; if (r.updatedAt > latest) latest = r.updatedAt; }
  return rows.length + ':' + chunks + ':' + latest;
}

export function buildKbIndex(rows) {
  const sig = indexSig(rows);
  if (indexMemo.sig === sig && indexMemo.index) return indexMemo.index;
  const chunks = [];
  for (const r of rows) {
    for (let i = 0; i < (r.chunks || []).length; i++) {
      const c = r.chunks[i];
      chunks.push({
        doc: r.id, docTitle: r.name, heading: c.heading || '',
        page: c.page, loc: c.loc || (c.page ? 'p.' + c.page : ''),
        chunk: i, text: c.text,
      });
    }
  }
  const index = buildIndex(chunks);
  indexMemo = { sig, index };
  return index;
}

/**
 * 知识库检索。@returns [{doc, docTitle, name, heading, page, loc, chunk, text, score}]
 */
export function searchKb(rows, query, k) {
  return indexSearch(buildKbIndex(rows), query, k).map(hit => ({
    ...hit.chunk,
    score: hit.score, raw: hit.raw,
  }));
}

export async function removeKbDoc(id, driver) {
  if (!driver) return false;
  return driver.remove(KB_STORE, id);
}

/** 简报用的类型摘要：'PDF 3 · BIB 2 · MD 5' */
export function kbTypeSummary(rows, tr) {
  const count = {};
  for (const r of rows) count[r.type] = (count[r.type] || 0) + 1;
  const label = { pdf: 'PDF', bib: 'BIB', md: 'MD', txt: 'TXT', tex: 'TEX' };
  return Object.keys(count).sort().map(t => (label[t] || t) + ' ' + count[t]).join(' · ');
}
