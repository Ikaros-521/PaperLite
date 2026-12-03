/* bibParse：容错 BibTeX 解析（嵌套花括号 / 引号 / # 拼接 / 宏 / 缺逗号） */
import assert from 'node:assert/strict';
import { parseBib, fieldOf, entrySearchText, bibTextForSearch } from '../src/workspace/bibParse.js';

const FIXTURE = String.raw`
@article{vaswani2017attention,
  title  = {Attention Is All You {Need}},
  author = {Vaswani, Ashish and Shazeer, Noam},
  journal = {NeurIPS},
  year   = 2017,
}

@inproceedings{he2016deep,
  title = "Deep Residual Learning",
  booktitle = {CVPR},
  year = 2016
}

@string{cvpr = "CVPR 2016"}

@article{nested,
  title = {A {B{\'e}zier} curve study},
  month = jan # "-" # 15,
  note = {multi
          line value},
  keywords = {graph, network}
}

@comment{this is a comment block}

@misc{broken
`;

{
  const entries = parseBib(FIXTURE);
  assert.equal(entries.length, 3, '@string/@comment 跳过、坏条目（无右界）丢弃：' + entries.length);
  const [a, b, c] = entries;
  assert.equal(a.key, 'vaswani2017attention');
  assert.equal(a.type, 'article');
  assert.equal(fieldOf(a, 'title'), 'Attention Is All You {Need}', '嵌套保护花括号留一层');
  assert.equal(fieldOf(a, 'year'), '2017', '数字值收为字符串');
  assert.equal(fieldOf(b, 'title'), 'Deep Residual Learning', '引号值');
  assert.equal(fieldOf(c, 'title'), 'A {B{\\\'e}zier} curve study');
  assert.equal(fieldOf(c, 'month'), 'jan-15', '# 拼接：宏、引号串与数字段连接');
  assert.ok(fieldOf(c, 'note').includes('multi') && fieldOf(c, 'note').includes('line value'), '跨行值');
  assert.equal(fieldOf(c, 'keywords'), 'graph, network');
  assert.equal(fieldOf(c, 'nonexistent'), '');
  assert.equal(fieldOf(null, 'title'), '');
}

/* ---------- entrySearchText / bibTextForSearch ---------- */
{
  const entries = parseBib(FIXTURE);
  const text = entrySearchText(entries[0]);
  assert.ok(text.includes('Attention') && text.includes('Vaswani') && text.includes('NeurIPS'), '检索文本含标题作者期刊');
  const cleaned = bibTextForSearch("A {B{\\'e}zier} \\emph{curve} study");
  assert.ok(!cleaned.includes('\\emph') && !cleaned.includes('{'), 'LaTeX 命令与花括号剥离：' + cleaned);
  assert.ok(cleaned.includes('ezier'), '命令参数内容保留');
}

/* ---------- 正文里的 @ 不误切条目 ---------- */
{
  const entries = parseBib(String.raw`@misc{email,
  note = {contact me @ example dot org},
  year = 2020
}
@article{after, title = {After}, year = 2021}`);
  assert.equal(entries.length, 2, '值内的 @ 不切出假条目');
  assert.equal(entries[1].key, 'after');
}

console.log('bibParse: all tests passed');
