/* PaperLite · 研究工作台初稿门禁（纯逻辑，Node 可单测）
 *
 * textira 的三条质量门禁落到 PaperLite 是真实文件上的真实字符串检查：
 *   1. 结构——写作规格里的每个计划章节都有一节草稿；
 *   2. 孤儿引用——正文每个 \cite 键都存在于 draft/references.bib；
 *   3. 无依据数字——正文每个小数结论都能在 experiment-log.md 里找到逐字
 *      相同的值。第三条是「你的数字，不是模型的」这条底线的执行器。
 *
 * 门禁只报告、不偷偷修：每条问题给一个最小修复动作，由用户（或经对话确认
 * 的 agent）执行。注释一律先剥（stripTexComments 同一口径）；\pending{...}
 * 是显式的待定标记，豁免；\label/\ref/\cite/\includegraphics 等参数里的
 * 数字不是结论，一并豁免。
 */
import { stripTexComments } from '../texComments.js';
import { collectBibKeys } from '../projectIndex.js';

/* ---- 实验记录解析 ---- */

/**
 * experiment-log.md 的表格区 / 直接粘贴的 CSV → 行。
 * 两种格式：markdown 表（| metric | value | backing |）与逗号/Tab 分隔的 CSV。
 * value 保持逐字原样（trim 后）：门禁拿它做字符串全等，舍入变体（94.20 vs 94.2）
 * 就该被判为无依据。
 * @returns [{metric, value, backing}]
 */
export function parseExperimentLog(text) {
  const lines = String(text || '').split(/\r?\n/);
  const rows = [];
  const mdCells = line => line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  const isSep = cells => cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c) || !c);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^\|/.test(line)) {
      const cells = mdCells(line);
      if (isSep(cells)) continue;
      // markdown 表头行：特征是下一非空行是分隔行（| --- |）
      const next = lines.slice(i + 1).find(l => l.trim());
      if (next && /^\|/.test(next.trim()) && isSep(mdCells(next.trim()))) continue;
      if (cells.length >= 2 && cells[0]) {
        rows.push({ metric: cells[0], value: cells[1] || '', backing: cells[2] || '' });
      }
      continue;
    }
    // CSV：与 markdown 表头区分（不以 | 开头才算）
    const cells = line.includes('\t') ? line.split('\t') : line.split(',');
    const clean = cells.map(c => c.trim().replace(/^"(.*)"$/, '$1'));
    if (clean.length >= 2 && clean[0] && !/^metric$/i.test(clean[0]) && !/^指标$/.test(clean[0])) {
      rows.push({ metric: clean[0], value: clean[1] || '', backing: clean[2] || '' });
    }
  }
  return rows.filter(r => r.value !== '');
}

/* ---- 草稿数字扫描 ---- */

// 参数里的数字不是结论：标签/图表路径/文件名一律豁免。cite 家族不在这里——
// collectCiteUses 要靠它收键；数字扫描用带 cite 的加料版（\cite[p.~3.3] 的页码
// 同样不是结论）
const EXEMPT_RE = /\\(?:pending|label|ref|eqref|autoref|pageref|bibitem|bibliography|addbibresource|graphicspath|includegraphics|input|include|paperfig|paperlitepending)\*?(?:\[[^\]]*\])*\{[^}]*\}/g;
const NUM_EXEMPT_RE = /\\(?:pending|label|ref|eqref|autoref|pageref|bibitem|bibliography|addbibresource|graphicspath|includegraphics|input|include|paperfig|paperlitepending|[A-Za-z]*cite[A-Za-z]*)\*?(?:\[[^\]]*\])*\{[^}]*\}/g;

/**
 * 扫一个 .tex 里的所有小数结论。@returns [{value, line, excerpt}]
 * 行号按剥注释后的文本计（剥注释不产生/吞掉换行，行号与原文一致）。
 */
export function scanDraftNumbers(text) {
  const stripped = stripTexComments(text);
  const lines = stripped.split(/\r?\n/);
  const out = [];
  lines.forEach((line, idx) => {
    const clean = line.replace(NUM_EXEMPT_RE, ' ');
    const re = /\d+\.\d+/g;
    let m;
    while ((m = re.exec(clean))) {
      const start = Math.max(0, m.index - 24);
      out.push({ value: m[0], line: idx + 1, excerpt: clean.slice(start, m.index + m[0].length + 24).trim() });
    }
  });
  return out;
}

/** 收集正文引用键（\cite 系与 \nocite，多键逗号拆开）。@returns [{key, line}] */
export function collectCiteUses(text) {
  const stripped = stripTexComments(text);
  const lines = stripped.split(/\r?\n/);
  const out = [];
  // cite 家族按「含 cite 的命令」收：\citep/\textcite/\parencite/\nocite 全覆盖，
  // LaTeX 里含 cite 的非引用命令罕见，误收的代价只是多查一次键
  const re = /\\[A-Za-z]*cite[A-Za-z]*\*?(?:\[[^\]]*\])*\{([^}]*)\}/g;
  lines.forEach((line, idx) => {
    let m;
    // EXEMPT_RE 的豁免名单里没有 cite/nocite（它们正是要收的），原样保留
    const clean = line.replace(EXEMPT_RE, ' ');
    while ((m = re.exec(clean))) {
      for (const part of m[1].split(',')) {
        const key = part.trim();
        if (key) out.push({ key, line: idx + 1 });
      }
    }
  });
  return out;
}

/* ---- 三类门禁 ---- */

/**
 * 结构门禁。@param specSections 计划章节名数组
 * @param draftedTitles 草稿里实际出现的 \section/\subsection 标题
 * 匹配口径：归一化空白后全等，或互为前缀（各 ≥4 字符）——写作阶段把
 * 「Related work」扩成「Related work on graph learning」不该算缺章节，
 * 而「Me」这种过短前缀不许蒙混。大小写敏感（中英混排里大小写有意义）。
 */
