/* kbExtract：pdfjs 片段→行、PDF/Markdown/LaTeX/纯文本切块、超长硬切 */
import assert from 'node:assert/strict';
import { pdfItemsToLines, pdfPagesToChunks, markdownToChunks, texToChunks, plainToChunks, CHUNK_MAX } from '../src/workspace/kbExtract.js';

/* ---------- pdfItemsToLines ---------- */
{
  const items = [
    { str: 'Deep residual', hasEOL: false },
    { str: 'learning', hasEOL: true },
    { str: 'for image recognition.', hasEOL: true },
    { str: '第二段开头', hasEOL: true },
  ];
  const lines = pdfItemsToLines(items);
  assert.deepEqual(lines, ['Deep residual learning', 'for image recognition.', '第二段开头'], 'hasEOL 聚行 + 拉丁词间隙补空格：' + JSON.stringify(lines));
  assert.deepEqual(pdfItemsToLines([]), []);
  assert.deepEqual(pdfItemsToLines(null), []);
  // 无结尾 EOL 的残留缓冲也要吐出来
  assert.deepEqual(pdfItemsToLines([{ str: 'tail', hasEOL: false }]), ['tail']);
}

/* ---------- pdfPagesToChunks ---------- */
{
  const mk = (arr) => arr.map(s => ({ str: s, hasEOL: true }));
  const pages = [
    { page: 1, items: mk(['This is the first page with a sentence. It ends here.', 'Second line continues the argument of page one which grows long enough.']) },
    { page: 2, items: mk(['Page two starts a new block so the locator must not cross pages.']) },
    { page: 3, items: [] },   // 扫描页：无文本
  ];
  const chunks = pdfPagesToChunks(pages);
  assert.ok(chunks.length >= 2, '至少两块');
  assert.ok(!chunks.some(c => /Page two/.test(c.text) && /first page/.test(c.text)), '块不跨页');
  const p2 = chunks.find(c => c.text.includes('Page two'));
  assert.equal(p2.page, 2, '页号保留');
  const p3 = chunks.find(c => c.empty);
  assert.ok(p3 && p3.page === 3 && p3.loc === 'p.3', '无文本页产占位块');
}

/* ---------- markdownToChunks：标题作 heading、长段合并切分 ---------- */
{
  const md = ['# Intro\n\nfirst paragraph text.\n\nsecond paragraph.', '## Method\n\nmethod body paragraph.', 'tail without heading'].join('\n\n');
  const chunks = markdownToChunks(md);
  assert.ok(chunks.some(c => c.heading === 'Intro' && c.text.includes('first paragraph')), '标题进 heading');
  assert.ok(chunks.some(c => c.heading === 'Method' && c.text.includes('method body')), '二级标题');
  assert.ok(chunks.some(c => c.text.includes('tail without heading')), '无标题段落保留');
  // 超长段落硬切：单段 5000 字 > 2400
  const big = markdownToChunks('# Big\n\n' + 'x'.repeat(5000));
  assert.ok(big.length >= 2, '超限硬切成多块');
  assert.ok(big.every(c => c.text.length <= 2400 + 10));
}

/* ---------- texToChunks：导言区不进索引、注释剥离、章节切块 ---------- */
{
  const tex = String.raw`\documentclass{article}
\usepackage{amsmath} % comment with 3.14 should vanish
\newcommand{\foo}{1.23}
\begin{document}
\section{Method}
We propose a method with accuracy 94.2. % trailing comment 88.8
More prose follows here.
\subsection{Details}
Details prose.
\end{document}`;
  const chunks = texToChunks(tex);
  assert.ok(chunks.length >= 2, '两个章节两块');
  assert.ok(!chunks.some(c => c.text.includes('usepackage') || c.text.includes('newcommand')), '导言区不进索引');
  assert.ok(!chunks.some(c => c.text.includes('88.8') || c.text.includes('comment')), '注释内容剔除');
  const m = chunks.find(c => c.heading === 'Method');
  assert.ok(m && m.text.includes('94.2'), '正文与数字保留');
  assert.ok(chunks.some(c => c.heading === 'Details'), '子节标题');
  // 无章节命令的 tex → 空结果（调用方回落 plain）
  assert.deepEqual(texToChunks('Just prose.\n\nNo sections.'), []);
}

/* ---------- plainToChunks ---------- */
{
  const paras = Array.from({ length: 8 }, (_, i) => 'para '.padEnd(200, '.') + i);
  const chunks = plainToChunks(paras.join('\n\n'));
  assert.ok(chunks.length >= 2, '段落合并到上限');
  assert.ok(chunks.every(c => c.text.length <= CHUNK_MAX * 2 + 10), '合并后仍受硬上限约束');
  assert.deepEqual(plainToChunks(''), []);
}

console.log('kbExtract: all tests passed');
