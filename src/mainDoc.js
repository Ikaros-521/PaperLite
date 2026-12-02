/* PaperLite · 主文档（编译入口）解析
 *
 * 多文件项目（\input / \include 拆章）里，编译入口应是带 \documentclass 的主文件，
 * 而不是当前正在编辑的子文件——否则在子文件标签上编译会当成独立文档直接报错。
 *
 * 解析顺序：用户固定（设置里选过）> 当前标签（本身就是主文档）> 打开标签探测
 * > 文件夹扫描。纯逻辑、无 React/DOM 依赖，Node 可直接单测；
 * 持久化走 localStorage，按项目 UUID 隔离（同名文件夹也不会串设置）。
 */

const LS_KEY = 'paperlite.maindoc.v1';

export function loadMainDocSetting() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch (e) { return {}; }
}

/** path 为空/删除键 = 恢复「自动」；存不进去就当没固定过，不报错 */
export function saveMainDocSetting(folderKey, path) {
  const all = loadMainDocSetting();
  if (!path) delete all[folderKey];
  else all[folderKey] = path;
  try { localStorage.setItem(LS_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
}

/** 项目身份从「文件夹名」升级为 UUID 时，把旧的 pin 搬到新键。
 *  目标键已有值时以目标为准，旧键只删不覆盖；迁移失败就保留旧键，下次打开再试。 */
export function migrateMainDocKey(fromName, toId) {
  const from = String(fromName || '');
  const to = String(toId || '');
  if (!from || !to || from === to) return false;
  const all = loadMainDocSetting();
  if (!Object.prototype.hasOwnProperty.call(all, from)) return false;
  if (all[to] === undefined) all[to] = all[from];
  delete all[from];
  try { localStorage.setItem(LS_KEY, JSON.stringify(all)); return true; }
  catch (e) { return false; }
}

/**
 * 改名同步：pin 存的是 path，是唯一没跟着改名走的存储。
 * 不迁移的话，改名后 pin 静默失效（回退自动检测）；更糟的是旧路径日后被新文件占用时，
 * 编译根会静默切到那个新文件上。文件夹改名要整棵子树换前缀。
 * @returns {boolean} 是否真的改动了（没动就别惊动 React 状态）
 */
export function renameMainDocEntry(from, to) {
  const clean = (p) => String(p || '').replace(/^\.?\//, '').replace(/\/+/g, '/');
  const a = clean(from), b = clean(to);
  if (!a || !b || a === b) return false;
  const all = loadMainDocSetting();
  let changed = false;
  for (const [folderKey, path] of Object.entries(all)) {
    const p = clean(path);
    if (p === a) { all[folderKey] = b; changed = true; }
    else if (p.startsWith(a + '/')) { all[folderKey] = b + p.slice(a.length); changed = true; }
  }
  if (!changed) return false;
  try { localStorage.setItem(LS_KEY, JSON.stringify(all)); } catch (e) { return false; }
  return true;
}

/**
 * 删除同步：文件树里删掉的文件/文件夹可能是 pin 的目标（或整棵包含它）。
 * 不清掉的话旧路径留在 localStorage 里，日后同路径出现新文件时 pin 会静默指过去。
 * @returns {boolean} 是否真的改动了
 */
export function deleteMainDocEntry(path, isDir = false) {
  const clean = (p) => String(p || '').replace(/^\.?\//, '').replace(/\/+/g, '/');
  const a = clean(path);
  if (!a) return false;
  const hit = (p) => p === a || (isDir && p.startsWith(a + '/'));
  const all = loadMainDocSetting();
  let changed = false;
  for (const [folderKey, pinned] of Object.entries(all)) {
    if (hit(clean(pinned))) { delete all[folderKey]; changed = true; }
  }
  if (!changed) return false;
  try { localStorage.setItem(LS_KEY, JSON.stringify(all)); } catch (e) { return false; }
  return true;
}

// 探测前先抹注释，避免示例代码 / 被注释掉的导言区被误判成主文档
import { stripTexComments } from './texComments.js';

export function hasDocumentclass(text) {
  const src = stripTexComments(text);
  return /\\documentclass/.test(src);
}

/**
 * 解析编译入口。
 * @param pinned   用户在设置里固定的 path（相对根目录、统一斜杠；无则 null）
 * @param activePath 当前标签的 path（无文件夹时退化为标签名）
 * @param candidates [{ path, name, source, open, isMain, draft }]
 *   - 打开的 tex 标签：source = 当前编辑内容（未保存的修改也参与编译），open = true
 *   - 磁盘扫描的 .tex：source = 磁盘文本，open = false，isMain = 扫描时探测过 \documentclass
 *   - draft：未落盘的浏览器草稿（不属于当前文件夹），只在没有别的入口时才参选
 * 同一 path 同时打开又在磁盘上时，调用方应让 open 版本排在前面（编辑内容优先）。
 * @returns {path, source, open, via} | null；via ∈ active|pinned|open-guess|scan|active-fallback
 */
export function resolveMainDoc({ pinned, activePath, candidates }) {
  const list = (candidates || []).filter(c => c && c.path);
  const active = list.filter(c => c.path === activePath)[0];
  // 选中的文件本身就是完整文档（带 \documentclass）：直接编译它。
  // 这条排在固定设置之前——用户明确选中了某个可独立编译的文件，结果却编译了
  // 设置里固定的另一个文件（通常还正是另一个打开着的标签），看起来就像
  // 「编译的是别的标签页」。固定设置只在子文件/样式文件标签上决定入口。
  if (active && hasDocumentclass(active.source)) return { path: active.path, source: active.source, open: active.open, via: 'active' };
  if (pinned) {
    const hit = list.filter(c => c.path === pinned)[0]
      || list.filter(c => c.name === pinned)[0];
    if (hit) return { path: hit.path, source: hit.source, open: hit.open, via: 'pinned' };
    // 固定的文件被删/改名：退回自动，不把过期设置硬塞给编译
  }
  // main/paper/root.tex 是常见主文件命名，比「第一个探测到的」更可信；
  // 草稿不是当前项目的文件，有项目内的候选时不该抢编译入口
  const projectTabs = list.filter(c => c.open && !c.draft);
  const guess = projectTabs.filter(c => hasDocumentclass(c.source) && /^(main|paper|root)\.tex$/i.test(c.name))[0]
    || projectTabs.filter(c => hasDocumentclass(c.source))[0];
  if (guess) return { path: guess.path, source: guess.source, open: guess.open, via: 'open-guess' };
  const disk = list.filter(c => !c.open && c.isMain)[0];
  if (disk) return { path: disk.path, source: disk.source, open: false, via: 'scan' };
  // 纯标签模式（没有文件夹）里草稿才是唯一的候选
  const draftGuess = list.filter(c => c.open && c.draft && hasDocumentclass(c.source))[0];
  if (draftGuess) return { path: draftGuess.path, source: draftGuess.source, open: true, via: 'open-guess' };
  // 没找到任何 \documentclass：保持旧行为（编译当前标签），让引擎自己报错
  if (active) return { path: active.path, source: active.source, open: active.open, via: 'active-fallback' };
  return null;
}
