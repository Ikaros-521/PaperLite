/* 主文档（编译入口）解析测试：固定设置、自动探测、磁盘扫描回退 */
import { hasDocumentclass, resolveMainDoc, loadMainDocSetting, saveMainDocSetting, renameMainDocEntry, deleteMainDocEntry, migrateMainDocKey } from '../src/mainDoc.js';

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) pass++;
  else { fail++; console.error('  ✗ FAIL:', msg); }
}

console.log('== hasDocumentclass ==');
ok(hasDocumentclass('\\documentclass{article}\n\\begin{document}x\\end{document}'), '正常主文档');
ok(!hasDocumentclass('% \\documentclass{article}\n\\section{仅注释}'), '被注释掉的导言区不算');
ok(!hasDocumentclass('\\input{main}\n\\section{子文件}'), '子文件无 documentclass');
ok(hasDocumentclass('100\\% \\documentclass{article}'), '转义 % 后的 documentclass 仍可探测');

console.log('== resolveMainDoc ==');
const doc = (t) => ({ source: t });

// 1. 固定设置优先
let r = resolveMainDoc({
  pinned: 'paper/main.tex',
  activePath: 'paper/ch1.tex',
  candidates: [
    { path: 'paper/ch1.tex', name: 'ch1.tex', source: '\\section{one}', open: true },
    { path: 'paper/main.tex', name: 'main.tex', source: '\\documentclass{article}', open: false, isMain: true },
  ],
});
ok(r && r.path === 'paper/main.tex' && r.via === 'pinned', '固定设置命中');

// 2. 固定的文件不存在 → 退回自动
r = resolveMainDoc({
  pinned: 'gone.tex',
  activePath: 'a.tex',
  candidates: [{ path: 'a.tex', name: 'a.tex', source: '\\documentclass{article}', open: true }],
});
ok(r && r.path === 'a.tex' && r.via === 'active', '固定失效退回当前标签（本身是主文档）');

// 3. 当前标签是主文档 → active
r = resolveMainDoc({ pinned: null, activePath: 'm.tex', candidates: [{ path: 'm.tex', name: 'm.tex', source: '\\documentclass{ctexart}', open: true }, { path: 'ch.tex', name: 'ch.tex', source: '\\section', open: true }] });
ok(r && r.via === 'active', '当前标签即主文档');

// 4. 当前是子文件 + 打开的主文档标签 → open-guess
r = resolveMainDoc({
  pinned: null,
  activePath: 'ch1.tex',
  candidates: [
    { path: 'ch1.tex', name: 'ch1.tex', source: '\\section{sub}', open: true },
    { path: 'thesis.tex', name: 'thesis.tex', source: '\\documentclass{article}', open: true },
  ],
});
ok(r && r.path === 'thesis.tex' && r.via === 'open-guess', '探测打开标签里的主文档');

// 5. main.tex 命名优先于其他打开的主文档
r = resolveMainDoc({
  pinned: null,
  activePath: 'ch1.tex',
  candidates: [
    { path: 'ch1.tex', name: 'ch1.tex', source: '\\section{sub}', open: true },
    { path: 'other.tex', name: 'other.tex', source: '\\documentclass{article}', open: true },
    { path: 'main.tex', name: 'main.tex', source: '\\documentclass{article}', open: true },
  ],
});
ok(r && r.path === 'main.tex', 'main.tex 命名优先');

// 6. 没有打开的主文档 → 磁盘扫描
r = resolveMainDoc({
  pinned: null,
  activePath: 'ch1.tex',
  candidates: [
    { path: 'ch1.tex', name: 'ch1.tex', source: '\\section{sub}', open: true },
    { path: 'main.tex', name: 'main.tex', source: '\\documentclass{article}', open: false, isMain: true },
  ],
});
ok(r && r.path === 'main.tex' && r.via === 'scan' && r.open === false, '磁盘扫描回退，source 来自磁盘');

// 7. 完全没有 documentclass → 保持旧行为（编译当前标签）
r = resolveMainDoc({ pinned: null, activePath: 'ch1.tex', candidates: [{ path: 'ch1.tex', name: 'ch1.tex', source: '\\section{sub}', open: true }] });
ok(r && r.via === 'active-fallback', '无主文档时退回当前标签');

// 8. 空候选 → null
ok(resolveMainDoc({ pinned: null, activePath: 'x', candidates: [] }) === null, '空候选返回 null');

// 9. 打开的主文档内容应是编辑中的内容（未保存修改参与编译）
r = resolveMainDoc({
  pinned: 'main.tex',
  activePath: 'ch1.tex',
  candidates: [
    { path: 'ch1.tex', name: 'ch1.tex', source: '\\section{sub}', open: true },
    { path: 'main.tex', name: 'main.tex', source: '\\documentclass{article}%editing', open: true },
  ],
});
ok(r && r.source.includes('%editing'), '固定命中打开标签时取实时内容');

