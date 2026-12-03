/* PaperLite · 本地文件夹访问（File System Access API）
 * Chrome/Edge 支持；读写权限、目录遍历、增删改、根句柄 IndexedDB 持久化。
 */
import { t } from './i18n.js';

export function supported() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export async function pickDirectory() {
  if (!supported()) throw new Error(t('fs.noSupport'));
  const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
  // 不要再无条件调 requestPermission：它要求「瞬时用户激活」，而用户点「选择文件夹」
  // 那一下激活已经被 showDirectoryPicker 的系统对话框消耗掉了。Chrome 对此宽松，Edge
  // 更严格（企业策略下尤甚），多出来的这一调会抛 NotAllowedError / 返回 prompt——
  // 用户明明授权成功了，却被「未授予读写权限」顶回去，或者干脆没反应。
  // showDirectoryPicker({mode:'readwrite'}) 获批本身就是读写授权；只有查询结果确实
  // 不是 granted 时才补一次请求（那是真的没授权）。
  const perm = await queryPermission(handle, 'readwrite');
  if (perm !== 'granted') {
    const asked = await requestPermission(handle, 'readwrite');
    if (asked !== 'granted') throw new Error(t('fs.noPerm'));
  }
  return handle;
}

export async function queryPermission(handle, mode) {
  try { return await handle.queryPermission({ mode: mode || 'readwrite' }); } catch (e) { return 'denied'; }
}
export async function requestPermission(handle, mode) {
  try { return await handle.requestPermission({ mode: mode || 'readwrite' }); } catch (e) { return 'denied'; }
}

const JUNK = new Set(['.git', 'node_modules', 'dist', '.vite', '__pycache__', '.vscode-cache']);

// 列出目录条目（文件夹优先，按名称排序；跳过构建产物/缓存目录）
export async function listDir(dirHandle) {
  const out = [];
  for await (const [name, handle] of dirHandle.entries()) {
    if (JUNK.has(name)) continue;
    out.push({ name, kind: handle.kind, handle });
  }
  out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'zh') : a.kind === 'directory' ? -1 : 1));
  return out;
}

export async function readFileText(fileHandle, maxBytes) {
  const file = await fileHandle.getFile();
  if (file.size > (maxBytes || 2 * 1024 * 1024)) throw new Error(t('fs.tooLarge', { size: (file.size / 1048576).toFixed(1) }));
  const text = await file.text();
  if (text.includes('\u0000')) throw new Error(t('fs.binary'));
  return text;
}

/** 磁盘指纹（lastModified + size）：保存前比对它，才知道文件在外部被改过。
 *  拿不到就返回 null——权限掉线或测试夹具没有 getFile，此时不该拦下用户的保存。 */
export async function diskStamp(fileHandle) {
  try {
    const f = await fileHandle.getFile();
    return { m: f.lastModified, s: f.size };
  } catch (e) { return null; }
}

export async function writeFileText(fileHandle, text) {
  const w = await fileHandle.createWritable();
  try {
    await w.write(text);
    await w.close();
  } catch (e) {
    // 写失败（配额满/磁盘错/权限掉）必须 abort：不 abort 会留下交换文件，
    // Chrome 里表现为文件被占住、下次写入更慢
    try { await w.abort(); } catch (e2) { /* abort 本身失败不掩盖原始错误 */ }
    throw e;
  }
}

/** 写二进制（图片/附件）。与 writeFileText 同一套收尾：失败必须 abort 掉 writable，
 *  否则留着交换文件与句柄锁，下一次同名写入更慢甚至直接失败 */
export async function writeBlob(fileHandle, blob) {
  const w = await fileHandle.createWritable();
  try {
    await w.write(blob);
    await w.close();
  } catch (e) {
    try { await w.abort(); } catch (e2) { /* 同上 */ }
    throw e;
  }
}

export async function createFile(dirHandle, name) {
  return dirHandle.getFileHandle(name, { create: true });
}
export async function createDirectory(dirHandle, name) {
  return dirHandle.getDirectoryHandle(name, { create: true });
}
export async function removeEntry(dirHandle, name, recursive) {
  await dirHandle.removeEntry(name, { recursive: !!recursive });
}
// 重命名：Chrome 支持 handle.move(newName)
export function canRename(handle) {
  return typeof handle.move === 'function';
}
/**
 * 重命名，并返回「改名后」的句柄。
 * move 之后旧句柄在 Chrome 里仍指向同一文件，但文件树刷新后按新名字拿到的是另一份包装对象，
 * 而已打开标签的去重与保存都认句柄身份；这里按新名字重新取一次，标签才能和树里的条目对上。
 * 取不到（父目录句柄刚失效、实现不同）就退回旧句柄——盘已经改成功了，不该据此判定改名失败。
 */
export async function renameEntry(handle, newName, parentDir) {
  if (!canRename(handle)) throw new Error(t('fs.noRename'));
  await handle.move(newName);
  if (!parentDir) return handle;
  try {
    return handle.kind === 'directory'
      ? await parentDir.getDirectoryHandle(newName)
      : await parentDir.getFileHandle(newName);
  } catch (e) { return handle; }
}

export function fileBlobUrl(fileHandle) {
  return fileHandle.getFile().then(f => URL.createObjectURL(f));
}

/* ---- 根句柄持久化（IndexedDB）---- */
const DB = 'paperlite-fs';
const STORE = 'handles';
const PROJECTS = 'projects';
const DB_VERSION = 2;

