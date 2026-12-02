/* 跨文件 \ref / \cite 索引：label 收集、bib key 解析、注释处理、补全上下文 */
import { collectLabels, collectBibKeys, matchRefContext, scanMacroDefs, macroLabels, collectAllLabels } from '../src/projectIndex.js';

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) pass++;
  else { fail++; console.error('  ✗ FAIL:', msg); }
}

console.log('== 项目索引：label ==');

const tex = `\\documentclass{article}
\\begin{document}
\\section{Intro}\\label{sec:intro}
Text.
\\begin{equation}\\label{eq:main}
  a=b
\\end{equation}
\\label{ sec:spaced } % 尾随注释
\\end{document}`;
const labels = collectLabels(tex);
ok(labels.length === 3, '收集到 3 个 label, got ' + labels.length);
ok(labels[0].key === 'sec:intro', 'label 1: ' + labels[0].key);
ok(labels[1].key === 'eq:main', 'label 2: ' + labels[1].key);
ok(labels[2].key === 'sec:spaced', 'trim 空白: ' + labels[2].key);

// 注释里的 \label 不算
const commented = 'real\\label{a}\n% fake\\label{ghost}\ntext\\label{b} % tail\\label{tail}';
ok(collectLabels(commented).map(l => l.key).join(',') === 'a,b', '注释中的 label 忽略: ' + collectLabels(commented).map(l => l.key).join(','));

// 转义的 \% 不是注释
const escaped = 'lab\\label{x} \\% not comment\\label{y}';
ok(collectLabels(escaped).length === 2, '\\% 转义不当注释: ' + collectLabels(escaped).length);

// 偶数个反斜杠（\\% 是换行命令 + 真注释）——与 lint/预览同一套奇偶口径
const lineBreakComment = 'row1\\\\% \\label{ghost}\n\\label{real}';
ok(collectLabels(lineBreakComment).map(l => l.key).join(',') === 'real',
  '\\\\% 之后算注释: ' + collectLabels(lineBreakComment).map(l => l.key).join(','));

// 等长抹除：pos 是按源码偏移算的，删字符会让跳转落到别的行
const posSrc = '\\label{a}\n% long trailing comment here\n\\label{b}';
const posLabels = collectLabels(posSrc);
ok(posLabels.length === 2 && posSrc.slice(posLabels[1].pos, posLabels[1].pos + 9) === '\\label{b}',
  'pos 仍指向原文偏移: ' + JSON.stringify(posLabels.map(l => l.pos)));

// 空 label 不要
ok(collectLabels('\\label{} \\label{ok}').length === 1, '空 label 跳过');

// 多文档：键可以重复出现在不同文件（索引层不去重，UI 层再合并）
const two = ['\\label{dup}\\label{one}', '\\label{dup}\\label{two}'];
ok(collectLabels(two[0]).length + collectLabels(two[1]).length === 4, '跨文件分别收集');

console.log('== 项目索引：bib key ==');

const bib = `@article{vaswani2017attention,
  title={Attention Is All You Need},
  author={Vaswani, Ashish},
}
@inproceedings{he2016deep,
  title={Deep Residual Learning},
}
@misc{ noSpaces ,
  howpublished={\\url{https://example.com}},
}`;
const keys = collectBibKeys(bib);
ok(keys.length === 3, '3 个条目, got ' + keys.length);
ok(keys[0].key === 'vaswani2017attention', 'key 1: ' + keys[0].key);
ok(keys[1].key === 'he2016deep', 'key 2: ' + keys[1].key);
ok(keys[2].key === 'noSpaces', '空白 key trim: ' + keys[2].key);

// 注释掉的条目不算
const bibCommented = '@book{real, title={T}}\n% @book{ghost, title={G}}\n@book{alsoReal}';
ok(collectBibKeys(bibCommented).map(k => k.key).join(',') === 'real,alsoReal', '注释条目忽略');

console.log('== 项目索引：补全上下文 ==');

let c = matchRefContext('text \\ref{sec');
ok(c && c.cmd === 'ref' && c.isCite === false && c.segment === 'sec', '\\ref{sec → ref/sec: ' + JSON.stringify(c));

c = matchRefContext('\\eqref{eq:ma');
ok(c && c.cmd === 'eqref' && c.segment === 'eq:ma' && c.isCite === false, '\\eqref 走 labels');

