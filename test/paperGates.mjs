/* paperGates：实验记录解析、数字扫描豁免、三类门禁、导言区 */
import assert from 'node:assert/strict';
import {
  parseExperimentLog, scanDraftNumbers, collectCiteUses,
  checkStructure, checkOrphanCites, checkUnsupportedNumbers, runGates, venuePreamble,
} from '../src/workspace/paperGates.js';
import { collectBibKeys } from '../src/projectIndex.js';

/* ---------- parseExperimentLog ---------- */
{
  const md = '| metric | value | backing |\n| --- | --- | --- |\n| top-1 | 94.2 | run A |\n| Δ | +1.8 | A vs B |\n';
  assert.deepEqual(parseExperimentLog(md), [
    { metric: 'top-1', value: '94.2', backing: 'run A' },
    { metric: 'Δ', value: '+1.8', backing: 'A vs B' },
  ], 'markdown 表');
  const csv = 'metric,value,backing\ntop-1,"94.2",run A\nparams,21.5M,\n';
  assert.deepEqual(parseExperimentLog(csv), [
    { metric: 'top-1', value: '94.2', backing: 'run A' },
    { metric: 'params', value: '21.5M', backing: '' },
  ], 'CSV：表头剔除、引号值、缺 backing');
  const tsv = 'metric\tvalue\nacc\t0.94';
  assert.deepEqual(parseExperimentLog(tsv), [{ metric: 'acc', value: '0.94', backing: '' }], 'Tab 分隔');
  assert.equal(parseExperimentLog('no data here').length, 0);
}

/* ---------- scanDraftNumbers：豁免口径 ---------- */
{
  const tex = String.raw`Accuracy is 94.2 and gain 1.8.
% comment with 88.8 stripped
\label{fig:94.99} \ref{tab:1.1} \cite[p.~3.3]{key}
\includegraphics[width=0.92\linewidth]{figures/a.png}
\pending{needs the 55.5 number}
Real claim: 0.947 though.`;
  const nums = scanDraftNumbers(tex);
  const values = nums.map(n => n.value);
  assert.ok(values.includes('94.2') && values.includes('1.8'), '正文数字收：' + values.join(','));
  assert.ok(!values.includes('88.8'), '注释剔除');
  assert.ok(!values.includes('94.99') && !values.includes('3.3') && !values.includes('1.1'), 'label/ref/cite 参数豁免');
  assert.ok(!values.includes('0.92'), 'includegraphics 选项豁免');
  assert.ok(!values.includes('55.5'), 'pending 标记豁免');
  assert.ok(values.includes('0.947'));
  const first = nums.find(n => n.value === '94.2');
  assert.equal(first.line, 1, '行号按剥注释后的文本计，与原文一致');
}

/* ---------- collectCiteUses ---------- */
{
  const tex = String.raw`\cite{a} \citep[p.2]{b, c} \nocite{d} \textcite{e}`;
  const uses = collectCiteUses(tex).map(u => u.key);
  assert.deepEqual(uses.sort(), ['a', 'b', 'c', 'd', 'e'], 'cite 系全家 + 多键拆分：' + uses.join(','));
}

/* ---------- 三类门禁 ---------- */
{
  const struct = checkStructure(['Intro', 'Method', 'Results'], ['Introduction', 'Method']);
  assert.equal(struct.length, 1);
  assert.equal(struct[0].section, 'Results');
  assert.deepEqual(checkStructure([], []), []);

  const bib = '@article{k1, title={A}}\n@misc{k2, title={B}}';
  const orphan = checkOrphanCites(collectCiteUses('\\cite{k1} \\cite{k3} \\cite{k3}'), collectBibKeys(bib));
  assert.equal(orphan.length, 1, '同键只报一次');
  assert.equal(orphan[0].key, 'k3');
  assert.equal(checkOrphanCites(collectCiteUses('\\cite{k1}'), collectBibKeys(bib)).length, 0);

  const nums = checkUnsupportedNumbers(
    scanDraftNumbers('accuracy 94.2 and cost 3.7'),
    parseExperimentLog('| m | v |\n| - | - |\n| a | 94.2 |').map(r => r.value));
  assert.equal(nums.length, 1, '记录里有 94.2，只报 3.7');
  assert.equal(nums[0].value, '3.7');
  assert.equal(nums[0].fix, 'add_row');
}

/* ---------- runGates 汇总 ---------- */
{
  const issues = runGates({
    specSections: ['Intro', 'Method'],
    files: [
      { path: 'draft/main.tex', text: String.raw`\section{Intro}\ncited \cite{known} \cite{ghost} and 12.5` },
      { path: 'draft/sections/method.tex', text: '\\section{Method}\nbody 7.77' },
    ],
    bibText: '@misc{known, title={K}}',
    logText: '| m | v |\n| - | - |\n| acc | 12.5 |',
  });
  const kinds = issues.map(i => i.kind).sort();
  assert.deepEqual(kinds, ['number', 'orphan'], '结构齐、孤儿引用 1、无依据数字 1：' + JSON.stringify(issues));
  assert.equal(issues.find(i => i.kind === 'orphan').key, 'ghost');
  assert.equal(issues.find(i => i.kind === 'number').value, '7.77');
}

/* ---------- venuePreamble ---------- */
{
  for (const venue of ['cn', 'en', 'ieee']) {
    const pre = venuePreamble(venue, 'zh');
    assert.ok(pre.includes('\\paperfig'), venue + ' 有图表宏');
    assert.ok(pre.includes('\\pending'), venue + ' 有待定宏');
    assert.ok(pre.includes('待定'), '中文待定文案');
    // 花括号配平：导言区本身不能是失衡的（真编译会在错误行爆掉）
    let depth = 0;
    for (const ch of pre) { if (ch === '{') depth++; else if (ch === '}') depth--; assert.ok(depth >= 0, venue + ' 花括号深度不为负'); }
    assert.equal(depth, 0, venue + ' 花括号配平');
  }
  assert.ok(venuePreamble('cn', 'zh').includes('ctexart'));
  assert.ok(venuePreamble('en', 'en').includes('article'));
  assert.ok(venuePreamble('ieee', 'en').includes('IEEEtran'));
  assert.ok(!venuePreamble('en', 'en').includes('待定'), '英文版无中文待定');
}

console.log('paperGates: all tests passed');
