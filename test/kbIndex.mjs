/* kbIndex：中英分词、BM25 排序、标题加权、分数归一化 */
import assert from 'node:assert/strict';
import { tokenize, buildIndex, search } from '../src/workspace/kbIndex.js';

/* ---------- tokenize ---------- */
{
  const zh = tokenize('注意力机制改进研究');
  assert.ok(zh.includes('注意') && zh.includes('意力') && zh.includes('机制'), 'CJK 二元词：' + zh.join(','));
  assert.ok(zh.includes('注') && zh.includes('力'), 'CJK 一元词保召回');
  // 标点不参与成对：。不是 CJK 表意字符
  const punct = tokenize('研究。方法');
  assert.ok(!punct.includes('。方') && !punct.includes('究。'), '标点断开 bigram');
  const en = tokenize('Transformer Attention');
  assert.deepEqual(en, ['transformer', 'attention'], '拉丁词小写');
  const mix = tokenize('BERT-based 模型');
  assert.ok(mix.includes('bert-based'), '连字符词整词收录：' + mix.join(','));
  assert.ok(!mix.includes('bert') && !mix.includes('based'), '连字符词不内拆');
  assert.equal(tokenize(null).length, 0);
  assert.equal(tokenize('123 456').length, 2, '数字串是词元');
}

/* ---------- buildIndex + search：排序与加权 ---------- */
{
  const chunks = [
    { doc: 'd1', docTitle: 'Attention Is All You Need', heading: '', loc: 'p.1', text: 'We propose the Transformer, a model architecture based entirely on attention mechanisms, dispensing with recurrence and convolutions.' },
    { doc: 'd2', docTitle: 'Graph Neural Networks for Traffic Flow Forecasting', heading: '', loc: 'p.1', text: 'Traffic forecasting with graph neural networks; we mention attention briefly as related work.' },
    { doc: 'd3', docTitle: ' 中文注意力机制综述 ', heading: '', loc: '第1节', text: '本文综述注意力机制的中文文献，注意力机制在序列建模中的作用。' },
  ];
  const idx = buildIndex(chunks);
  assert.equal(idx.n, 3);
  const r1 = search(idx, 'attention transformer', 3);
  assert.equal(r1[0].chunk.doc, 'd1', '主题命中排第一');
  assert.ok(r1[0].score === 1, '第一名分数归一到 1');
  assert.ok(r1[1].score > 0 && r1[1].score < 1, '顺位分数在 0–1 之间');
  const r2 = search(idx, '注意力机制', 3);
  assert.equal(r2[0].chunk.doc, 'd3', '中文命中');
  // 标题加权：正文偶提 attention 的 d2 不该压过标题全中的 d1——单独构造对照
  const idx2 = buildIndex([
    { doc: 'a', docTitle: 'Graph learning', heading: '', loc: '', text: 'attention ' + 'word '.repeat(60) },
    { doc: 'b', docTitle: 'Attention networks', heading: '', loc: '', text: 'attention' },
  ]);
  const r3 = search(idx2, 'attention', 2);
  assert.equal(r3[0].chunk.doc, 'b', '标题命中权重高于长正文偶提');
  assert.deepEqual(search(idx, '完全无关词量子xyzq', 3), [], '全部词元未见 → 空结果而不是全零分');
  assert.deepEqual(search(buildIndex([]), 'x', 3), [], '空索引');
  assert.deepEqual(search(idx, '', 3), [], '空查询');
  assert.deepEqual(search(null, 'x', 3), [], '空索引对象');
}

/* ---------- k 生效与空文本块跳过 ---------- */
{
  const idx = buildIndex([
    { doc: 'a', docTitle: 'A', heading: '', loc: '', text: 'alpha beta' },
    { doc: 'b', docTitle: 'B', heading: '', loc: '', text: 'alpha gamma' },
    { doc: 'c', docTitle: 'C', heading: '', loc: '', text: '   ' },
  ]);
  assert.equal(idx.n, 2, '空文本块不进索引');
  assert.equal(search(idx, 'alpha', 1).length, 1, 'k 截断');
}

console.log('kbIndex: all tests passed');