c = matchRefContext('\\cite{vasw,he');
ok(c && c.isCite === true && c.segment === 'he', '逗号后取当前片段（不吞已键入的键）: ' + JSON.stringify(c));

c = matchRefContext('\\citep[see][p.~2]{key');
ok(c && c.cmd === 'citep' && c.segment === 'key', '可选参数跳过: ' + JSON.stringify(c));

c = matchRefContext('\\Cref{fig:');
ok(c && c.cmd === 'Cref' && c.isCite === false, '\\Cref 走 labels（大小写敏感不撞 cite）');

c = matchRefContext('\\ref*{sec:app');
ok(c && c.cmd === 'ref' && c.segment === 'sec:app', '星号变体');

c = matchRefContext('\\label{sec:a');
ok(c === null, '\\label 不触发补全');

c = matchRefContext('\\section{intro');
ok(c === null, '\\section 不触发补全');

c = matchRefContext('plain text without command');
ok(c === null, '普通文本不触发');

c = matchRefContext('\\cite{one, two');
ok(c && c.segment === ' two', '逗号后含空白的片段如实返回（由 hint 过滤）：' + JSON.stringify(c.segment));

// \label{ 没有 } 时，正则版会从每个起点把 [^}]+ 重试到文末（360KB 实测 4.66s，
// 而补全每敲一下都对所有打开标签跑一遍）；游标版必须留在毫秒级
{
  const bad = '\\label{ '.repeat(80000);   // ≈1.44MB，旧写法外推上百秒
  const t0 = Date.now();
  const res = collectLabels(bad);
  const ms = Date.now() - t0;
  ok(ms < 800, '无右界的批量 \\label{ 保持线性, got ' + ms + 'ms');
  ok(res.length === 0, '一个都闭不上时不该产出键');
  const mixed = collectLabels('\\label{a} ' + '\\label{ '.repeat(20000));
  ok(mixed.length === 1 && mixed[0].key === 'a', '前面合法的 label 仍收到（游标不被后面的坏数据带偏）');
}

