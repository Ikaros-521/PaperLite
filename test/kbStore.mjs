/* kbStore：增量同步与对账、bib/md/tex 抽块、检索装配、单文件导入（PDF 分支用注入 mock） */
import assert from 'node:assert/strict';
import {
  syncKbSource, loadKbRows, searchKb, buildKbIndex, importKbFile,
  extractTextChunks, kbTypeSummary, removeKbDoc, KB_DOC_MAX,
} from '../src/workspace/kbStore.js';
import { memoryDriver } from './fixtures/idb.mjs';

/* fixtures/idb.mjs 若不存在则内联（见文件底部回退实现） */

function fakeFile(f) {
  return {
    kind: 'file',
    name: f.name,
    async getFile() {
      const bytes = f.bytes || new TextEncoder().encode(f.text || '');
      return {
        size: f.size != null ? f.size : bytes.byteLength,
        lastModified: f.mtime != null ? f.mtime : 1,
        text: async () => f.text || '',
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    },
    // importKbFile 的复制路径用：捕获写入内容到 f（真实句柄落盘后 getFile 读到的就是它）
    async createWritable() {
      return {
        async write(data) {
          if (typeof data === 'string') { f.text = data; f.size = data.length; }
          else if (data && typeof data.text === 'function') {
            f.text = await data.text();
            f.size = typeof data.size === 'number' ? data.size : f.text.length;
          }
        },
        async close() {},
      };
    },
  };
}
function fakeDir(entries) {
  return {
    kind: 'directory',
    async *entries() {
      for (const [name, f] of Object.entries(entries)) {
        yield f.kind === 'directory' ? [name, f] : [name, f];
      }
    },
  };
}

const extractPdf = async () => ({
  numPages: 2, truncated: false,
  pages: [
    { page: 1, items: [{ str: 'Transformer attention', hasEOL: true }, { str: 'mechanisms dominate.', hasEOL: true }] },
    { page: 2, items: [{ str: 'Second page prose.', hasEOL: true }] },
  ],
});

/* ---------- 同步：建行、类型分发、隐藏文件跳过 ---------- */
{
  const driver = memoryDriver();
  const dir = fakeDir({
    'a.pdf': fakeFile({ name: 'a.pdf', text: '' }),
    'refs.bib': fakeFile({ name: 'refs.bib', text: '@article{k1, title={Deep Residual}, author={K. He}, year={2016}}' }),
    'idea.md': fakeFile({ name: 'idea.md', text: '# 想法\n\n一段想法正文。' }),
    'notes.txt': fakeFile({ name: 'notes.txt', text: 'plain notes' }),
    'chapters/sec.tex': fakeDir({ 'sec.tex': fakeFile({ name: 'sec.tex', text: '\\section{Method}\nWe propose 94.2.' }) }),
    '.hidden.md': fakeFile({ name: '.hidden.md', text: 'nope' }),
    'photo.png': fakeFile({ name: 'photo.png', text: 'not text' }),
  });
  const stats = await syncKbSource({ root: { kind: 'project', projectId: 'p1', dirHandle: dir }, driver, extractPdf });
  assert.equal(stats.added, 5, 'pdf+bib+md+txt+tex 各一行，隐藏与非支持类型跳过：' + JSON.stringify(stats));
  const rows = await loadKbRows({ projectId: 'p1', driver });
  assert.equal(rows.length, 5);
  const pdfRow = rows.find(r => r.type === 'pdf');
  assert.ok(pdfRow.numPages === 2 && pdfRow.chunks.length === 2, 'PDF 经注入的抽取器成块');
  const bibRow = rows.find(r => r.type === 'bib');
  assert.equal(bibRow.chunks.length, 1, 'bib 按条目成块');
  assert.ok(bibRow.chunks[0].bibKey === 'k1' && bibRow.chunks[0].text.includes('He'), 'bib 块带原始键与字段文本');
  const texRow = rows.find(r => r.type === 'tex');
  assert.ok(texRow.chunks[0].heading === 'Method' && texRow.chunks[0].text.includes('94.2'), 'tex 按章节成块');
  assert.ok(rows.every(r => r.id.startsWith('lit:p1:')), '项目行 id 前缀');
}

/* ---------- 增量与对账 ---------- */
{
  const driver = memoryDriver();
  const opts = { name: 'idea.md', text: '# A\n\nbody' };
  const file = fakeFile(opts);   // mtime 在 opts 上，改它才影响 getFile 的 stat
  const mkDir = () => fakeDir({ 'idea.md': file });
  await syncKbSource({ root: { kind: 'project', projectId: 'p1', dirHandle: mkDir() }, driver });
  const s2 = await syncKbSource({ root: { kind: 'project', projectId: 'p1', dirHandle: mkDir() }, driver });
  assert.equal(s2.skipped, 1, 'size+mtime 未变跳过：' + JSON.stringify(s2));
  // 内容变了（mtime 变）→ updated
  opts.mtime = 2;
  const s3 = await syncKbSource({ root: { kind: 'project', projectId: 'p1', dirHandle: mkDir() }, driver });
  assert.equal(s3.updated, 1, '内容变化重建行');
  // 文件消失 → 对账删行
  const s4 = await syncKbSource({ root: { kind: 'project', projectId: 'p1', dirHandle: fakeDir({}) }, driver });
  assert.equal(s4.removed, 1, '磁盘上消失的行被删');
  assert.equal((await loadKbRows({ projectId: 'p1', driver })).length, 0);
}

/* ---------- 检索装配 ---------- */
{
  const driver = memoryDriver();
  await syncKbSource({ root: { kind: 'project', projectId: 'p1', dirHandle: fakeDir({
    'a.pdf': fakeFile({ name: 'a.pdf' }),
    'refs.bib': fakeFile({ name: 'refs.bib', text: '@article{k1, title={Deep Residual Learning}}' }),
  }) }, driver, extractPdf });
  // 挂载行也可见
  await driver.put('docs', { id: 'm:m1:x.md', updatedAt: 5, name: 'x.md', type: 'md', chunks: [{ text: 'graph neural networks for traffic' }] });
  const rows = await loadKbRows({ projectId: 'p1', driver });
  assert.equal(rows.length, 3, '项目行 + 挂载行都可见');
  const hits = searchKb(rows, 'attention', 3);
  assert.equal(hits[0].docTitle, 'a.pdf', '检索命中');
  assert.ok(hits[0].loc === 'p.1' && typeof hits[0].chunk === 'number', '命中带定位符与块号');
  const bibHit = searchKb(rows, 'residual learning', 3);
  assert.equal(bibHit[0].docTitle, 'refs.bib');
  // 索引指纹缓存：同批行第二次构建返回同一对象
  const i1 = buildKbIndex(rows);
  const i2 = buildKbIndex(rows);
  assert.equal(i1, i2, '同指纹复用索引');
  // 别的项目看不到别家的 lit 行
  await driver.put('docs', { id: 'lit:other:z.md', updatedAt: 6, name: 'z.md', type: 'md', chunks: [{ text: 'secret' }] });
  const mine = await loadKbRows({ projectId: 'p1', driver });
  assert.equal(mine.length, 3, '项目隔离');
  assert.ok(kbTypeSummary(mine, () => '').includes('PDF'), '类型摘要');
  assert.equal(await removeKbDoc('m:m1:x.md', driver), true, '可单独移除挂载行');
}

/* ---------- 单文件导入 ---------- */
{
  const driver = memoryDriver();
  const writes = [];
  const dirHandle = { async getFileHandle(name, opts) { writes.push(name); return fakeFile({ name, text: '' }); } };
  // importKbFile 的 file 是裸 File（拖拽入口），不是目录句柄
  const file = { name: 'paper.pdf', size: 3, lastModified: 1, text: async () => '', arrayBuffer: async () => new ArrayBuffer(3) };
  const r = await importKbFile({ dirHandle, projectId: 'p9', file, driver, extractPdf });
  assert.ok(r.ok && r.row.chunks.length === 2, '导入即建行');
  assert.ok(writes.includes('paper.pdf'), '复制进 literature/');
  // 行的 mtime 用落盘后的 stat（fake 落盘不改动 mtime，仍为 fake 的 1），下次同步不重抽
  assert.equal(r.row.mtime, 1);
  assert.equal((await importKbFile({ dirHandle, projectId: 'p9', file: { name: 'song.mp3', size: 1, lastModified: 1, text: async () => 'x' }, driver })).skip, 'unsupported', '不支持类型拒绝');
  const noDriver = await importKbFile({ dirHandle, projectId: 'p9', file: { name: 'n.md', size: 5, lastModified: 1, text: async () => 'hello' } });
  assert.ok(noDriver.ok, '无驱动也能建行（返回给调用方）');
  assert.equal(noDriver.row.chunks[0].text, 'hello', '落盘内容（createWritable 捕获）是建行依据');
}

/* ---------- extractTextChunks 直测 ---------- */
{
  const bib = extractTextChunks('bib', '@misc{a, title={T1}}\n@misc{b, title={T2}}');
  assert.equal(bib.length, 2);
  assert.deepEqual(extractTextChunks('md', '# H\n\nbody').map(c => c.heading), ['H']);
  const tex = extractTextChunks('tex', '\\usepackage{x}\n\\section{S}\ntext');
  assert.equal(tex[0].heading, 'S');
  assert.ok(extractTextChunks('txt', 'a\n\nb').length >= 1);
}

/* ---------- 上限 ---------- */
{
  const driver = memoryDriver();
  // 预填用其他来源的前缀（挂载行全局计入总数），否则会被 pX 的对账删掉
  for (let i = 0; i < KB_DOC_MAX + 5; i++) {
    await driver.put('docs', { id: 'm:mfill:f' + i + '.md', updatedAt: i, name: 'f' + i, type: 'md', chunks: [{ text: 'x' }] });
  }
  const dir = fakeDir({ 'new.md': fakeFile({ name: 'new.md', text: 'fresh' }) });
  const skips = [];
  const stats = await syncKbSource({ root: { kind: 'project', projectId: 'pX', dirHandle: dir }, driver, onProgress: p => { if (p.skip) skips.push({ name: p.current, code: p.skip }); } });
  assert.equal(stats.added, 0, '满库后不再新增');
  assert.equal(stats.skipped, 1, '新文件被记为跳过');
  assert.deepEqual(skips, [{ name: 'new.md', code: 'limit' }], '超限跳过带原因上报');
}

console.log('kbStore: all tests passed');