function idb() {
  return new Promise((resolve, reject) => {
    // 两种环境会在 open 这一步就同步抛 SecurityError：InPrivate/隐私模式、企业策略禁掉
    // 了 IndexedDB。不包起来的话异常留在 Promise 执行器里还能变成 rejection，但外层
    // 拿不到统一的错误口径；这里收口，和 workspace/idb.js 保持一致
    let req;
    try { req = indexedDB.open(DB, DB_VERSION); } catch (e) { reject(e); return; }
    // onblocked 不是失败：只是「有旧版本连接还开着，升级在等它关」。请求仍然挂着，
    // 对方一关就会继续 onsuccess。以前在这里直接 reject，等于把一次能成功的打开判成
    // 失败；而 dbPromise 归 null 后下一次调用会再发一个 open，两个待升级请求互相卡死。
    // 正确做法是继续等，只给一个兜底超时——旧标签页一直不关时不能让调用方永远挂着
    let timer = 0;
    req.onblocked = () => {
      timer = setTimeout(() => reject(new Error('indexedDB blocked: another tab holds an older version')), IDB_BLOCKED_TIMEOUT_MS);
    };
    const done = () => { clearTimeout(timer); };
    req.onupgradeneeded = () => {
      const db = req.result;
      // 1 → 2：新增文件夹身份表。句柄按 id 存，打开目录时用 isSameEntry 找回来，
      // 这样两个同名文件夹不会共用聊天/历史/主文档设置。
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(PROJECTS)) db.createObjectStore(PROJECTS, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      done();
      // 别的标签页以后要升级版本时主动让路：不处理 versionchange，对方会被 blocked 卡住
      req.result.onversionchange = () => { req.result.close(); dropDb(req.result); };
      resolve(req.result);
    };
    req.onerror = () => { done(); reject(req.error || new Error('indexedDB open failed')); };
  });
}
// 连接复用：每次调用都 open 且从不 close，频繁切换目录会累积打开的 IDB 连接
// （Safari/旧内核有并发 open 上限，超了会 onerror → 根句柄「存不上」）
const IDB_BLOCKED_TIMEOUT_MS = 4000;
let dbPromise = null;
// 只在「缓存的正是这条连接」时清缓存，避免一条迟到的 versionchange 误清掉后来重开的新连接
function dropDb(db) { if (dbPromise && dbPromise.db === db) dbPromise = null; }
function idbOnce() {
  if (!dbPromise) {
    const p = idb().catch(e => { if (dbPromise === p) dbPromise = null; throw e; });
    // 把实际打开的连接挂到 promise 上供 dropDb 比对（versionchange 只会在连接建立后触发，
    // 那时这里的 then 早已执行）
    p.then(db => { p.db = db; }, () => {});
    dbPromise = p;
  }
  return dbPromise;
}
async function tx(mode, fn, store = STORE) {
  const db = await idbOnce();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// 同一个目录可能被 StrictMode / 双击同时 ensure 两次：串行化读-判-写，
// 否则两次都查不到旧记录，会给同一个文件夹分配两个 UUID，下次启动随机认回其中一个。
let projectIdTail = Promise.resolve();
export function ensureProjectId(handle) {
  const run = projectIdTail.then(() => ensureProjectIdNow(handle));
  projectIdTail = run.catch(() => {});
  return run;
}

/** 文件夹的持久身份：首次见到就分配 UUID，之后靠 isSameEntry 认回同一个目录。
 *  不能用名字：同名文件夹会串聊天/历史/主文档 pin；句柄跨会话会换包装对象，
 *  也不能拿对象身份当键。isSameEntry 是 File System Access 提供的稳定比较。 */
async function ensureProjectIdNow(handle) {
  const name = String((handle && handle.name) || '');
  if (!handle || !name) return '';
  if (typeof handle.isSameEntry !== 'function') return 'name:' + name;
  try {
    const rows = await tx('readonly', s => s.getAll(), PROJECTS);
    for (const row of rows || []) {
      if (!row || !row.id || !row.handle || typeof row.handle.isSameEntry !== 'function') continue;
      try { if (await row.handle.isSameEntry(handle)) return row.id; } catch (e) { /* 句柄已失效，继续找 */ }
    }
    const id = 'p-' + (globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)));
    await tx('readwrite', s => s.put({ id, handle, name, updatedAt: Date.now() }), PROJECTS);
    return id;
  } catch (e) {
    // 隐私模式/旧内核拿不到 IDB：退回名称键，至少本会话的聊天与历史可用
    return 'name:' + name;
  }
}

/** 恢复上次授权的目录时，一次把句柄与项目身份取回来 */
export async function loadRootProject() {
  const handle = await loadRootHandle();
  if (!handle) return null;
  return { handle, projectId: await ensureProjectId(handle) };
}
export async function saveRootHandle(handle) {
  try { await tx('readwrite', s => s.put(handle, 'root')); } catch (e) { /* 忽略持久化失败 */ }
}
export async function loadRootHandle() {
  try { return await tx('readonly', s => s.get('root')); } catch (e) { return null; }
}
export async function clearRootHandle() {
  try { await tx('readwrite', s => s.delete('root')); } catch (e) { /* ignore */ }
}

/* ---- 研究工作台：知识库挂载文件夹（handles 库复用，键区分） ---- */

/** 挂载只要读权限：文献夹是素材不是工程，误写 literature 之外的东西没有意义 */
export async function pickKbDirectory() {
  if (!supported()) return null;
  try { return await window.showDirectoryPicker({ mode: 'read' }); } catch (e) { return null; }
}

export async function saveKbMounts(mounts) {
  try { await tx('readwrite', s => s.put(mounts, 'kb-mounts')); } catch (e) { /* 存不下本会话仍可用 */ }
}

export async function loadKbMounts() {
  try {
    const v = await tx('readonly', s => s.get('kb-mounts'));
    return Array.isArray(v) ? v.filter(m => m && m.handle) : [];
  } catch (e) { return []; }
}