// ---- 宏生成的标签 ----
// arXiv 一类模板把 figure 封成宏：标签名在调用处才出现，字面扫描只能看见宏体里的 \label{#1}
console.log('\n== 宏生成的标签 ==');
{
  const paper = String.raw`\documentclass{article}
\newcommand{\paperfig}[2]{%
  \begin{figure}[htbp]\centering
  \includegraphics{#1.png}\caption{#2}\label{#1}\end{figure}}
\newcommand{\subfig}[3]{\begin{subfigure}{#1}\includegraphics{#2}\caption{#3}\label{fig:#2}\end{subfigure}}
\newcommand{\myeq}[1]{\begin{equation}#1\label{eq:last}\end{equation}}
\newcommand{\lbl}[2]{\label{#1:#2}}
\newcommand{\named}[1]{\label{always}}
\begin{document}
\paperfig{arch}{The architecture}
\subfig{0.4\linewidth}{encoder}{Encoder}
\myeq{a=b}
\lbl{sec}{intro}
\named{whatever}
\ref{arch} \ref{fig:encoder} \ref{eq:last} \ref{sec:intro} \ref{always}
\end{document}`;
  const macros = scanMacroDefs(paper);
  ok(Object.keys(macros).sort().join(',') === 'lbl,myeq,named,paperfig,subfig', '宏定义全部扫出: ' + Object.keys(macros).sort().join(','));
  ok(macros.paperfig.argc === 2 && macros.subfig.argc === 3 && macros.named.argc === 1, '参数个数');
  const fromMacros = macroLabels(paper, macros).map(l => l.key);
  ok(fromMacros.includes('arch'), '\\label{#1} → 调用的第一个实参');
  ok(fromMacros.includes('fig:encoder'), '\\label{fig:#2} → 定串与参数拼接，且取的是第二个实参');
  ok(fromMacros.includes('sec:intro'), '\\label{#1:#2} → 两个参数拼接');
  ok(!fromMacros.includes('#1') && !fromMacros.some(k => /#\d/.test(k)), '产物里没有 #n 残留');
  // 职责边界：标签全是定串（\label{eq:last}、\label{always}）的宏不归 macroLabels 管——
  // 它们字面就在宏体里，collectLabels 本来扫得到；macroLabels 只管「名字来自参数」的
  ok(!fromMacros.includes('eq:last') && !fromMacros.includes('always'), '定串标签不由 macroLabels 产出（避免与字面扫描重复）');
  const callLine = paper.slice(0, paper.indexOf('\\paperfig{arch}')).split('\n').length;
  ok(macroLabels(paper, macros).find(l => l.key === 'arch').pos === paper.indexOf('\\paperfig{arch}'),
    'pos 指向正文里的宏调用（L' + callLine + '），不是导言里的定义');

  // collectAllLabels：字面 + 宏生成，去掉字面集合里的 #1 假标签
  const all = collectAllLabels(paper).map(l => l.key);
  ok(!all.includes('#1') && !all.includes('#1:#2') && !all.includes('fig:#2'), '字面集合里的 #n 假标签被剔除');
  // 参数生成的（arch/fig:encoder/sec:intro）来自 macroLabels；定串的（eq:last/always）来自字面扫描
  ok(['arch', 'fig:encoder', 'eq:last', 'sec:intro', 'always'].every(k => all.includes(k)), '宏涉及的标签全部进入索引：参数生成的 + 定串的');
  ok(all.filter(k => k === 'always').length === 1, '定串标签只留一条');

  // 定义处不算调用：\newcommand{\paperfig}{…} 里的宏名紧跟在 { 后
  const defOnly = String.raw`\newcommand{\paperfig}[2]{\caption{#2}\label{#1}}`;
  ok(macroLabels(defOnly, scanMacroDefs(defOnly)).length === 0, '只有定义没有调用 → 不产出标签');

  // 调用参数残缺 / 实参里嵌套花括号
  const partial = String.raw`\newcommand{\paperfig}[2]{\label{#1}}
\paperfig{onlyone}
\paperfig{a{b}c}{cap}`;
  const partialKeys = macroLabels(partial, scanMacroDefs(partial)).map(l => l.key);
  ok(partialKeys.length === 1 && partialKeys[0] === 'a{b}c', '参数不够的调用不产出；实参含嵌套花括号照常取整个组: ' + JSON.stringify(partialKeys));

  // 首参可选：缺省时用默认值，标签跟着默认值走
  const optDefault = String.raw`\newcommand{\fig}[2][main]{\label{fig:#1}}
\fig{cap} \fig[alt]{cap}`;
  const optKeys = macroLabels(optDefault, scanMacroDefs(optDefault)).map(l => l.key);
  ok(optKeys.join(',') === 'fig:main,fig:alt', '可选首参：缺省用默认值: ' + optKeys.join(','));

  // 注释里的调用不算
  const commented = String.raw`\newcommand{\paperfig}[2]{\label{#1}}
% \paperfig{ghost}{x}
\paperfig{real}{x}`;
  ok(macroLabels(commented, scanMacroDefs(commented)).map(l => l.key).join(',') === 'real', '注释里的宏调用忽略');

  // 病态输入：宏很多、调用很多时保持线性（每个宏名只扫一遍正文）
  const many = String.raw`\newcommand{\m}[1]{\label{#1}}` + '\n' + Array.from({ length: 8000 }, (_, i) => '\\m{k' + i + '}').join('\n');
  const t1 = Date.now();
  const manyKeys = macroLabels(many, scanMacroDefs(many));
  ok(manyKeys.length === 8000 && Date.now() - t1 < 400, '8000 次宏调用保持线性, got ' + (Date.now() - t1) + 'ms');
  // 没有右界的坏文件：不会把余文反复重扫（水位线）。没有水位线时 2 万个就要 1.3s
  const unterminated = String.raw`\newcommand{\m}[1]{\label{#1}}` + '\n' + '\\m{'.repeat(80000);
  const t2 = Date.now();
  macroLabels(unterminated, scanMacroDefs(unterminated));
  ok(Date.now() - t2 < 400, '8 万个缺右界的调用保持线性, got ' + (Date.now() - t2) + 'ms');
  // 缺右界的定义同理
  const badDefs = '\\newcommand{\\m}[1]{\\label{#1}' + '\n'.repeat(1) + Array.from({ length: 20000 }, () => '\\newcommand{\\x}{').join('\n');
  const t3 = Date.now();
  scanMacroDefs(badDefs);
  ok(Date.now() - t3 < 400, '2 万个缺右界的宏定义保持线性, got ' + (Date.now() - t3) + 'ms');
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