export function checkStructure(specSections, draftedTitles) {
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  const have = (draftedTitles || []).map(norm).filter(Boolean);
  const covers = (planned) => have.some(d => d === planned
    || (planned.length >= 4 && d.startsWith(planned))
    || (d.length >= 4 && planned.startsWith(d)));
  return (specSections || [])
    .filter(s => norm(s) && !covers(norm(s)))
    .map(section => ({ kind: 'structure', section, detailKey: 'rs.gateStructureDetail', fix: 'generate_section' }));
}

/** 孤儿引用门禁。bibKeys 来自 collectBibKeys(references.bib 文本)。 */
export function checkOrphanCites(citeUses, bibKeys) {
  const have = new Set((bibKeys || []).map(k => k.key));
  const seen = new Set();
  const out = [];
  for (const use of citeUses || []) {
    if (have.has(use.key) || seen.has(use.key)) continue;
    seen.add(use.key);
    out.push({ kind: 'orphan', key: use.key, line: use.line, detailKey: 'rs.gateOrphanDetail', fix: 'add_reference' });
  }
  return out;
}

/**
 * 无依据数字门禁。@param numbers scanDraftNumbers 的结果（逐节扫描后合并）
 * @param logValues 实验记录的 value 集合（字符串全等）
 */
export function checkUnsupportedNumbers(numbers, logValues) {
  const backed = new Set(logValues || []);
  const seen = new Set();
  const out = [];
  for (const n of numbers || []) {
    if (backed.has(n.value) || seen.has(n.value)) continue;
    seen.add(n.value);
    out.push({ kind: 'number', value: n.value, line: n.line, excerpt: n.excerpt, detailKey: 'rs.gateNumberDetail', fix: 'add_row' });
  }
  return out;
}

/**
 * 汇总。@param p {{
 *   specSections: string[],
 *   files: [{path, text}],          // draft/ 下全部 .tex（main + sections）
 *   bibText: string,                // draft/references.bib 全文（可空）
 *   logText: string,                // research/experiment-log.md 全文（可空）
 * }}
 * @returns [{kind, ...}] structure/orphan/number 三类，顺序固定便于 UI 稳定渲染
 */
export function runGates(p) {
  const allText = (p.files || []).map(f => f.text || '').join('\n');
  const drafted = [];
  const secRe = /\\(?:section|subsection|chapter)\*?\s*\{([^}]*)\}/g;
  let m;
  for (const f of p.files || []) {
    const s = stripTexComments(f.text || '');
    while ((m = secRe.exec(s))) drafted.push(m[1]);
  }
  const numbers = scanDraftNumbers(allText);
  const cites = collectCiteUses(allText);
  const bibRows = p.bibText ? collectBibKeys(p.bibText) : [];
  const logRows = parseExperimentLog(p.logText || '');
  return [
    ...checkStructure(p.specSections || [], drafted),
    ...checkOrphanCites(cites, bibRows),
    ...checkUnsupportedNumbers(numbers, logRows.map(r => r.value)),
  ];
}

/* ---- 导言区生成 ---- */

/**
 * 目标版式的导言区。含 \paperfig（放图自动替换占位框，\label{#1} 与项目
 * 既有模板同约定，macroLabels 能收集宏生成的标签）与 \pending（待定高亮）。
 * 内置镜像已有 graphicx/booktabs/amsmath/hyperref/xcolor 与 IEEEtran、ctex。
 * venue: 'cn' | 'en' | 'ieee'；'inherit'（沿用项目主文档导言区）由流水线读取
 * 项目主文档处理，不经这里。
 */
export function venuePreamble(venue, lang) {
  const zh = lang === 'zh';
  const pendingText = zh ? '待定' : 'PENDING';
  const cls = venue === 'ieee' ? '\\documentclass[journal]{IEEEtran}'
    : venue === 'cn' ? '\\documentclass[12pt]{ctexart}'
      : '\\documentclass[11pt]{article}';
  const noteFig = zh ? '% 图表占位宏：figures/<id>.png|pdf|jpg|jpeg 放进项目即自动替换占位框'
    : '% Figure placeholder macro: drop figures/<id>.png|pdf|jpg|jpeg into the project to replace the frame';
  const notePending = zh ? '% 待定标记：等证据的数字或论断用 \\pending{...} 标出，门禁豁免、编译可见'
    : '% Pending marker: mark claims awaiting evidence with \\pending{...} (exempt from gates, visible in the PDF)';
  return [String.raw`${cls}
\usepackage{graphicx,booktabs,amsmath,hyperref,xcolor}

${noteFig}
\newcommand{\paperfig}[2]{%
  \begin{figure}[t]%
  \centering
  \IfFileExists{figures/#1.png}{\includegraphics[width=0.92\linewidth]{figures/#1.png}}{%
  \IfFileExists{figures/#1.pdf}{\includegraphics[width=0.92\linewidth]{figures/#1.pdf}}{%
  \IfFileExists{figures/#1.jpg}{\includegraphics[width=0.92\linewidth]{figures/#1.jpg}}{%
  \IfFileExists{figures/#1.jpeg}{\includegraphics[width=0.92\linewidth]{figures/#1.jpeg}}{%
    \fbox{\parbox{0.85\linewidth}{\centering\vspace{1.5em}\textit{[figure: #1]}\vspace{0.8em}\\{\small #2}\vspace{1.5em}}}}}}}%
  \caption{#2}\label{#1}%
  \end{figure}}

${notePending}
\newcommand{\pending}[1]{\textcolor{red!70!black}{\small [${pendingText} #1]}}`,
  ''].join('\n');
}