// 10. 选中的文件本身是完整文档 → 即使有固定设置也编译它（否则用户会觉得「编译了别的标签页」）
r = resolveMainDoc({
  pinned: 'template.tex',
  activePath: 'raw_draft.tex',
  candidates: [
    { path: 'raw_draft.tex', name: 'raw_draft.tex', source: '\\documentclass{article}', open: true },
    { path: 'template.tex', name: 'template.tex', source: '\\documentclass{article}', open: true },
  ],
});
ok(r && r.path === 'raw_draft.tex' && r.via === 'active', '选中的完整文档优先于固定设置');

// 11. 固定设置仍决定子文件标签的入口
r = resolveMainDoc({
  pinned: 'template.tex',
  activePath: 'ch1.tex',
  candidates: [
    { path: 'ch1.tex', name: 'ch1.tex', source: '\\section{sub}', open: true },
    { path: 'template.tex', name: 'template.tex', source: '\\documentclass{article}', open: true },
  ],
});
ok(r && r.path === 'template.tex' && r.via === 'pinned', '子文件标签仍按固定设置走');

// 12. 草稿不抢文件夹里的主文档（示例草稿默认带 \documentclass）
r = resolveMainDoc({
  pinned: null,
  activePath: 'refs.bib',
  candidates: [
    { path: 'refs.bib', name: 'refs.bib', source: '@article{x}', open: true },
    { path: '草稿.tex', name: '草稿.tex', source: '\\documentclass{article}', open: true, draft: true },
    { path: 'thesis.tex', name: 'thesis.tex', source: '\\documentclass{article}', open: false, isMain: true },
  ],
});
ok(r && r.path === 'thesis.tex' && r.via === 'scan', '草稿不抢文件夹里的主文档');

// 13. 纯标签模式（没有文件夹）里草稿仍是入口
r = resolveMainDoc({
  pinned: null,
  activePath: 'notes.tex',
  candidates: [
    { path: 'notes.tex', name: 'notes.tex', source: '\\section{x}', open: true },
    { path: 'draft.tex', name: 'draft.tex', source: '\\documentclass{article}', open: true, draft: true },
  ],
});
ok(r && r.path === 'draft.tex' && r.via === 'open-guess', '纯标签模式下草稿仍可作主文档');

console.log('== pin 改名迁移 ==');
const lsStore = new Map();
globalThis.localStorage = { getItem: k => (lsStore.has(k) ? lsStore.get(k) : null), setItem: (k, v) => lsStore.set(k, v) };
saveMainDocSetting('paper', 'chapters/intro.tex');
saveMainDocSetting('other', 'main.tex');
ok(renameMainDocEntry('chapters/intro.tex', 'chapters/intro-v2.tex') === true, '文件改名要迁移 pin');
ok(loadMainDocSetting().paper === 'chapters/intro-v2.tex', 'pin 跟着改名走: ' + loadMainDocSetting().paper);
ok(loadMainDocSetting().other === 'main.tex', '别的文件夹不受影响');
ok(renameMainDocEntry('chapters', 'secs') === true, '文件夹改名换整段前缀');
ok(loadMainDocSetting().paper === 'secs/intro-v2.tex', '前缀迁移: ' + loadMainDocSetting().paper);
ok(renameMainDocEntry('secs', 'secs') === false && renameMainDocEntry('', 'x') === false, '同名或空路径不动存储');
ok(renameMainDocEntry('gone', 'x') === false, '没命中就别惊动 React 状态');

console.log('== 项目身份迁移 ==');
lsStore.clear();
saveMainDocSetting('paper', 'main.tex');
ok(migrateMainDocKey('paper', 'p-123') === true, '按文件夹名的 pin 要搬到 UUID');
ok(loadMainDocSetting()['p-123'] === 'main.tex' && !('paper' in loadMainDocSetting()), '迁移后旧键删除、新键保留');
ok(migrateMainDocKey('missing', 'p-x') === false, '没有旧键时不惊动存储');
ok(migrateMainDocKey('p-123', 'p-123') === false, '同键不迁移');

console.log('== pin 删除同步 ==');
lsStore.clear();
saveMainDocSetting('paper', 'chapters/intro.tex');
saveMainDocSetting('other', 'main.tex');
ok(deleteMainDocEntry('chapters/intro.tex') === true, '删掉的文件若是 pin 目标要清掉');
ok(!('paper' in loadMainDocSetting()), '该文件夹键已删: ' + JSON.stringify(loadMainDocSetting()));
ok(loadMainDocSetting().other === 'main.tex', '别的文件夹不受影响');
saveMainDocSetting('paper', 'secs/a.tex');
saveMainDocSetting('paper2', 'secs/sub/b.tex');
ok(deleteMainDocEntry('secs', true) === true, '删除文件夹清整棵子树下的 pin');
ok(!('paper' in loadMainDocSetting()) && !('paper2' in loadMainDocSetting()), '子树 pin 全清: ' + JSON.stringify(loadMainDocSetting()));
ok(deleteMainDocEntry('secs/other.tex') === false && deleteMainDocEntry('') === false, '没命中/空路径不动存储');

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
