import katex from 'katex';
import * as TIKZ from './tikz.js';
import { t, getLang } from '../i18n.js';
import { readDocumentclass, resolveLayout, FALLBACK } from './classLayout.js';
import { forEachEnv, macroNamesIn } from '../texScan.js';
import { makeHtmlBudget, KATEX_MAX_SIZE } from '../previewBudget.js';
import { escHtml } from '../htmlEsc.js';

/* PaperLite · LaTeX → HTML 渲染器（论文常用子集）
 *
 * 关键设计：
 *  - 注释用「等长空格替换」抹除，保证渲染时统计的偏移量与原文档一一对应，
 *    从而支持样式面板把修改精确写回源码（tikz.js 里的节点/样式区间同理）。
 *  - 宏 (\newcommand) 预扫描后在文本/数学片段中按需展开。
 *  - 交叉引用 / 引文 / 脚注 / 目录 先用占位符，渲染结束后统一回填。
 * 返回 { html, meta, warnings, diagrams, stats, headings }
 *   warnings: [{ msg, line, kind }]，line 为 0 起源码行号（定位不到时为 null）
 */


// 列格式规格（tabular 的 {…}）里 *{n}{cols} 的展开上限：真实表格远小于此，
// 上限只用于挡住畸形输入把 align 撑到内存耗尽。
const MAX_COLSPEC_COLS = 512;


function esc(s) {
  return escHtml(s);   // 口径只在 htmlEsc.js 里存一份
}

// 链接 scheme 白名单：\url/\href 与 KaTeX trust 共用。无 scheme（相对路径/锚点）
// 放行；http/https/mailto/tel 放行；javascript:/data:/vbscript: 等一律清空——
// 文档内容不可信，防止预览里的链接被点击时执行脚本。
// 判定前必须按 URL 规范归一：解析器会删掉所有 TAB/LF/CR、并剥掉首尾 C0 与空格，
// 所以 `java<TAB>script:` 与 `<C0>javascript:` 在浏览器里就是 javascript:。
// 冒号出现在第一个 /?# 之前即视为 scheme（`a:b` 浏览器也当 URL），归一后再比白名单。
function safeUrl(u) {
  var s = normUrl(u);
  var seg = s.split(/[/?#]/)[0];
  var m = seg.match(/^([a-zA-Z][a-zA-Z0-9+.\-]*):/);
  if (!m) return s;
  var k = m[1].toLowerCase();
  return (k === 'http' || k === 'https' || k === 'mailto' || k === 'tel') ? s : '';
}

// \includegraphics 只该指向项目内文件：带 scheme 或 // 开头的值会在渲染时自动发起
// 出站请求（不需要点击），打开第三方 .tex 就泄露 IP 与文档路径。拦下并显示原文。
function localAssetPath(u) {
  var s = normUrl(u);
  if (s.indexOf('//') === 0) return '';
  var seg = s.split(/[/?#]/)[0];
  return seg.indexOf(':') < 0 ? s : '';
}

function normUrl(u) {
  return String(u == null ? '' : u).replace(/[\t\n\r\u0000-\u001f\u007f]/g, '').trim();
}

// 给块级输出的根标签注入 data-off（源码绝对偏移），预览点击据此回跳源码行。
// 占位符前缀（\u0000COLS\u0000 等）跳过，注到第一个真实标签；没有标签则原样返回。
// 根标签已带 data-off 就不再注：宏体渲染成块时（外层注宏调用处、内层环境注 \begin 处）
// 同一标签会被注两次，重复属性在 HTML 里无效——保留内层那份，它指向更具体的源头
function withOff(html, off) {
  if (off == null) return html;
  var m = String(html).match(/^((?:\x00[A-Z]+\x00)*)<([a-zA-Z][a-zA-Z0-9]*)([^<>]*)>/);
  if (!m) return html;
  // 根标签的属性段里已有 data-off：不再注（见上）
  if (/\sdata-off=/.test(m[3])) return html;
  return m[1] + '<' + m[2] + ' data-off="' + off + '"' + m[3] + '>' + String(html).slice(m[0].length);
}

// 真实的 \end{document}：逐字环境（verbatim/lstlisting/minted）内的字面出现不算——
// 讲 LaTeX 语法的文档常把 \end{document} 写进示例里，直接 lastIndexOf 会提前截断正文
function findEndDocument(body) {
  var reVerbatim = /\\begin\s*\{(verbatim\*?|lstlisting|minted)\}/g;
  var zones = [], m;
  while ((m = reVerbatim.exec(body))) {
    var end = body.indexOf('\\end{' + m[1] + '}', m.index);
    zones.push([m.index, end < 0 ? body.length : end]);
  }
  var at = body.lastIndexOf('\\end{document}');
  while (at >= 0) {
    var inV = zones.some(function (z) { return at > z[0] && at < z[1]; });
    if (!inV) return at;
    at = body.lastIndexOf('\\end{document}', at - 1);
  }
  return -1;
}

// \verb、\verb*、\lstinline（可带 [选项]）：i 指向反斜杠，命中返回 { next, content, star }，否则 null。
// 定界符不能是字母或 *；LaTeX 要求同一字符收尾，但 \verb{…} / \lstinline{…} 是常见写法，
// 故括号类定界符允许配对的另一个收尾。收尾不在同一行时按普通命令处理，
// 免得漏写定界符把后半篇正文全吞掉。
function verbAt(s, i) {
  var m = s.slice(i, i + 10).match(/^\\(verb|lstinline)(\*?)/);
  if (!m) return null;
  var p = i + m[0].length;
  if (m[1] === 'lstinline' && s.charAt(p) === '[') {
    var ce = s.indexOf(']', p);
    if (ce > 0) p = ce + 1;
  }
  var d = s.charAt(p);
  if (!d || /[A-Za-z*\\]/.test(d)) return null;
  var close = d === '{' ? '}' : d === '[' ? ']' : d === '(' ? ')' : d;
  var eol = s.indexOf('\n', p + 1);
  var limit = eol < 0 ? s.length : eol;
  var k = s.indexOf(close, p + 1);
  if (k < 0 || k >= limit) return null;
  return { next: k + 1, content: s.slice(p + 1, k), star: m[2] === '*' };
}

function renderVerb(vb) {
  // \verb* 与 \verb 的唯一差别是空白可见
  var text = vb.star ? vb.content.replace(/ /g, '\u2423') : vb.content;
  return '<code class="verb">' + esc(text) + '</code>';
}

// ---------------- 偏移工具（等长原则） ----------------
// 把行内注释(%..行尾)替换为等长空格，保留换行。
// mermaid 环境内除外：%% 是 mermaid 自己的注释语法（也是布局指令载体），
// 逐字环境（verbatim/lstlisting/minted）与 \verb 定界符内同样不适用注释规则；
// 这些区间原样保留，等长原则不受影响。
function blankComments(src) {
  var out = src.split(''), n = src.length, i = 0;
  while (i < n) {
    var c = src.charAt(i);
    if (c === '\\') {
      if (src.substr(i, 15) === '\\begin{mermaid}') {
        var eM = src.indexOf('\\end{mermaid}', i);
        i = eM < 0 ? i + 15 : eM + 13;
        continue;
      }
      // 逐字环境内 % 不是注释（代码示例里的注释会被抹掉），整段跳过。
      // 限长切片：slice(i) 会拷贝整个尾部，大文档上每个反斜杠都拷一次是平方级
      var vEnv = src.slice(i, i + 40).match(/^\\begin\s*\{(verbatim\*?|lstlisting|minted)\}/);
      if (vEnv) {
        var eV = src.indexOf('\\end{' + vEnv[1] + '}', i);
        // \end{ = 5 字符 + 环境名 + } = 1，多算一个会把紧跟其后的 % 一起吃掉
        i = eV < 0 ? i + vEnv[0].length : eV + 6 + vEnv[1].length;
        continue;
      }
      // \verb 定界符内的 % 不是注释，整段原样跳过（等长原则不受影响）
      var vb = verbAt(src, i);
      if (vb) { i = vb.next; continue; }
      i += 2; continue;
    }
    if (c === '%') {
      while (i < n && src.charAt(i) !== '\n') { out[i] = ' '; i++; }
      continue;
    }
    i++;
  }
  return out.join('');
}

function skipWs(s, i) { while (i < s.length && /\s/.test(s.charAt(i))) i++; return i; }

// s[i] 必须是 '{'；返回闭括号位置（处理 \{ 与嵌套）
// 大串走配对表：braceEnd 单次是线性的，可渲染主循环「吞掉命令参数」那条路径会对同一个
// 文档级长串问上千次，每次没闭合就扫到串尾——('\newcommand{\a}{' ×20000，300KB) 实测
// 6.9s（每翻倍 4 倍）。按串身份缓存一张配对表后同输入一次遍历算完。
// 只给 ≥64KB 的串建表：小片段本来扫得便宜，缓存它们只会让文档级长串的表被反复顶掉。
const BE_TABLE_MIN = 64 * 1024;
var _beSrc = null, _beTab = null;
function braceEnd(s, i) {
  if (s.length >= BE_TABLE_MIN) {
    if (s !== _beSrc) { _beSrc = s; _beTab = braceCloseTable(s); }
    var v = i < s.length ? _beTab[i] : -1;
    return v === undefined || v === 0 ? -1 : v;
  }
  var depth = 0;
  for (; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === '\\') { i++; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// 全文花括号配对表：closeOf[开括号下标] = 闭括号下标，未闭合为 0（下标 0 不可能是开括号
// 的配对结果，用它当「未配对」哨兵比 fill(-1) 省一遍初始化）。语义与 braceEnd 的逐字扫描
// 一致：同样跳过反斜杠转义的下一字符，同样只在深度回到 0 时配对。
function braceCloseTable(s) {
  var closeOf = new Int32Array(s.length);
  var stack = [], depth = 0;
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === '\\') { i++; continue; }
    if (c === '{') { stack[depth++] = i; }
    else if (c === '}' && depth > 0) closeOf[stack[--depth]] = i;
  }
  return closeOf;
}
// 读 `{...}`，返回 { text, start, end }（start/end 指内容区间）；失败返回 null
function readGroup(s, i) {
  i = skipWs(s, i);
  if (s.charAt(i) !== '{') return null;
  var e = braceEnd(s, i);
  if (e < 0) return null;
  return { text: s.slice(i + 1, e), start: i + 1, end: e };
}
// 读 `[...]`（内部 {} 中的 ] 不算），返回 { text, openIdx } 或 null
// 可选参数在 TeX 里本就是一小行；不设跨度时，一个孤零零的远端 ] 会让每条 \caption[
// 都扫到它（实测 350KB 规模 174ms→679ms，翻倍×4）。超跨度按「没有可选参数」处理。
var OPT_MAX = 4000;
function readOpt(s, i) {
  i = skipWs(s, i);
  if (s.charAt(i) !== '[') return null;
  // 没有 ] 就白扫一条尾巴：坏文件里每条 \caption[ 都扫一次，同样 O(N·L)
  if (lastBracketOf(s) <= i) return null;
  var depth = 0;
  for (var j = i; j < s.length && j - i <= OPT_MAX; j++) {
    var c = s.charAt(j);
    if (c === '\\') { j++; continue; }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === ']' && depth <= 0) return { text: s.slice(i + 1, j), openIdx: i, closeIdx: j };
  }
  return null;
}

// 「本段最后一个 } 的位置」按帧只需算一次：handleCommand 每条命令都要问一遍，逐次
// lastIndexOf 等于把坏文件的 O(N·L) 换个写法继续 O(N·L)。同一段文本引用相等即命中。
var _wcSrc = null, _wcVal = -1, _wbSrc = null, _wbVal = -1;
function lastCloseOf(s) {
  if (s !== _wcSrc) { _wcSrc = s; _wcVal = s.lastIndexOf('}'); }
  return _wcVal;
}
function lastBracketOf(s) {
  if (s !== _wbSrc) { _wbSrc = s; _wbVal = s.lastIndexOf(']'); }
  return _wbVal;
}

// 从 p 起读「可选 [..] + 必选 {..}」——\caption / \bibitem 这类前缀共用。
// 旧写法 (?:\[[^\]]*\])?\s*\{ 加 braceEnd 在缺右界的坏文件里会把余文逐个候选重扫：
// 11KB 的 \caption[ ×16000 实测卡主线程 5s。st 记住「此后已无 ] / }」的水位线，
// 后续候选直接照结论走，整轮回到线性。
function optGroup(s, p, st) {
  p = skipWs(s, p);
  if (s.charAt(p) === '[' && !(st.noBr >= 0 && p >= st.noBr)) {
    var ce = s.indexOf(']', p + 1);
    if (ce < 0) st.noBr = p; else p = skipWs(s, ce + 1);
  }
  if (s.charAt(p) !== '{') return null;
  if (st.noClose >= 0 && p >= st.noClose) return null;
  if (lastCloseOf(s) <= p) { st.noClose = p; return null; }   // 起点后连 } 都没有：其余候选同样闭合不了
  var e = braceEnd(s, p);
  if (e < 0) {
    // 有 } 但被前面的多括号吃掉：后面的候选仍可能配平，不能一刀断掉；
    // 只给这类昂贵尝试设次数上限，坏文件里最多扫 64 次尾巴就按未闭合降级
    if ((st.fails = (st.fails || 0) + 1) >= 64) st.noClose = p;
    return null;
  }
  return { text: s.slice(p + 1, e), start: p + 1, end: e };
}

// 引用/目录占位符落在纯文本场合（大纲、TOC 标题）回填不到，按未定义引用的既有口径显示 ?
function flattenMarks(s) {
  return String(s).replace(/\x00[RC]:[^\x00]*\x00|\x00(?:TOC|COLS)\x00/g, '?');
}

// 找出串内全部 \label{key}（真 LaTeX 一个环境可以有多个 \label，都指向同一编号）。
// 正则 [^}]+ 在缺右括号时同样把余文重扫，这里用单调游标：一次 indexOf 定终身。
function labelsOf(s) {
  var out = [], p = 0;
  while (p < s.length) {
    var b = s.indexOf('\\label{', p);
    if (b < 0) break;
    var start = b + 7, e = s.indexOf('}', start);
    if (e < 0) break;                 // 此后全无 }：后面的候选一样闭合不了
    if (e > start) out.push(s.slice(start, e));
    p = e > start ? e + 1 : start;    // 空 {} 只前移候选起点，不重复扫同一段
  }
  return out;
}

// 环境配对：一次线性扫描把每个 \begin{name} 配到它的 \end{name}（只数同名，与旧
// findEnv 语义一致），返回 begin 下标 → 环境信息。词法枚举走 texScan.forEachEnv，
// 理由同 projectIndex.js 的 collectLabels：旧正则 /\\(begin|end)\s*\{([^}]+)\}/g 在
// 缺右括号的文档上会把 [^}]+ 从每个候选重扫到串尾，328KB 实测 5.6s（二次方）。
function matchEnvs(s) {
  // 名字来自文档正文，必须用无原型字典：\begin{constructor} 让 open[name] 从原型链上
  // 取到 Object 的成员，随后 .push() 抛 TypeError，整页预览只剩一条渲染错误横幅
  var open = Object.create(null), pairs = new Map();
  forEachEnv(s, function (tk) {
    if (tk.kind === 'begin') {
      if (!open[tk.name]) open[tk.name] = [];
      open[tk.name].push(tk);
      return;
    }
    var stack = open[tk.name];
    if (!stack || !stack.length) return;   // 多出来的 \end：不算任何环境的收尾
    var b = stack.pop();
    pairs.set(b.start, {
      name: tk.name,
      inner: s.slice(b.end, tk.start),
      innerStart: b.end, innerEnd: tk.start,
      outerStart: b.start, outerEnd: tk.end,
      opt: null
    });
  });
  return pairs;
}

// ---------------- 宏展开 ----------------
// 旧写法是一条正则在全文找定义：/\\(?:re)?newcommand\*?\s*\{?\s*(\\[A-Za-z]+)\s*\}?\s*
// (?:\[(\d)\])?\s*(?:\[([^\]]*)\])?\s*\{/g。五个 \s* 挨着三个可选组，一段长空白可以被
// 拆成 C(k+4,4) 种分配，而末尾的 \{ 一缺就要全部试穿——实测 ('\newcommand'+' '.repeat(50))
// .repeat(200)（12KB）冻结主线程 5.4s，200KB 外推约 90s。改成「正则只定候选起点、
// 剩下的确定性单遍解析」：每个 \s* 只能吃满后面那段空白（后随词元没有一个以空白开头），
// 所以不存在可回退的分配，代价与扫描过的字符数同阶。
export function scanMacros(src) {
  // 无原型字典：定义查不到时 ctx.macros[name] 会从原型链上取到 Function，
  // 于是 \toString 被当成宏、mrec.body 是 undefined、渲染整页抛错
  var macros = Object.create(null);
  var re = /\\(?:re|provide)?newcommand/g;
  var noRb = -1;              // 水位线：此处之后已无 ']'，可选参数组不再扫串尾
  var m;
  while ((m = re.exec(src))) {
    var i = skipWs(src, m.index + m[0].length);
    var ok = true;
    if (src.charAt(i) === '*') { i = skipWs(src, i + 1); }
    if (src.charAt(i) === '{') { i = skipWs(src, i + 1); }
    if (src.charAt(i) !== '\\') { re.lastIndex = m.index + 1; continue; }
    var nameStart = ++i;
    while (i < src.length && /[A-Za-z]/.test(src.charAt(i))) i++;
    if (i === nameStart) { re.lastIndex = m.index + 1; continue; }
    var name = src.slice(nameStart, i);
    i = skipWs(src, i);
    if (src.charAt(i) === '}') i = skipWs(src, i + 1);
    var argc = 0, opt = undefined;   // 必须每条候选都重置：var 是函数作用域，
    // 只写 `var opt` 会让上一条定义的默认值残留到下一条（同名宏 \renewcommand 少一个
    // 可选参数时会被错误地当成仍带默认值，\bx[蓝色]{…} 于是被展开成 #1=蓝色）
    // [\d] 才算参数字数；[12] 这类多位数按旧正则的回退归入可选默认值
    if (src.charAt(i) === '[' && /[0-9]/.test(src.charAt(i + 1)) && src.charAt(i + 2) === ']') {
      argc = +src.charAt(i + 1);
      i = skipWs(src, i + 3);
    }
    if (src.charAt(i) === '[') {
      if (noRb >= 0 && i >= noRb) { re.lastIndex = m.index + 1; continue; }
      var ce = src.indexOf(']', i + 1);
      if (ce < 0) { noRb = i; re.lastIndex = m.index + 1; continue; }
      opt = src.slice(i + 1, ce);
      i = skipWs(src, ce + 1);
    }
    if (src.charAt(i) !== '{') { re.lastIndex = m.index + 1; continue; }
    var openIdx = i;
    var be = braceEnd(src, openIdx);
    // 宏体没闭合：与旧实现同样放弃这条定义，从宏体起点继续找下一个候选
    if (be >= 0) macros[name] = { argc: argc, opt: opt, body: src.slice(openIdx + 1, be) };
    re.lastIndex = openIdx + 1;
  }
  // \def\x{..}
  var re2 = /\\def\s*(\\[A-Za-z]+)\s*\{/g;
  while ((m = re2.exec(src))) {
    var name2 = m[1].slice(1);
    var be2 = braceEnd(src, m.index + m[0].length - 1);
    if (be2 < 0) continue;
    macros[name2] = { argc: 0, opt: null, body: src.slice(m.index + m[0].length, be2) };
  }
  // \DeclareMathOperator{\argmax}{arg\,max} / \DeclareMathOperator*{\argmax}{arg\,max}
  var reOp = /\\DeclareMathOperator(\*?)\s*\{\s*\\([A-Za-z]+)\s*\}\s*\{/g;
  while ((m = reOp.exec(src))) {
    var star = m[1] === '*';
    var opName = m[2];
    var beOp = braceEnd(src, m.index + m[0].length - 1);
    if (beOp < 0) continue;
    var opBody = src.slice(m.index + m[0].length, beOp);
    macros[opName] = { argc: 0, opt: null, body: (star ? '\\operatorname*{' : '\\operatorname{') + opBody + '}' };
  }
  return macros;
}

// ---------------- 定理环境扫描 (\newtheorem) ----------------
export function scanTheorems(src, isZh) {
  var thms = Object.create(null);
  var defaults = {
    theorem: { title: isZh ? '定理' : 'Theorem', numbered: true },
    lemma: { title: isZh ? '引理' : 'Lemma', numbered: true },
    definition: { title: isZh ? '定义' : 'Definition', numbered: true },
    corollary: { title: isZh ? '推论' : 'Corollary', numbered: true },
    proposition: { title: isZh ? '命题' : 'Proposition', numbered: true },
    example: { title: isZh ? '例' : 'Example', numbered: true },
    remark: { title: isZh ? '注' : 'Remark', numbered: false },
    conjecture: { title: isZh ? '猜想' : 'Conjecture', numbered: true },
    axiom: { title: isZh ? '公理' : 'Axiom', numbered: true },
    property: { title: isZh ? '性质' : 'Property', numbered: true }
  };
  Object.keys(defaults).forEach(function (k) {
    thms[k] = defaults[k];
    thms[k + '*'] = { title: defaults[k].title, numbered: false, sibling: null, parent: null };
  });

  var re = /\\newtheorem(\*?)\s*\{([^}]+)\}/g, m;
  while ((m = re.exec(src))) {
    var starred = m[1] === '*';
    var name = m[2].trim();
    var pos = m.index + m[0].length;
    var sibling = null, parent = null, title = name;
    var opt1 = readOpt(src, pos);
    if (opt1) {
      sibling = opt1.text.trim();
      pos = opt1.closeIdx + 1;
    }
    var tg = readGroup(src, pos);
    if (tg) {
      title = tg.text.trim();
      pos = tg.end + 1;
      var opt2 = readOpt(src, pos);
      if (opt2) parent = opt2.text.trim();
    }
    thms[name] = { title: title, numbered: !starred, sibling: sibling, parent: parent };
    if (!starred) {
      thms[name + '*'] = { title: title, numbered: false, sibling: null, parent: null };
    }
  }
  return thms;
}

// 在 text 上展开宏（返回新串）。args 从 text 中宏名后依次抓取 {} 组。
// 展开上限：\a → x\a 这类自增长的宏体能在 12 层递归里把正文撑到内存耗尽，
// 次数与长度各封一道（与 readOpt 的 OPT_MAX、colspec 的 MAX_COLSPEC_COLS 同一套路）。
// 超上限时「停止展开、返回已展开的部分」，不抛错——畸形文档该降级显示，不该顶掉整页预览。
const MACRO_MAX_OPS = 20000;
const MACRO_MAX_TEXT = 4 * 1024 * 1024;

// 找 out 里下一个独立的 \name；后随字母不算命中，与旧正则 (?![A-Za-z]) 同口径。
// needle 里只有开头一个反斜杠，所以失配时从 k+1 继续找不会漏、也不会原地打转。
function findMacro(out, needle) {
  var k = 0;
  while ((k = out.indexOf(needle, k)) >= 0) {
    if (!/[A-Za-z]/.test(out.charAt(k + needle.length))) return k;
    k++;
  }
  return -1;
}

// 导出只为让 test/macroExpand.mjs 拿旧实现做差分对照：新旧必须对同一份文档给同一段正文
export function expandMacros(text, macros, depth) {
  if (depth > 12) return text;
  // 旧写法在这里对 Object.keys(macros) 的每个宏名编译一条正则再扫全文，于是每个文本片段
  // 都要付「宏数 × 片段长」的代价；先用一遍扫描认出本片真的出现过哪几个宏
  var names = macroNamesIn(text, macros);
  if (!names.length) return text;
  var changed = false, out = text, ops = 0;
  for (var ni = 0; ni < names.length; ni++) {
    var name = names[ni], mac = macros[name];
    var needle = '\\' + name;
    var guard = 0, at;
    while (ops++ < MACRO_MAX_OPS && guard++ < 50 && (at = findMacro(out, needle)) >= 0) {
      var after = at + needle.length;
      // 抓参数
      var pos = after, ok = true;
      var argsUsed = [];
      for (var a = 0; a < mac.argc; a++) {
        if (a === 0 && mac.opt !== undefined && mac.opt !== null) {
          if (out.charAt(skipWs(out, pos)) === '[') {
            var og = readOpt(out, pos);
            if (!og) { ok = false; break; }
            argsUsed.push(og.text); pos = og.closeIdx + 1;
          } else {
            argsUsed.push(mac.opt);
          }
          continue;
        }
        var g = readGroup(out, pos);
        if (!g) { ok = false; break; }
        argsUsed.push(g.text); pos = g.end + 1;
      }
      if (!ok) break;
      // 替换 #1..（拼接而非 String.replace 的替换串：宏体里的 $& 不该被解释）
      var replacement = mac.body.replace(/#(\d)/g, function (_, d) { return argsUsed[+d - 1] !== undefined ? argsUsed[+d - 1] : ''; });
      out = out.slice(0, at) + replacement + out.slice(pos);
      changed = true;
    }
  }
  if (changed && out.length <= MACRO_MAX_TEXT) out = expandMacros(out, macros, depth + 1);
  return out;
}

// ---------------- 数学 ----------------
// at：公式起点在源码中的绝对偏移，KaTeX 抛错时用它定位行
function renderMath(tex, display, ctx, macrosForKatex, at) {
  var html;
  try {
    html = katex.renderToString(tex, {
      displayMode: !!display, throwOnError: false, strict: false,
      // 尺寸闸：默认 Infinity，`\rule{100000em}{20em}` 会原样进 CSS 把版面撑爆（与 markdown 同值）
      maxSize: KATEX_MAX_SIZE,
      // trust 不再全开：\href/\url 的链接经 safeUrl 白名单，其余信任场景一律拒绝。
      // \includegraphics 在数学里会渲染成 <mglyph src>，必须走文本路径同一道门
      // （localAssetPath：只许项目内相对路径），否则远端 URL 无需点击就发外请求
      trust: function (c) {
        var u = c && c.url;
        if (c && c.command === '\\includegraphics') return !!localAssetPath(u);
        return !!safeUrl(u);
      },
      macros: macrosForKatex || {}
    });
  } catch (e) {
    html = '<span class="math-error" title="' + esc(e.message || '') + '">' + esc(tex) + '</span>';
    ctx.warn(t('render.mathError', { msg: String(e.message || '').slice(0, 80) }), at, 'math');
  }
  // 产物预算在叶子处累计：行内公式的 HTML 实测可达源码的 99.5 倍，等整篇拼完再量就晚了
  // （0.76MB 源码能拼出 76MB 字符串，然后还要当 innerHTML 解析）
  if (ctx && ctx._htmlBudget) ctx._htmlBudget.add(html.length);
  return html;
}

// 找数学环境结尾。i 指向内容起始。
// 返回值约定：'$' -> 尾 $ 下标；'$$' -> 第一个 $ 下标；'\\]' / '\\)' -> 反斜杠下标
//
// 两道闸，因为「\[ 一个都没闭合」的坏文件会让每个起点都把余文扫到 EOF
// （实测 88KB→0.4s，按 fs.js 的 2MB 打开上限外推是分钟级，而 renderLatex 跑在同步 useMemo 里）：
//   ① 该结束符在本串里最后出现的位置一帧一算，落在 i 之前就能直接判未闭合；
//   ② 真的扫到 EOF 仍没命中就立水位线，同一串里更靠后的起点同样不必再扫。
// 两条提前 return 的情形（行内 $ 撞 \begin、跨空行）是「找到了但不该吞」，不能立水位线。
var _fmSrc = null, _fmLast = null, _fmMark = null;
function fmTermLast(s, needle) {
  if (s !== _fmSrc) {
    _fmSrc = s;
    _fmLast = { '$': s.lastIndexOf('$'), '\\]': s.lastIndexOf('\\]'), '\\)': s.lastIndexOf('\\)') };
    _fmMark = { '$': -1, '\\]': -1, '\\)': -1 };
  }
  return _fmLast[needle];
}
function findMathEnd(s, i, term) {
  var needle = (term === '$' || term === '$$') ? '$' : term;
  var last = fmTermLast(s, needle);
  if (_fmMark[needle] >= 0 && i >= _fmMark[needle]) return -1;
  if (last < i) { _fmMark[needle] = i; return -1; }
  var j = i;
  while (j < s.length) {
    var c = s.charAt(j);
    if (c === '\\') {
      // 行内 $ 忘闭别一路吞到文档尾：撞上 \begin 就判未闭合，否则整段正文加章节标题
      // 都进了 KaTeX（实测 costs $50 … \section{Results} 少一节）
      if (term === '$' && s.substr(j, 6) === '\\begin') return -1;
      if ((term === '\\]' && s.charAt(j + 1) === ']') || (term === '\\)' && s.charAt(j + 1) === ')')) return j;
      j += 2; continue;
    }
    // 行内公式跨空行同样是漏写闭合符的笔误，正文不该为它让路
    if (term === '$' && c === '\n') {
      var k = j + 1;
      while (k < s.length && (s.charAt(k) === ' ' || s.charAt(k) === '\t')) k++;
      if (s.charAt(k) === '\n') return -1;
      j = k; continue;
    }
    if (term === '$' && c === '$') return j;
    if (term === '$$' && c === '$' && s.charAt(j + 1) === '$') return j;
    j++;
  }
  _fmMark[needle] = i;    // 走到这里 = 整条余文没有结束符
  return -1;
}

// ---------------- 主入口 ----------------
function renderLatex(srcRaw, opts) {
  opts = opts || {};
  var ctx = {
    warnings: [],
    // 本次渲染专用的产物计数器（挂在 ctx 上，绝不能挂模块：否则上一篇的量算到下一篇头上）
    _htmlBudget: makeHtmlBudget(),
    // 下面四张表的键都来自文档正文（宏名 / \label / \bibitem / \ref），必须是无原型字典：
    // 用 {} 时 \ref{constructor} 会从原型链上读到 Object 的成员，判成「引用已定义」，
    // refPos['constructor'].push 更是直接抛错，整页预览只剩一条渲染异常横幅
    macros: Object.create(null),
    headings: [],
    counters: { sec: 0, subsec: 0, subsubsec: 0, fig: 0, tab: 0, eq: 0, footnote: 0, bib: 0, alg: 0, thm: Object.create(null) },
    appendix: false,   // \appendix 之后一级章节改用字母编号
    labels: Object.create(null),        // key -> 显示编号
    cites: Object.create(null),         // key -> 序号
    bibItems: [],      // { key, html }
    footnotes: [],
    meta: { title: '', author: '', date: null, twocolumn: false, ctex: false, layout: FALLBACK, authorBlocks: [], thanks: [], heads: null, notice: '', keywords: '', institute: '' },
    diagrams: [],      // { id, svg, nodes, tikzsetRanges, wrapperId }
    tables: [],        // { id, envStart/End, colspec(+区间), rows: [{contentStart/End, nextStart, cells:[{start,end,raw}]}] }
    refPos: Object.create(null),        // ref key -> 引用处绝对偏移，供「未定义引用」回落到行号
    // off 为源码绝对偏移：警告只有挂上行号，问题栏才能给出「第 N 行」并点击跳转
    warn: function (m, off, kind) {
      if (ctx.warnings.length >= 60) return;
      ctx.warnings.push({ msg: m, line: off == null ? null : lineOf(off), kind: kind || null });
    }
  };

  var src = String(srcRaw || '').replace(/\r\n?/g, '\n');
  src = blankComments(src);   // 等长抹除注释，偏移与行号仍对得上源码
  var lineStarts = null;       // 无警告的渲染不必付这次全文扫描
  function lineOf(off) {
    if (!lineStarts) {
      lineStarts = [0];
      for (var k = 0; k < src.length; k++) if (src.charCodeAt(k) === 10) lineStarts.push(k + 1);
    }
    var lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= off) lo = mid; else hi = mid - 1; }
    return lo;
  }
  var macros = scanMacros(src);
  ctx.macros = macros;
  var katexMacros = {};
  Object.keys(macros).forEach(function (n) { katexMacros['\\' + n] = macros[n].body; });

  // ---- 拆分 preamble / body ----
  var mDoc = src.match(/\\begin\s*\{document\}/);
  var preamble, body, bodyBase;
  if (mDoc) {
    preamble = src.slice(0, mDoc.index);
    bodyBase = mDoc.index + mDoc[0].length;
    body = src.slice(bodyBase);
    var endDoc = findEndDocument(body);
    if (endDoc >= 0) body = body.slice(0, endDoc);
  } else {
    preamble = ''; bodyBase = 0; body = src;
  }

  parsePreamble(preamble, ctx, src);
  ctx.theorems = scanTheorems(src, ctx.meta.ctex || getLang() === 'zh');

  var html = renderFlow(body, ctx, bodyBase, true);
  // 导言里的 \keywords 没有摘要块承接时，紧跟标题带显示，避免内容被丢掉
  if (ctx.meta.keywords && !ctx._kwShown) {
    var kwHtml = keywordsHtml(ctx.meta.keywords, ctx);
    var hEnd = html.indexOf('</header>');
    html = hEnd < 0 ? kwHtml + html : html.slice(0, hEnd + 9) + kwHtml + html.slice(hEnd + 9);
  }
  // 跨栏标题带之后的正文收进双栏容器（脚注仍在文档末尾、栏外）
  if (ctx._colsMarked) html = html.replace('\x00COLS\x00', '<div class="doc-cols">') + '</div>';

  // ---- 回填 ----
  // 占位符以 \x00 分界，而 escHtml 不吞 NUL：正文里（\begin{verbatim}、\verb）真出现 NUL 时，
  // 「\x00R:%zz\x00」这种片段会被当成占位符匹配上，decodeURIComponent 抛 URIError，
  // 一句「渲染器异常」顶掉整页预览——而那只是正文里的几个字节，不是渲染器坏了。
  // 认不出合法转义就按未定义引用收口，也不把原始片段拼回 HTML。
  var decodeKey = function (enc) {
    try { return decodeURIComponent(enc); } catch (e) { return null; }
  };
  // 无原型字典：\ref{constructor} 未定义时 (refSeen[key] || 0) + 1 会从原型链上取到
  // Object 的构造器，加 1 变成一长串函数源码文本，出处计数就成了字符串
  var refSeen = Object.create(null);
  html = html.replace(/\x00R:([^\x00]*)\x00/g, function (_, enc) {
    // key 编码后入占位符：label/cite 键可含控制字符，原样放会截断占位符泄漏正文
    var key = decodeKey(enc);
    if (key === null) return '<span class="bad-ref">?</span>';
    if (ctx.labels[key] !== undefined) return esc(ctx.labels[key]);
    // 同一个 key 可能被引用多次，按出现次序取各自的出处
    var n = refSeen[key] = (refSeen[key] || 0) + 1;
    ctx.warn(t('render.undefinedRef', { key }), (ctx.refPos[key] || [])[n - 1], 'ref');
    return '<span class="bad-ref">?</span>';
  });
  html = html.replace(/\x00C:([^\x00]*)\x00/g, function (_, enc) {
    var key = decodeKey(enc);
    if (key === null) return '<span class="bad-ref" title="' + esc(t('render.missingCite')) + '">?</span>';
    if (ctx.cites[key] !== undefined) return String(ctx.cites[key]);
    return '<span class="bad-ref" title="' + esc(t('render.missingCite')) + '">?</span>';
  });
  html = html.replace(/\x00TOC\x00/g, function () { return buildToc(ctx); });
  if (ctx.footnotes.length) html += '<section class="footnotes"><hr/><ol>' + ctx.footnotes.map(function (f) { return '<li id="fn' + f.n + '">' + f.html + '</li>'; }).join('') + '</ol></section>';

  var stats = { chars: src.replace(/\s/g, '').length, words: countWords(src), cjk: (src.match(/[\u4e00-\u9fff]/g) || []).length };
  return { html: html, meta: ctx.meta, warnings: ctx.warnings, diagrams: ctx.diagrams, tables: ctx.tables, stats: stats, headings: ctx.headings };
}

function countWords(s) {
  var latin = (s.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9][A-Za-z0-9'’\-]*/g) || []).length;
  var cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  return latin + cjk;
}

// ---------------- preamble ----------------
function parsePreamble(pre, ctx, fullSrc) {
  ctx.macros;
  // tikz 样式（含绝对区间，便于面板回写）
  ctx.tikzsetRanges = [];
  ctx.styles = {};
  if (TIKZ) {
    var re = /\\tikzset\s*\{/g, m;
    while ((m = re.exec(pre))) {
      var be = braceEnd(pre, m.index + m[0].length - 1);
      if (be < 0) continue;
      var inner = pre.slice(m.index + m[0].length, be);
      var bodyStart = m.index + m[0].length;
      var regs = [];
      TIKZ.parseTikzsetBody(inner, ctx.styles, regs);
      regs.forEach(function (r) {
        ctx.tikzsetRanges.push({ name: r.name, start: bodyStart + r.start, end: bodyStart + r.end });
      });
    }
    // \tikzstyle{name}=[...]
    var re2 = /\\tikzstyle\s*\{([^}]+)\}\s*=\s*\[/g;
    while ((m = re2.exec(pre))) {
      var oe = pre.indexOf(']', m.index + m[0].length - 1);
      if (oe < 0) continue;
      ctx.styles[m[1].trim()] = TIKZ.parseOpts(pre.slice(m.index + m[0].length, oe));
      ctx.tikzsetRanges.push({ name: m[1].trim(), start: m.index + m[0].length, end: oe });
    }
  }
  // 元信息
  var mt = pre.match(/\\title\s*(\[[^\]]*\])?\s*\{/);
  if (mt) { var e = braceEnd(pre, mt.index + mt[0].length - 1); if (e > 0) ctx.meta.title = pre.slice(mt.index + mt[0].length, e); }
  var ma = pre.match(/\\author\s*\{/);
  var authorRaw = '';
  if (ma) { var e2 = braceEnd(pre, ma.index + ma[0].length - 1); if (e2 > 0) authorRaw = pre.slice(ma.index + ma[0].length, e2); }
  ctx.meta.author = stripThanks(authorRaw.replace(/\\and/g, '，'));
  var md = pre.match(/\\date\s*\{/);
  ctx.meta.date = null;
  if (md) { var e3 = braceEnd(pre, md.index + md[0].length - 1); if (e3 > 0) ctx.meta.date = pre.slice(md.index + md[0].length, e3); }
  // elegantpaper 类模板把关键词/单位写在导言，随摘要与标题带显示
  var mkw = pre.match(/\\keywords\s*\{/);
  if (mkw) { var e4 = braceEnd(pre, mkw.index + mkw[0].length - 1); if (e4 > 0) ctx.meta.keywords = pre.slice(mkw.index + mkw[0].length, e4); }
  var minst = pre.match(/\\institute\s*\{/);
  // 写在 \author{…} 里的 \institute 随作者块渲染，不再单独显示一遍
  if (minst && !/\\institute(?![A-Za-z])/.test(authorRaw)) {
    var e5 = braceEnd(pre, minst.index + minst[0].length - 1);
    if (e5 > 0) ctx.meta.institute = pre.slice(minst.index + minst[0].length, e5);
  }

  var dcls = readDocumentclass(pre);
  var layout = dcls ? resolveLayout(dcls.cls, dcls.options) : FALLBACK;
  ctx.meta.layout = layout;
  ctx.meta.ctex = layout.family === 'ctex';
  ctx.meta.twocolumn = layout.columns === 2;
  if (layout.family === 'ieee') {
    ctx.meta.authorBlocks = parseAuthorBlocks(authorRaw);
    ctx.meta.thanks = collectThanks(authorRaw).concat(collectThanks(ctx.meta.title));
  }
  // \markboth{左页眉}{右页眉}：期刊版式在标题带上方的_running head_
  var mb = pre.match(/\\markboth\s*/);
  if (mb) {
    var hl = readGroup(pre, mb.index + mb[0].length);
    var hr = hl ? readGroup(pre, hl.end + 1) : null;
    if (hl && hr) ctx.meta.heads = { left: hl.text, right: hr.text };
  }
  var spn = pre.match(/\\(?:IEEE)?specialpapernotice\s*\{/);
  if (spn) { var e4 = braceEnd(pre, spn.index + spn[0].length - 1); if (e4 > 0) ctx.meta.notice = pre.slice(spn.index + spn[0].length, e4); }
}

// IEEEtran 作者带：\and 分作者，块内 \authorblockN{} 姓名、\authorblockA{} 单位（可多段）
function parseAuthorBlocks(raw) {
  var parts = [], cur = '', depth = 0;
  for (var i = 0; i < raw.length; i++) {
    var c = raw.charAt(i);
    if (c === '\\') {
      if (!depth && /^\\and(?![A-Za-z])/.test(raw.slice(i))) { parts.push(cur); cur = ''; i += 3; continue; }
      cur += c + (raw.charAt(i + 1) || ''); i++; continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    cur += c;
  }
  parts.push(cur);
  var blocks = [];
  parts.forEach(function (p) {
    if (!p.replace(/[{}\s\\]/g, '')) return;
    var block = { name: '', affils: [], raw: p };
    var re = /\\(?:IEEE)?authorblock([NA])\s*\{/g, m;
    while ((m = re.exec(p))) {
      var be = braceEnd(p, m.index + m[0].length - 1);
      if (be < 0) { continue }
      var text = p.slice(m.index + m[0].length, be);
      if (m[1] === 'N') block.name = block.name ? block.name + ', ' + text : text;
      else block.affils.push(text);
      re.lastIndex = be;
    }
    block.name = stripThanks(block.name);
    block.affils = block.affils.map(stripThanks);
    if (!block.name && !block.affils.length) { block.name = stripThanks(p).trim(); }
    blocks.push(block);
  });
  return blocks;
}

function collectThanks(raw) {
  var out = [], re = /\\thanks\s*\{/g, m;
  while ((m = re.exec(raw))) {
    var be = braceEnd(raw, m.index + m[0].length - 1);
    if (be < 0) break;
    out.push(raw.slice(m.index + m[0].length, be));
    re.lastIndex = be;
  }
  return out;
}

// 抹掉 \thanks{...}（按括号配平，内部还能有 \cite{}）
function stripThanks(text) {
  var res = '', i = 0;
  while (i < text.length) {
    var m = /\\thanks\s*\{/.exec(text.slice(i));
    if (!m) { res += text.slice(i); break; }
    var start = i + m.index;
    var e = braceEnd(text, start + m[0].length - 1);
    res += text.slice(i, start);
    i = e < 0 ? text.length : e + 1;
  }
  return res;
}

// ---------------- 换行 \\[<dim>] ----------------
// TeX 长度 → CSS 长度；em/ex 交给浏览器按当前字号解析，其余按 96dpi 折算，无单位按 sp
// 只校验形状不校验量级时，p{9999999in} 会原样进 style 变成 width:959999904px，
// 整张表把预览撑成一屏空白。夹到 ±20000px / ±100em（负值是 \vspace 的合法写法，保留）。
var CSS_PX_MAX = 20000, CSS_EM_MAX = 100;
function clampLen(v, hi) { return Math.min(hi, Math.max(-hi, v)); }
function texDimCss(raw) {
  var m = String(raw == null ? '' : raw).trim().match(/^(-?[\d.]+)\s*([a-zA-Z]+)?$/);
  if (!m) return null;
  var v = parseFloat(m[1]);
  if (!isFinite(v)) return null;
  var u = (m[2] || 'sp').toLowerCase();
  if (u === 'em' || u === 'ex') return (+clampLen(v, CSS_EM_MAX).toFixed(3)) + u;
  var px = { pt: 1.33, bp: 1.33, in: 96, cm: 37.8, mm: 3.78, dd: 1.42, cc: 17.05, sp: 0.00002 }[u];
  if (typeof px !== 'number') return null;
  return (+clampLen(v * px, CSS_PX_MAX).toFixed(2)) + 'px';
}

// s[pos] 起是紧跟 \\ 的可选长度参数；返回 { css, next }，非长度参数不吞掉（保持原样）
function breakSpace(s, pos) {
  var opt = readOpt(s, pos);
  if (!opt) return null;
  var css = texDimCss(opt.text);
  if (!css) return null;
  return { css: css, next: opt.closeIdx + 1 };
}

// ---------------- 正文流式渲染 ----------------
// 返回 HTML；块级与段落自动分组。inlineMode=true 时不产生 <p> 段落（用于宏展开/标题/题注）
// 递归深度封顶：\textbf{ 套 2000 层实测把 JS 栈打爆（RangeError），App 捕获后整篇预览
// 只剩一个「渲染出错」框。超限的这一段按纯文本排，其余正文照旧可读。
var MAX_FLOW_DEPTH = 200, flowDepth = 0;
function renderFlow(str, ctx, base, isTop, inlineMode) {
  if (flowDepth >= MAX_FLOW_DEPTH) {
    ctx.warn(t('render.tooDeep', { n: MAX_FLOW_DEPTH }), base, 'structure');
    return typesetText(str);
  }
  flowDepth++;
  try { return flowInner(str, ctx, base, isTop, inlineMode); }
  finally { flowDepth--; }
}

function flowInner(str, ctx, base, isTop, inlineMode) {
  var tokens = [];  // {block:bool, html}
  var i = 0, n = str.length;
  var inlineBuf = '';
  var paraStart = null;  // 当前段落起始的源码绝对偏移，写入 <p data-off> 供预览点击回跳
  var envPairs = null;   // 环境配对表：按帧惰性建一次，见 matchEnvs
  function touch() { if (paraStart === null) paraStart = base + i; }
  function flushP() {
    if (inlineMode) {
      if (inlineBuf.replace(/<[^>]*>/g, '').trim() || inlineBuf.trim()) tokens.push({ block: false, html: inlineBuf });
      inlineBuf = '';
      return;
    }
    if (inlineBuf.replace(/<[^>]*>/g, '').trim()) tokens.push({ block: false, html: '<p' + (paraStart != null ? ' data-off="' + paraStart + '"' : '') + '>' + inlineBuf + '</p>' });
    else if (inlineBuf.trim()) tokens.push({ block: false, html: inlineBuf });
    inlineBuf = '';
    paraStart = null;
  }

  while (i < n) {
    var c = str.charAt(i);

    // 空行 -> 段落断
    if (c === '\n') {
      var j = i;
      while (j < n && /\s/.test(str.charAt(j))) j++;
      if (str.charAt(j) === '\n' || /\n\s*\n/.test(str.slice(i, j + 1)) || (j > i + 1 && i === 0)) {
        // 连续空白含两个以上换行 → 分段
        if (/\n\s*\n/.test(str.slice(i, j + 2)) || (str.slice(i, j + 1).match(/\n/g) || []).length >= 2) {
          flushP(); i = j; continue;
        }
      }
      inlineBuf += ' '; i++; continue;
    }

    // 数学
    if (c === '$') {
      if (str.substr(i, 2) === '$$') {
        var e = findMathEnd(str, i + 2, '$$');
        if (e > 0) {
          flushP();
          tokens.push({ block: true, html: withOff('<div class="equation">' + renderMath(expandMacros(str.slice(i + 2, e), ctx.macros, 0), true, ctx, katexMacrosOf(ctx), base + i) + '</div>', base + i) });
          i = e + 2; continue;
        }
      } else if (str.charAt(i + 1) && str.charAt(i + 1) !== '$') {
        var e2 = findMathEnd(str, i + 1, '$');
        if (e2 > 0) {
          touch(); inlineBuf += renderMath(expandMacros(str.slice(i + 1, e2), ctx.macros, 0), false, ctx, katexMacrosOf(ctx), base + i);
          i = e2 + 1; continue;
        }
      }
    }
    if (c === '\\' && str.substr(i, 2) === '\\[') {
      var e3 = findMathEnd(str, i + 2, '\\]');
      if (e3 > 0) {
        flushP();
        tokens.push({ block: true, html: withOff('<div class="equation">' + renderMath(expandMacros(str.slice(i + 2, e3), ctx.macros, 0), true, ctx, katexMacrosOf(ctx), base + i) + '</div>', base + i) });
        i = e3 + 2; continue;
      }
    }
    if (c === '\\' && str.substr(i, 2) === '\\(') {
      var e4 = findMathEnd(str, i + 2, '\\)');
      if (e4 > 0) {
        touch(); inlineBuf += renderMath(expandMacros(str.slice(i + 2, e4), ctx.macros, 0), false, ctx, katexMacrosOf(ctx), base + i);
        i = e4 + 2; continue;
      }
    }

    // 环境（\begin 与 { 之间的空格是合法 TeX，配对表按原样保留那种写法）
    if (c === '\\' && str.substr(i, 6) === '\\begin') {
      // 只认锚定在 i 处的配对：\beginfoo{x} 这类命令名不在表里，走命令分支，
      // 不 then 把中间正文整段吞掉
      if (!envPairs) envPairs = matchEnvs(str);
      var probe = envPairs.get(i);
      if (probe) {
        flushP();
        tokens.push({ block: true, html: withOff(renderEnv(probe, ctx, base + probe.innerStart), base + i) });
        i = probe.outerEnd; continue;
      }
    }

    // 命令
    if (c === '\\') {
      var vb = verbAt(str, i);
      if (vb) { touch(); inlineBuf += renderVerb(vb); i = vb.next; continue; }
      var cmdM = str.slice(i, i + 32).match(/^\\([A-Za-z]+)\*?/);
      if (cmdM) {
        var r = handleCommand(cmdM[1], str, i, ctx, base, tokens, flushP);
        if (r === null) { ctx.warn(t('render.unsupportedCommand', { name: cmdM[1] }), base + i, 'command'); touch(); inlineBuf += esc(cmdM[0]); i += cmdM[0].length; continue; }
        var cmdOff = base + i;
        if (typeof r === 'number') { i = r; continue; }
        if (r.html !== undefined && !r.block) touch();
        i = r.next; if (r.html !== undefined) { if (r.block) { flushP(); tokens.push({ block: true, html: withOff(r.html, cmdOff) }); } else inlineBuf += r.html; }
        continue;
      }
      // \{ \} \\ \% 等
      if (str.substr(i, 2) === '\\\\') {
        var brk = breakSpace(str, i + 2);
        // \\[<dim>] 的额外间距用零高块元素的 margin-top 表达，负值可上移
        var brHtml = '<br/>' + (brk ? '<span class="brk-space" style="display:block;height:0;margin-top:' + brk.css + '"></span>' : '');
        if (inlineMode) { touch(); inlineBuf += brHtml; }
        else { flushP(); tokens.push({ block: true, html: withOff(brHtml, base + i) }); }
        i = brk ? brk.next : i + 2; continue;
      }
      var sp = str.substr(i, 2);
      if (sp === '\\%' || sp === '\\&' || sp === '\\#' || sp === '\\_' || sp === '\\$') { touch(); inlineBuf += esc(sp[1]); i += 2; continue; }
      if (sp === '\\{' || sp === '\\}') { touch(); inlineBuf += esc(sp[1]); i += 2; continue; }
      i++; continue;
    }

    // 文本（展开宏 → 排版细节）
    var next = i + 1;
    while (next < n && '$\\%\n'.indexOf(str.charAt(next)) < 0) next++;
    touch(); inlineBuf += typesetText(expandMacros(str.slice(i, next), ctx.macros, 0));
    i = next;
  }
  flushP();

  // 顶层：包装成 article 容器由调用方处理
  return tokens.map(function (t) { return t.html; }).join('\n');
}

function katexMacrosOf(ctx) {
  if (ctx._katexMacros) return ctx._katexMacros;
  // KaTeX 不认 \mbox 与 booktabs 横线：前者按 \text 排，后者在数学 array 里画 \hline，
  // 否则会渲染成一串红色未知命令字母。文档自定义宏优先级更高。
  var m = { '\\mbox': '\\text', '\\toprule': '\\hline', '\\midrule': '\\hline', '\\bottomrule': '\\hline' };
  Object.keys(ctx.macros).forEach(function (n) { m['\\' + n] = ctx.macros[n].body; });
  ctx._katexMacros = m;
  return m;
}

// 文本排版细节（引号/破折号/波浪号/裸花括号）
function typesetText(t) {
  var s = esc(t);
  // \u5b57\u7b26\u7c7b\u91cc\u6392\u9664\u53cd\u5f15\u53f7\u662f\u5fc5\u987b\u7684\uff1a\u53ea\u5199 ([^']*) \u7684\u8bdd\uff0c\u4e00\u4e32\u8fde\u7eed\u53cd\u5f15\u53f7\uff08\u6bcf\u4e2a\u4f4d\u7f6e\u90fd\u80fd
  // \u8d77\u624b ``\uff09\u4f1a\u8ba9\u6bcf\u4e2a\u8d77\u70b9\u90fd\u628a\u4f59\u6587\u626b\u4e24\u904d\uff0c\u5b9e\u6d4b 60KB \u53cd\u5f15\u53f7\u4e32\u8981 1.6s\uff1b\u6392\u6389\u53cd\u5f15\u53f7\u540e\u9010\u4f4d\u7f6e
  // \u7acb\u523b\u5931\u8d25\uff0c\u540c\u89c4\u6a21 1ms \u5185\u3002\u4ee3\u4ef7\u662f ``a`b'' \u8fd9\u79cd\u5f15\u53f7\u5185\u5d4c\u88f8\u53cd\u5f15\u53f7\u4e0d\u518d\u8f6c\u6210\u5f2f\u5f15\u53f7\u2014\u2014
  // LaTeX \u91cc\u672c\u6765\u4e5f\u5199\u4e0d\u51fa\u88f8\u53cd\u5f15\u53f7\uff0c\u53ef\u63a5\u53d7\u3002
  s = s.replace(/``([^'`]*)''/g, '\u201c$1\u201d');
  s = s.replace(/`([^`']*)'/g, '\u2018$1\u2019');
  s = s.replace(/---/g, '\u2014').replace(/--/g, '\u2013');
  s = s.replace(/~/g, '\u00a0');
  s = s.replace(/[{}]/g, '');  // 分组花括号不显示
  return s;
}

// 引用占位符记下出处偏移：回填不到编号时，警告才知道该挂在哪一行
function refPlaceholder(ctx, at, key) {
  (ctx.refPos[key] || (ctx.refPos[key] = [])).push(at);
  return '\x00R:' + encodeURIComponent(key) + '\x00';
}

// ---------------- 命令处理 ----------------
// 返回: {next, html?, block?} | number(仅前移) | null(不支持)
function handleCommand(name, str, i, ctx, base, tokens, flushP) {
  var afterName = i + name.length + 1 + (str.charAt(i + name.length + 1) === '*' ? 1 : 0);
  var starred = str.charAt(i + name.length + 1) === '*';
  var g1, g2, o1;

  // 截断/坏文件里 braceEnd 会把每个 \xxx{ 候选一路扫到串尾：8000 处 \section{ 实测卡 4s。
  // 起点后面连一个 } 都没有的候选必然闭合不了，按帧水位直接判失败（见 lastCloseOf）。
  function G(pos) {
    var p = skipWs(str, pos);
    if (str.charAt(p) !== '{') return readGroup(str, pos);
    return lastCloseOf(str) <= p ? null : readGroup(str, pos);
  }

  // 宏命令：抓参数展开后递归渲染（保持外层偏移不变）
  if (ctx.macros[name]) {
    var mrec = ctx.macros[name];
    var pos = afterName, argsUsed = [], okArgs = true;
    for (var a = 0; a < mrec.argc; a++) {
      if (a === 0 && mrec.opt !== undefined && mrec.opt !== null) {
        if (str.charAt(skipWs(str, pos)) === '[') {
          var og = readOpt(str, pos);
          if (!og) { okArgs = false; break; }
          argsUsed.push(og.text); pos = og.closeIdx + 1;
        } else {
          argsUsed.push(mrec.opt);
        }
        continue;
      }
      var g0 = readGroup(str, pos);
      if (!g0) { okArgs = false; break; }
      argsUsed.push(g0.text); pos = g0.end + 1;
    }
    if (okArgs) {
      var body = mrec.body.replace(/#(\d)/g, function (_, d) { return argsUsed[+d - 1] !== undefined ? argsUsed[+d - 1] : ''; });
      // 自引用宏（\newcommand{\a}{\a}）会无限递归打穿整个预览；与 expandMacros
      // 同口径设深度上限，超限按空展开
      ctx.macroDepth = (ctx.macroDepth || 0) + 1;
      try {
        var mHtml = ctx.macroDepth > 12 ? '' : renderFlow(body, ctx, base + afterName, false, true);
        // 宏体整个是一个块（\newcommand{\myfig}{\begin{figure}…\end{figure}}、以 \begin{center}
        // 或 \section 开头）时按块交给外层：塞进 inlineBuf 会被外层裹进 <p>，浏览器解析
        // <p><figure> 时在 <figure> 前把 <p> 断开，后面那句 </p> 悬空丢弃——紧跟在
        // \myfig{…} 之后的正文段落结构就乱了。「首尾都是块级标签」才这样判，
        // 两头有行内内容（\textbf{…} 等）的宏照旧按行内处理
        var mTrim = mHtml.trim();
        var mBlock = /^<(?:figure|div|center|table|ul|ol|dl|blockquote|pre|h[1-6]|section|p|hr)\b/i.test(mTrim)
          && /<\/(?:figure|div|center|table|ul|ol|dl|blockquote|pre|h[1-6]|section|p)>$/i.test(mTrim);
        return { next: pos, html: mHtml, block: mBlock };
      } finally { ctx.macroDepth--; }
    }
  }

  switch (name) {
    // ---- 结构 ----
    case 'section': case 'subsection': case 'subsubsection': case 'paragraph': case 'subparagraph': {
      g1 = G(afterName);
      if (!g1) return null;
      var lvl = name === 'section' ? 1 : name === 'subsection' ? 2 : name === 'subsubsection' ? 3 : name === 'paragraph' ? 4 : 5;
      var num = '';
      // IEEEtran 的编号体系：I. / A) / 1)，与其他类的 1 / 1.1 / 1.1.1 不同
      var ieee = ctx.meta.layout.family === 'ieee';
      if (!starred && lvl <= 3) {
        if (lvl === 1) { ctx.counters.sec++; ctx.counters.subsec = 0; ctx.counters.subsubsec = 0; num = ctx.appendix ? toAlpha(ctx.counters.sec) : ieee ? toRoman(ctx.counters.sec) : ctx.counters.sec; }
        else if (lvl === 2) { ctx.counters.subsec++; ctx.counters.subsubsec = 0; num = ctx.appendix ? toAlpha(ctx.counters.sec) + '.' + ctx.counters.subsec : ieee ? String.fromCharCode(64 + ctx.counters.subsec) + ')' : ctx.counters.sec + '.' + ctx.counters.subsec; }
        else { ctx.counters.subsubsec++; num = ctx.appendix ? toAlpha(ctx.counters.sec) + '.' + ctx.counters.subsec + '.' + ctx.counters.subsubsec : ieee ? ctx.counters.subsubsec + ')' : ctx.counters.sec + '.' + ctx.counters.subsec + '.' + ctx.counters.subsubsec; }
      }
      var inner = renderFlow(g1.text, ctx, base + g1.start, false, true);
      var hid = 'h-' + ctx.headings.length;
      // 标题文本按纯文本交给目录/大纲（那边还会再 esc 一次）：渲染产物里的
      // &amp;/&quot; 不还原，用户在目录里看到的就是 &amp;amp; 这种双重转义
      ctx.headings.push({ level: lvl, num: num, text: decodeEnt(flattenMarks(stripTags(inner))), id: hid, offset: base + i });
      // 标题内的 \label
      labelsOf(g1.text).forEach(function (k) { ctx.labels[k] = num || ''; });
      var tag = lvl <= 3 ? 'h' + (lvl + 1) : 'p';
      var cls = lvl === 1 ? 'sec1' : lvl === 2 ? 'sec2' : lvl === 3 ? 'sec3' : lvl === 4 ? 'parag' : 'subparag';
      var secHtml = '<' + tag + ' id="' + hid + '" class="' + cls + '">' + (num ? '<span class="secnum">' + num + '</span> ' : '') + inner + '</' + tag + '>';
      // IEEE 期刊版式：标题/摘要/术语跨栏，正文从第一个 \section 起进入双栏
      if (ctx.meta.layout.spanHead && !ctx._colsMarked) { ctx._colsMarked = true; secHtml = '\x00COLS\x00' + secHtml; }
      return { next: g1.end + 1, block: true, html: secHtml };
    }
    case 'maketitle': return { next: afterName, block: true, html: renderTitleBlock(ctx) };
    case 'appendix':
      // 与 article/ctex 一致：附录起一级章节重新计数并改用 A/B/C，图、表编号不受影响
      ctx.appendix = true;
      ctx.counters.sec = 0; ctx.counters.subsec = 0; ctx.counters.subsubsec = 0;
      return afterName;
    case 'tableofcontents': return { next: afterName, block: true, html: '\x00TOC\x00' };
    case 'today': return { next: afterName, html: zhToday() };
    case 'newpage': case 'clearpage': return { next: afterName, block: true, html: '<div class="pagebreak"></div>' };
    case 'par': flushP(); return afterName;

    // ---- 文本格式 ----
    case 'textbf': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<strong>' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</strong>' };
    case 'bm': case 'boldsymbol': {
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, html: renderMath('\\boldsymbol{' + g1.text + '}', false, ctx, katexMacrosOf(ctx), base + g1.start) };
    }
    case 'textit': case 'emph': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<em>' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</em>' };
    case 'underline': case 'uline': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<u>' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</u>' };
    case 'uuline': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<u style="text-decoration-style:double;">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</u>' };
    case 'dashuline': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<u style="text-decoration-style:dashed;">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</u>' };
    case 'dotuline': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<u style="text-decoration-style:dotted;">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</u>' };
    case 'texttt': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<code>' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</code>' };
    case 'mbox': case 'hbox': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<span class="mbox">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>' };
    case 'fbox': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<span class="fbox">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>' };
    // \parbox[位置][高度][内高]{宽度}{内容}：定宽的段落盒子。宽度的三种写法都折成百分比
    // （\linewidth/\textwidth/\columnwidth 的 0.9 → 90%），绝对长度走 texDimCss。
    // 「图缺失」占位框、并排小段落、表格单元里的多行文字都靠它；以前落到「不支持的命令」，
    // 四个参数被当纯文本泄漏进正文。
    case 'parbox': case 'minipage': {
      var pbPos = afterName;
      // 0–3 个可选参数：位置(v/c/t/b)、总高、内高；minipage 的是 [位置]{宽度} + 可选[高度]
      while (true) {
        var pbO = readOpt(str, pbPos);
        if (!pbO) break;
        pbPos = pbO.closeIdx + 1;
      }
      g1 = G(pbPos); if (!g1) return null;
      g2 = G(g1.end + 1); if (!g2) return null;
      // 宽度：相对宽度（0.9\linewidth / \textwidth）折成百分比，与 \includegraphics 同一套换算；
      // 绝对长度交给 texDimCss（自带夹取）；认不出就不限宽，总比把宽度当正文排出来强
      var pbRaw = g1.text.trim();
      var pbFrac = pbRaw.match(/^([\d.]*)\\(linewidth|textwidth|columnwidth)$/);
      var pbCss = pbFrac ? Math.min(100, Math.max(0, (pbFrac[1] === '' ? 1 : parseFloat(pbFrac[1])) * 100)) + '%' : texDimCss(pbRaw);
      var pbStyle = pbCss ? ' style="display:inline-block;vertical-align:top;width:' + pbCss + ';max-width:100%;"' : '';
      return {
        next: g2.end + 1,
        html: '<span class="parbox"' + pbStyle + '>' + renderFlow(g2.text, ctx, base + g2.start, false, true) + '</span>'
      };
    }
    // \detokenize{…}：参数按字面输出（不展开宏、_ 不当成下标）。「图缺失」占位框里
    // 原样打出 label 名就是它；按纯文本排，只做最基础的排版替换
    case 'detokenize': {
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, html: esc(g1.text.replace(/\\([{}%#&_$])/g, '$1').replace(/[{}]/g, '')) };
    }
    case 'dots': case 'ldots': return { next: afterName, html: '\u2026' };
    case 'textsc': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<span class="smallcaps">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>' };
    case 'MakeLowercase': case 'MakeUppercase': {
      // 大小写变换作用在源码文本上（先变换再渲染），避免改写已生成的 HTML 标签
      g1 = G(afterName); if (!g1) return null;
      var cv = name === 'MakeLowercase' ? g1.text.toLowerCase() : g1.text.toUpperCase();
      return { next: g1.end + 1, html: renderFlow(cv, ctx, base + g1.start, false, true) };
    }
    case 'sout': case 'striked': case 'xout': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<s>' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</s>' };
    case 'hl': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<mark style="background-color:#ff0;padding:.1em .2em;border-radius:2px;">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</mark>' };
    case 'textsuperscript': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<sup>' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</sup>' };
    case 'textsubscript': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: '<sub>' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</sub>' };
    case 'footnote': case 'tablefootnote': {
      o1 = readOpt(str, afterName);
      var fnPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(fnPos); if (!g1) return null;
      var rawMark = o1 ? o1.text.trim() : null;
      var customFn = rawMark ? rawMark.replace(/^\\(?:star|ast)$/, '★').replace(/^\\(?:dag|dagger)$/, '†').replace(/^\\(?:ddag|ddagger)$/, '‡') : null;
      var fn = customFn || (++ctx.counters.footnote);
      ctx.footnotes.push({ n: fn, html: renderFlow(g1.text, ctx, base + g1.start, false, true) });
      return { next: g1.end + 1, html: '<sup class="fnref" id="fnr' + esc(fn) + '">' + esc(fn) + '</sup>' };
    }
    case 'underlinebar': return null;

    // ---- 引用 ----
    case 'ref': case 'pageref': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: refPlaceholder(ctx, base + i, g1.text.trim()) };
    case 'autoref': case 'cref': case 'Cref': {
      g1 = G(afterName); if (!g1) return null;
      var pre2 = name === 'Cref' ? esc(t('render.figure')) + ' ' : '';
      return { next: g1.end + 1, html: pre2 + refPlaceholder(ctx, base + i, g1.text.trim()) };
    }
    case 'figref': case 'tabref': {
      // elegantpaper 一类模板的带前缀引用：\figref → 图 n、\tabref → 表 n
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, html: esc(t(name === 'figref' ? 'render.figure' : 'render.table')) + '&nbsp;' + refPlaceholder(ctx, base + i, g1.text.trim()) };
    }
    case 'eqref': g1 = G(afterName); if (!g1) return null; return { next: g1.end + 1, html: esc(t('render.equation')) + '&nbsp;(' + refPlaceholder(ctx, base + i, g1.text.trim()) + ')' };
    case 'cite': case 'citep': case 'citet': case 'citealp': case 'parencite': case 'autocite': case 'textcite': case 'citeauthor': case 'citeyear': case 'citeyearpar': case 'citealt': {
      var cpos = afterName;
      var oFirst = readOpt(str, cpos);
      var prenote = '', postnote = '';
      if (oFirst) {
        cpos = oFirst.closeIdx + 1;
        var oSecond = readOpt(str, cpos);
        if (oSecond) {
          prenote = oFirst.text.trim();
          postnote = oSecond.text.trim();
          cpos = oSecond.closeIdx + 1;
        } else {
          postnote = oFirst.text.trim();
        }
      }
      g1 = G(cpos); if (!g1) return null;
      var keys = g1.text.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      var parts = keys.map(function (k) { return '\x00C:' + encodeURIComponent(k) + '\x00'; });
      var notePre = prenote ? esc(prenote) + ' ' : '';
      var notePost = postnote ? ', ' + esc(postnote) : '';
      var citeBody = notePre + parts.join(',') + notePost;
      var isAuthorOnly = (name === 'citeauthor');
      return { next: g1.end + 1, html: isAuthorOnly ? '<span class="cite">' + citeBody + '</span>' : '<span class="cite">[' + citeBody + ']</span>' };
    }
    case 'label': g1 = G(afterName); if (g1) { /* 编号由所属环境处理，单独出现忽略 */ return g1.end + 1; } return afterName;
    case 'caption': case 'caption*': {
      // 编号与显示由 figure/table 环境负责，这里吞掉（含可选短标题）
      var capOpt = readOpt(str, afterName);
      var capPos = capOpt ? capOpt.closeIdx + 1 : afterName;
      g1 = G(capPos);
      if (g1) return g1.end + 1;
      return afterName;
    }
    case 'url': {
      g1 = G(afterName); if (!g1) return null;
      var cleanUrl = g1.text.replace(/\\([{}%#&_$])/g, '$1');
      var uUrl = safeUrl(cleanUrl);
      return { next: g1.end + 1, html: uUrl
        ? '<a href="' + esc(uUrl) + '" target="_blank" rel="noopener">' + esc(cleanUrl) + '</a>'
        : esc(cleanUrl) };
    }
    case 'email': {
      g1 = G(afterName); if (!g1) return null;
      var addr = g1.text.trim();
      return { next: g1.end + 1, html: '<a class="doc-email" href="mailto:' + esc(addr) + '">' + esc(addr) + '</a>' };
    }
    case 'keywords': {
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, block: true, html: keywordsHtml(g1.text, ctx) };
    }
    case 'institute': {
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, block: true, html: '<div class="doc-institute">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</div>' };
    }
    case 'hologo': {
      // 只是把 logo 名按普通文本排（XeLaTeX 之类），不做连字图形
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, html: renderFlow(g1.text, ctx, base + g1.start, false, true) };
    }
    case 'version': { var gv = G(afterName); return gv ? gv.end + 1 : afterName; }
    case 'appendixpage': case 'addappheadtotoc': case 'printbibliography': case 'listoffigures': case 'listoftables': {
      // 目录/文献由应用自己的环境负责，这些开关不产出内容（可选参数一并吞掉）
      var so = readOpt(str, afterName);
      return so ? so.closeIdx + 1 : afterName;
    }
    case 'nocite': {
      // \nocite{key,…} / \nocite{*}：把未引用的文献也列进参考文献表，本身不产出内容。
      // 必选参数是文献键，不吞掉就会当正文泄漏出来
      var nc = G(afterName);
      return nc ? nc.end + 1 : afterName;
    }
    case 'href': {
      g1 = G(afterName); g2 = G(g1 ? g1.end + 1 : afterName);
      if (!g1 || !g2) return null;
      var uHref = safeUrl(g1.text.replace(/\\([{}%#&_$])/g, '$1'));
      var label = renderFlow(g2.text, ctx, base + g2.start, false, true);
      return { next: g2.end + 1, html: uHref
        ? '<a href="' + esc(uHref) + '" target="_blank" rel="noopener">' + label + '</a>'
        : label };
    }

    // ---- 导言命令写在正文里（\begin{document} 之后的 \title/\author/\date） ----
    case 'title': case 'author': case 'date': {
      o1 = readOpt(str, afterName);
      g1 = G(o1 ? o1.closeIdx + 1 : afterName);
      if (!g1) return null;
      if (name === 'title') ctx.meta.title = g1.text;
      else if (name === 'date') ctx.meta.date = g1.text;
      else {
        ctx.meta.author = stripThanks(g1.text.replace(/\\and/g, '，'));
        if (ctx.meta.layout.family === 'ieee') {
          ctx.meta.authorBlocks = parseAuthorBlocks(g1.text);
          ctx.meta.thanks = ctx.meta.thanks.concat(collectThanks(g1.text));
        }
      }
      return g1.end + 1;
    }
    case 'affil': {
      o1 = readOpt(str, afterName);
      var afPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(afPos); if (!g1) return null;
      var markHtml = o1 ? '<sup class="affil-mark">' + esc(o1.text.trim()) + '</sup> ' : '';
      return { next: g1.end + 1, block: true, html: '<div class="doc-affil">' + markHtml + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</div>' };
    }

    // ---- IEEEtran 版式 ----
    case 'IEEEPARstart': {
      g1 = G(afterName); g2 = G(g1 ? g1.end + 1 : afterName);
      if (!g1 || !g2) return null;
      return { next: g2.end + 1, html: '<span class="ieeepar"><span class="ieeepar-c">' + esc(g1.text.trim()) +
        '</span><span class="ieeepar-w">' + renderFlow(g2.text, ctx, base + g2.start, false, true) + '</span></span>' };
    }
    case 'authorblockN': case 'IEEEauthorblockN': case 'authorblockA': case 'IEEEauthorblockA': {
      g1 = G(afterName); if (!g1) return null;
      var kind = /N$/.test(name) ? 'au-name' : 'au-affil';
      return { next: g1.end + 1, html: '<span class="' + kind + '">' + renderFlow(stripThanks(g1.text), ctx, base + g1.start, false, true) + '</span>' };
    }
    case 'IEEEauthorrefmark': case 'authorrefmark': {
      g1 = G(afterName); if (!g1) return null;
      var marks = ['*', '†', '‡', '#', '**', '††', '‡‡', '§', '¶', '*#', '##', '***'];
      var mi = parseInt(g1.text.trim(), 10);
      return { next: g1.end + 1, html: '<sup class="au-mark">' + esc(marks[mi - 1] || g1.text.trim()) + '</sup>' };
    }
    case 'IEEEmembership': {
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, html: '<span class="au-member">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>' };
    }
    case 'markboth': {
      g1 = G(afterName); g2 = G(g1 ? g1.end + 1 : afterName);
      if (!g1 || !g2) return null;
      ctx.meta.heads = { left: g1.text, right: g2.text };
      return g2.end + 1;
    }
    case 'specialpapernotice': case 'IEEEspecialpapernotice': {
      g1 = G(afterName); if (!g1) return null;
      ctx.meta.notice = g1.text;
      return g1.end + 1;
    }
    case 'thanks': {
      // 标题带的 \thanks 由导言解析收集；出现在正文时按脚注处理
      g1 = G(afterName); if (!g1) return null;
      ctx.counters.footnote++;
      var thk = ctx.counters.footnote;
      ctx.footnotes.push({ n: thk, html: renderFlow(g1.text, ctx, base + g1.start, false, true) });
      return { next: g1.end + 1, html: '<sup class="fnref" id="fnr' + thk + '">' + thk + '</sup>' };
    }
    // 声明/锁定类命令：不产出可见内容，连参数一起吞掉，别混进「不支持的命令」警告
    case 'IEEEoverridecommandlockouts': case 'IEEEpubidadjcol': case 'IEEEcodenull': case 'IEEEnoheadbothpages': case 'IEEEallowmathtextinbibitem':
      return afterName;
    case 'IEEEpubid': case 'IEEEtriggeratref': case 'IEEEtriggercmdref': case 'IEEEcompsocitemizethanks': case 'IEEEcompsoctitleabstractindextext': case 'IEEEtitleabstractindextext': case 'IEEEdisplaynotcompsoctitleabstractindextext': case 'IEEEaftertitletext':
      { var gsk = G(afterName); return gsk ? gsk.end + 1 : afterName; }

    // ---- 版面（忽略类） ----
    case 'centering': case 'raggedright': case 'raggedleft': case 'noindent': case 'indent':
    case 'small': case 'large': case 'Large': case 'LARGE': case 'huge': case 'Huge': case 'footnotesize': case 'scriptsize': case 'normalsize': case 'linespread': case 'setlength': case 'addtolength': case 'vspace': case 'hspace': case 'hspace*': case 'vspace*': case 'graphicspath': case 'captionsetup': case 'pagestyle': case 'thispagestyle': case 'usetikzlibrary': case 'usepackage': case 'RequirePackage': case 'documentclass': case 'definecolor': case 'input': case 'include': case 'renewcommand': case 'newcommand': case 'providecommand': case 'def': case 'bibliographystyle': case 'bibliography': case 'setcounter': case 'addtocounter': case 'captionof': case 'floatname': case 'nolinebreak': case 'linebreak': case 'pagebreak': case 'nopagebreak': case 'kern': case 'hfill': case 'vfill': case 'strut': case 'obeyspaces': case 'ttfamily': case 'bfseries': case 'itshape': case 'normalfont': case 'textnormal': case 'textwidth': case 'columnwidth': case 'linewidth': case 'DeclareMathOperator': {
      if (name === 'usepackage' || name === 'RequirePackage' || name === 'documentclass') {
        var po = readOpt(str, afterName);
        var pg = G(po ? po.closeIdx + 1 : afterName);
        return pg ? pg.end + 1 : (po ? po.closeIdx + 1 : afterName);
      }
      // 宏定义：消费宏名、可选参数及宏体，防止定义语法源码泄漏到正文
      if (name === 'newcommand' || name === 'renewcommand' || name === 'providecommand' || name === 'def') {
        var pDef = afterName;
        var gName = G(pDef);
        if (gName) pDef = gName.end + 1;
        else {
          var wsP = skipWs(str, pDef);
          if (str.charAt(wsP) === '\\') {
            var mId = str.slice(wsP).match(/^\\([A-Za-z]+)/);
            if (mId) pDef = wsP + mId[0].length;
          }
        }
        var oArg = readOpt(str, pDef);
        if (oArg) {
          pDef = oArg.closeIdx + 1;
          var oDefVal = readOpt(str, pDef);
          if (oDefVal) pDef = oDefVal.closeIdx + 1;
        }
        var gBody = G(pDef);
        if (gBody) pDef = gBody.end + 1;
        return pDef;
      }
      // 2 参数宏（或 1 可选 + 2 必选）：例如 setlength, definecolor, captionof, DeclareMathOperator
      if (name === 'setlength' || name === 'addtolength' || name === 'definecolor' || name === 'captionof' || name === 'floatname' || name === 'DeclareMathOperator') {
        var p2 = afterName;
        var op2 = readOpt(str, p2); if (op2) p2 = op2.closeIdx + 1;
        var gA = G(p2); if (gA) { p2 = gA.end + 1; var gB = G(p2); if (gB) p2 = gB.end + 1; }
        return p2;
      }
      // 1 参数宏（可能带可选参数）：例如 vspace, hspace, linespread, pagestyle, usetikzlibrary, input, setcounter, bibliography 等
      if (name === 'vspace' || name === 'hspace' || name === 'vspace*' || name === 'hspace*' || name === 'linespread' || name === 'pagestyle' || name === 'thispagestyle' || name === 'usetikzlibrary' || name === 'input' || name === 'include' || name === 'graphicspath' || name === 'captionsetup' || name === 'setcounter' || name === 'addtocounter' || name === 'bibliographystyle' || name === 'bibliography') {
        var po1 = readOpt(str, afterName);
        var pg1 = G(po1 ? po1.closeIdx + 1 : afterName);
        return pg1 ? pg1.end + 1 : (po1 ? po1.closeIdx + 1 : afterName);
      }
      return afterName;
    }

    // ---- 表格横线 ----
    // 行首的 \hline/\toprule/… 由 renderTabular 提取成 tr 类名；出现在别处（单元格内、
    // 表格环境降级后）只吞掉参数，不显示成文字
    case 'hline': case 'toprule': case 'midrule': case 'bottomrule':
      return afterName;
    case 'cline': case 'cmidrule': {
      var rp = afterName;
      if (str.charAt(rp) === '(') { var rc = str.indexOf(')', rp); if (rc >= 0) rp = rc + 1; }
      var rg = G(rp);
      return rg ? rg.end + 1 : rp;
    }

    case 'endfirsthead': case 'endhead': case 'endfoot': case 'endlastfoot':
      // longtable 的分页标记：表体切分后残留的标记不产出内容
      return afterName;
    case 'item': return { next: afterName }; // 由列表环境处理，不应到这里
    // \IfFileExists{文件名}{存在}{不存在}：近似预览是同步渲染，查不了磁盘。两支里只要
    // 「存在」支是 \includegraphics 探测扩展名的写法（arXiv 类模板的 \paperfig 即如此：
    // 嵌套四层依次试 .png/.pdf/.jpg/.jpeg），就把两支都交给产物——图上挂 data-if-file，
    // 备用支的 HTML 存进 data-if-missing；PreviewPane 解析图片时文件在就显示图，不在就
    // 原地换成备用支（嵌套时那又是一张待判定的图，于是逐层落到能找到的那一层）。
    // 以前这里落到「不支持的命令」：宏体里的 \IfFileExists 被当纯文本排进正文，
    // 而四层嵌套的备用支连同里面的图一起被整段吞掉——既报错又丢图。
    case 'IfFileExists': {
      g1 = G(afterName);
      var gT = G(g1 ? g1.end + 1 : afterName);
      var gF = G(gT ? gT.end + 1 : 0);
      if (!g1 || !gT) return null;
      var probe = expandMacros(gT.text, ctx.macros, 0).replace(/^\s+/, '');
      if (/^\\includegraphics(?![A-Za-z])/.test(probe)) {
        var ifMissing = gF ? ' data-if-missing="' + esc(renderFlow(gF.text, ctx, base + gF.start, false, true)) + '"' : '';
        return {
          next: gF ? gF.end + 1 : gT.end + 1,
          html: '<img class="includegraphics if-file" src="' + esc(localAssetPath(g1.text.trim()) || normUrl(g1.text)) + '" alt="' + esc(g1.text.trim()) + '" data-if-file="1"' + ifMissing + ' />'
        };
      }
      // 其余用途（条件加载宏包、按文件切换版式）同步判不了：按「文件存在」走真支，
      // 并明说这是近似——静默选一支等于替用户改了文档
      ctx.warn(t('render.ifFileApprox'), base + i, 'command');
      return { next: (gF ? gF.end + 1 : gT.end + 1), html: renderFlow(gT.text, ctx, base + gT.start, false, true) };
    }
    case 'includegraphics': {
      o1 = readOpt(str, afterName);
      g1 = G(o1 ? o1.closeIdx + 1 : afterName);
      if (!g1) return null;
      var wstyle = '';
      if (o1) {
        var wm = o1.text.match(/width\s*=\s*([\d.]*\\(?:textwidth|linewidth|columnwidth)|[\d.]+(?:cm|mm|pt|in))/);
        if (wm) {
          // 数值自己折算也要夹：这里绕过了 texDimCss 的 clampLen，
          // \includegraphics[width=99999999cm] 会产出 width:3779999962px 把预览撑白
          var frac = wm[1].match(/^([\d.]*)\\(textwidth|linewidth|columnwidth)/);
          if (frac) {
            var f = frac[1] === '' ? 1 : parseFloat(frac[1]);
            wstyle = ' style="width:' + (isFinite(f) ? Math.min(100, Math.max(0, f * 100)) : 100) + '%"';
          } else {
            var px = { cm: 37.8, mm: 3.78, pt: 1.33, in: 96 };
            var um = wm[1].match(/^([\d.]+)(cm|mm|pt|in)/);
            var upx = um ? +um[1] * px[um[2]] : NaN;
            if (um) wstyle = ' style="width:' + (isFinite(upx) ? Math.min(CSS_PX_MAX, Math.max(0, upx)) : 0) + 'px"';
          }
        }
      }
      var gsrc = localAssetPath(g1.text);
      if (!gsrc) return { next: g1.end + 1, html: '<span class="graphics-blocked" title="' + esc(normUrl(g1.text)) + '">' + esc(normUrl(g1.text)) + '</span>' };
      return { next: g1.end + 1, html: '<img class="includegraphics" src="' + esc(gsrc) + '" alt="' + esc(g1.text) + '"' + wstyle + '/>' };
    }
    case 'rule': { g1 = G(afterName); g2 = G(g1 ? g1.end + 1 : 0); if (!g1 || !g2) return null; return { next: g2.end + 1, html: '<span class="rule-bar"></span>' }; }
    case 'quad': case 'qquad': return { next: afterName, html: '&emsp;' };
    case 'LaTeX': return { next: afterName, html: 'LaTeX' };
    case 'TeX': return { next: afterName, html: 'TeX' };
    case 'text': { g1 = G(afterName); if (g1) return { next: g1.end + 1, html: esc(g1.text) }; return null; }

    // ---- 定理与证明辅助 ----
    case 'newtheorem': {
      var npos = afterName;
      var ng1 = G(npos);
      if (ng1) {
        npos = ng1.end + 1;
        var no1 = readOpt(str, npos);
        if (no1) npos = no1.closeIdx + 1;
        var ng2 = G(npos);
        if (ng2) {
          npos = ng2.end + 1;
          var no2 = readOpt(str, npos);
          if (no2) npos = no2.closeIdx + 1;
        }
      }
      return npos;
    }
    case 'theoremstyle': {
      var tg = G(afterName);
      return tg ? tg.end + 1 : afterName;
    }
    case 'qed': case 'qedhere': {
      var qedSym = ctx.inIeeeProof ? '&#8718;' : '&#9633;';
      return { next: afterName, html: '<span class="proof-qed">' + qedSym + '</span>' };
    }

    // ---- 表格进阶 (makecell / thead / diagbox) ----
    case 'makecell': case 'thead': {
      o1 = readOpt(str, afterName);
      var mcPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(mcPos);
      if (!g1) return null;
      var mcAlign = '';
      if (o1) {
        var al = o1.text.trim();
        if (al.indexOf('l') >= 0) mcAlign = 'text-align:left;';
        else if (al.indexOf('r') >= 0) mcAlign = 'text-align:right;';
        else if (al.indexOf('c') >= 0) mcAlign = 'text-align:center;';
      }
      var mcInner = renderFlow(g1.text, ctx, base + g1.start, false, true);
      var isTh = name === 'thead';
      return {
        next: g1.end + 1,
        html: '<span class="makecell"' + (mcAlign ? ' style="' + mcAlign + '"' : '') + '>' +
          (isTh ? '<strong>' + mcInner + '</strong>' : mcInner) + '</span>'
      };
    }
    case 'diagbox': case 'slashbox': {
      o1 = readOpt(str, afterName);
      var dgPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(dgPos);
      if (!g1) return null;
      g2 = G(g1.end + 1);
      if (!g2) return null;
      var leftText = renderFlow(g1.text, ctx, base + g1.start, false, true);
      var rightText = renderFlow(g2.text, ctx, base + g2.start, false, true);
      return {
        next: g2.end + 1,
        html: '<span class="diagbox"><span class="diag-top-right">' + rightText + '</span><span class="diag-bot-left">' + leftText + '</span></span>'
      };
    }

    // ---- 子图与题注 (subfigure / subcaption) ----
    case 'subcaption': {
      o1 = readOpt(str, afterName);
      var scPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(scPos);
      if (!g1) return null;
      if (ctx.inSubfigure) {
        // 在 subfigure/subtable 环境内部，题注由外层环境统一抽取并在底部编号渲染，此处吞掉避免重复
        return g1.end + 1;
      }
      ctx.subfigCounter = (ctx.subfigCounter || 0) + 1;
      var scLetter = String.fromCharCode(96 + ctx.subfigCounter);
      var scLabel = '(' + scLetter + ')';
      return {
        next: g1.end + 1,
        html: '<div class="subfig-cap">' + scLabel + ' ' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</div>'
      };
    }
    case 'subfigure': case 'subcaptionbox': case 'subfloat': {
      var oMain = null;
      var spos = afterName;
      var oFirst = readOpt(str, spos);
      if (oFirst) {
        oMain = oFirst;
        spos = oFirst.closeIdx + 1;
        var oSecond = readOpt(str, spos);
        if (oSecond) {
          oMain = oSecond;
          spos = oSecond.closeIdx + 1;
        }
      }
      g1 = G(spos);
      if (!g1) return null;
      ctx.subfigCounter = (ctx.subfigCounter || 0) + 1;
      var sbLetter = String.fromCharCode(96 + ctx.subfigCounter);
      var sbLabel = '(' + sbLetter + ')';
      var parentNum = (ctx.counters.fig || ctx.counters.tab || '') + '';
      var subNum = parentNum ? parentNum + sbLetter : sbLabel;

      var subTextForLabels = (oMain ? oMain.text : '') + ' ' + g1.text;
      labelsOf(subTextForLabels).forEach(function (k) { ctx.labels[k] = subNum; });

      var sbBody = renderFlow(g1.text, ctx, base + g1.start, false, true);
      var sbCap = oMain ? '<div class="subfig-cap">' + sbLabel + ' ' + renderFlow(oMain.text, ctx, base + oMain.openIdx + 1, false, true) + '</div>' : '';
      return {
        next: g1.end + 1,
        html: '<div class="subfigure">' + sbBody + sbCap + '</div>'
      };
    }

    // ---- 算法伪代码指令 ----
    case 'Return': case 'RETURN':
      return { next: afterName, html: '<span class="alg-kw">return</span> ' };
    case 'Comment': case 'COMMENT': {
      g1 = G(afterName);
      if (!g1) return null;
      return {
        next: g1.end + 1,
        html: '<span class="alg-comment">&#9655;&nbsp;' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>'
      };
    }
    case 'Call': case 'CALL': {
      g1 = G(afterName);
      if (!g1) return null;
      g2 = G(g1.end + 1);
      if (!g2) return null;
      return {
        next: g2.end + 1,
        html: '<span class="alg-proc">' + esc(g1.text.trim()) + '</span>(' + renderFlow(g2.text, ctx, base + g2.start, false, true) + ')'
      };
    }
    // ---- 缩放容器 (graphicx: resizebox / scalebox) ----
    case 'resizebox': {
      var p1 = afterName;
      var gw = G(p1);
      if (!gw) return null;
      var gh = G(gw.end + 1);
      if (!gh) return null;
      var gc = G(gh.end + 1);
      if (!gc) return null;
      var resHtml = renderFlow(gc.text, ctx, base + gc.start, false);
      return { next: gc.end + 1, block: true, html: '<div class="resizebox" style="max-width:100%;overflow-x:auto;">' + resHtml + '</div>' };
    }
    case 'scalebox': {
      var p1 = afterName;
      var gs = G(p1);
      if (!gs) return null;
      var pos2 = gs.end + 1;
      var oOpt = readOpt(str, pos2);
      if (oOpt) pos2 = oOpt.closeIdx + 1;
      var gc2 = G(pos2);
      if (!gc2) return null;
      var scaleNum = parseFloat(gs.text.trim());
      var scaleStyle = isFinite(scaleNum) && scaleNum > 0 && scaleNum <= 2 ? 'transform:scale(' + scaleNum + ');transform-origin:top left;' : '';
      var resHtml2 = renderFlow(gc2.text, ctx, base + gc2.start, false);
      return { next: gc2.end + 1, block: true, html: '<div class="scalebox" style="max-width:100%;overflow-x:auto;' + scaleStyle + '">' + resHtml2 + '</div>' };
    }

    // ---- 文本颜色与高亮 (xcolor: textcolor / colorbox) ----
    case 'textcolor': {
      o1 = readOpt(str, afterName);
      var colPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(colPos);
      if (!g1) return null;
      g2 = G(g1.end + 1);
      if (!g2) return null;
      var colName = g1.text.trim();
      var txtHtml = renderFlow(g2.text, ctx, base + g2.start, false, true);
      return { next: g2.end + 1, html: '<span style="color:' + esc(colName) + '">' + txtHtml + '</span>' };
    }
    case 'colorbox': {
      o1 = readOpt(str, afterName);
      var cbPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(cbPos);
      if (!g1) return null;
      g2 = G(g1.end + 1);
      if (!g2) return null;
      var bgCol = g1.text.trim();
      var cbHtml = renderFlow(g2.text, ctx, base + g2.start, false, true);
      return { next: g2.end + 1, html: '<span style="background-color:' + esc(bgCol) + ';padding:.1em .3em;border-radius:2px;">' + cbHtml + '</span>' };
    }

    // ---- 物理量与国际单位 (siunitx: \SI, \num, \si, \ang) ----
    case 'SI': {
      o1 = readOpt(str, afterName);
      var siPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(siPos);
      if (!g1) return null;
      g2 = G(g1.end + 1);
      if (!g2) return null;
      var numPart = renderFlow(g1.text, ctx, base + g1.start, false, true);
      var unitPart = renderFlow(g2.text, ctx, base + g2.start, false, true);
      return { next: g2.end + 1, html: '<span class="si-quantity"><span class="si-num">' + numPart + '</span>&nbsp;<span class="si-unit">' + unitPart + '</span></span>' };
    }
    case 'num': {
      o1 = readOpt(str, afterName);
      var nmPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(nmPos);
      if (!g1) return null;
      return { next: g1.end + 1, html: '<span class="si-num">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>' };
    }
    case 'si': {
      o1 = readOpt(str, afterName);
      var uPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(uPos);
      if (!g1) return null;
      return { next: g1.end + 1, html: '<span class="si-unit">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>' };
    }
    case 'ang': {
      o1 = readOpt(str, afterName);
      var angPos = o1 ? o1.closeIdx + 1 : afterName;
      g1 = G(angPos);
      if (!g1) return null;
      return { next: g1.end + 1, html: '<span class="si-num">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '&deg;</span>' };
    }

    case 'gets':
      return { next: afterName, html: '&larr;' };
    case 'to':
      return { next: afterName, html: '&rarr;' };
    case 'TO':
      return { next: afterName, html: '<span class="alg-kw">to</span> ' };
    case 'downto': case 'DOWNTO':
      return { next: afterName, html: '<span class="alg-kw">downto</span> ' };
    case 'TRUE': case 'true':
      return { next: afterName, html: '<span class="alg-kw">true</span>' };
    case 'FALSE': case 'false':
      return { next: afterName, html: '<span class="alg-kw">false</span>' };
    case 'AND':
      return { next: afterName, html: '<span class="alg-kw">and</span>' };
    case 'OR':
      return { next: afterName, html: '<span class="alg-kw">or</span>' };
    case 'NOT':
      return { next: afterName, html: '<span class="alg-kw">not</span>' };
    case 'NULL': case 'NIL': case 'None':
      return { next: afterName, html: '<span class="alg-kw">null</span>' };
    case 'phantom': case 'hphantom': case 'vphantom': {
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, html: '<span class="tex-phantom" style="visibility:hidden;">' + renderFlow(g1.text, ctx, base + g1.start, false, true) + '</span>' };
    }
    case 'tnote': {
      g1 = G(afterName); if (!g1) return null;
      return { next: g1.end + 1, html: '<sup class="tnote">' + esc(g1.text.trim()) + '</sup>' };
    }
    case 'xspace':
      return { next: afterName, html: ' ' };
    case 'etal':
      return { next: afterName, html: '<em>et&nbsp;al.</em>' };
    case 'eg':
      return { next: afterName, html: '<em>e.g.</em>' };
    case 'ie':
      return { next: afterName, html: '<em>i.e.</em>' };
    case 'cf':
      return { next: afterName, html: '<em>cf.</em>' };
    case 'etc':
      return { next: afterName, html: '<em>etc.</em>' };
  }
  return null;
}

function stripTags(s) { return String(s).replace(/<[^>]*>/g, ''); }
// 与 esc 相反的那一步：把渲染产物里的实体还原回原文，供「当纯文本用」的地方（目录、大纲）
function decodeEnt(s) {
  return String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

// IEEEtran 一级章节用罗马数字
function toRoman(n) {
  var tab = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']], out = '';
  tab.forEach(function (p) { while (n >= p[0]) { out += p[1]; n -= p[0]; } });
  return out;
}

// \appendix 之后一级章节用字母（A / B / … / AA）
function toAlpha(n) {
  var out = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + (n - 1) % 26) + out;
  return out;
}

// 标题带：IEEEtran 按作者块排版（会议多栏、期刊居中），其余类沿用 title/author/date
function renderTitleBlock(ctx) {
  var L = ctx.meta.layout;
  var out = '<header class="titleblock">';
  if (L.heads && ctx.meta.heads) {
    out += '<div class="doc-heads"><span class="head-l">' + renderFlow(ctx.meta.heads.left, ctx, 0, false, true) +
      '</span><span class="head-r">' + renderFlow(ctx.meta.heads.right, ctx, 0, false, true) + '</span></div>';
  }
  if (ctx.meta.notice) out += '<div class="doc-notice">' + renderFlow(ctx.meta.notice, ctx, 0, false, true) + '</div>';
  out += '<h1 class="doc-title">' + (ctx.meta.title ? renderFlow(ctx.meta.title, ctx, 0, false, true) : esc(t('render.untitled'))) + '</h1>';
  if (L.authorLayout !== 'plain' && ctx.meta.authorBlocks.length) {
    out += '<div class="au-row au-' + L.authorLayout + '">' + ctx.meta.authorBlocks.map(function (b) {
      return '<div class="au-block">' +
        (b.name ? '<div class="au-name">' + renderFlow(b.name, ctx, 0, false, true) + '</div>' : '') +
        b.affils.map(function (a) { return '<div class="au-affil">' + renderFlow(a, ctx, 0, false, true) + '</div>'; }).join('') +
        '</div>';
    }).join('') + '</div>';
  } else if (ctx.meta.author) {
    out += '<div class="doc-author">' + renderFlow(ctx.meta.author, ctx, 0, false, true) + '</div>';
  }
  if (ctx.meta.thanks.length) {
    out += '<div class="au-thanks">' + ctx.meta.thanks.map(function (x) { return '<p>' + renderFlow(x, ctx, 0, false, true) + '</p>'; }).join('') + '</div>';
  }
  if (ctx.meta.institute) out += '<div class="doc-institute">' + renderFlow(ctx.meta.institute, ctx, 0, false, true) + '</div>';
  if (L.family !== 'ieee' && ctx.meta.date) out += '<div class="doc-date">' + renderFlow(ctx.meta.date, ctx, 0, false, true) + '</div>';
  return out + '</header>';
}
// 关键词行：导言里的 \keywords 随摘要显示，正文里出现则就地显示
function keywordsHtml(text, ctx) {
  ctx._kwShown = true;
  return '<div class="doc-keywords"><span class="kw-label">' + esc(t('render.keywords')) + esc(t('render.termsSep')) + '</span>' +
    renderFlow(text, ctx, 0, false, true) + '</div>';
}

function zhToday() {
  var d = new Date();
  if (getLang() === 'en') return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
}

// ---------------- 算法伪代码 (algorithmic / algpseudocode) ----------------
function renderAlgorithmic(inner, ctx, base) {
  var pos = 0;
  var opt = readOpt(inner, 0);
  var numbered = false;
  if (opt) {
    pos = opt.closeIdx + 1;
    numbered = /^\d+$/.test(opt.text.trim());
  }
  var rawCode = inner.slice(pos);
  var baseOff = base + pos;

  var rawLines = rawCode.split('\n');
  var curOff = baseOff;
  var indent = 0;
  var lineNo = 1;
  var out = [];

  function splitAlgLine(ln) {
    // 关键字匹配：支持 PascalCase 与全大写，排除数学全称量词 \forall（必须全大写 FORALL 或 PascalCase ForAll）
    var kwRe = /\\(?:Statex|State|STATE|Require|REQUIRE|Ensure|ENSURE|KwIn|KwOut|KwData|KwResult|If|IF|ElsIf|ELSIF|Else|ELSE|EndIf|ENDIF|For|FOR|ForAll|FORALL|EndFor|ENDFOR|While|WHILE|EndWhile|ENDWHILE|Repeat|REPEAT|Until|UNTIL|Loop|LOOP|EndLoop|ENDLOOP|Function|FUNCTION|EndFunction|ENDFUNCTION|Procedure|PROCEDURE|EndProcedure|ENDPROCEDURE|Print|PRINT)(?![A-Za-z])/g;
    var inMath = false, depth = 0, matches = [];
    for (var j = 0; j < ln.length; j++) {
      var c = ln.charAt(j);
      if (c === '$') { inMath = !inMath; continue; }
      if (c === '\\') {
        if (ln.substr(j, 2) === '\\(') { inMath = true; j++; continue; }
        if (ln.substr(j, 2) === '\\)') { inMath = false; j++; continue; }
        if (!inMath && depth === 0) {
          kwRe.lastIndex = j;
          var km = kwRe.exec(ln);
          if (km && km.index === j) {
            matches.push(j);
            j += km[0].length - 1;
            continue;
          }
        }
        j++; continue;
      }
      if (c === '{') depth++;
      else if (c === '}') { if (depth > 0) depth--; }
    }
    if (!matches.length || (matches.length === 1 && matches[0] === 0)) return [ln];
    var res = [];
    if (matches[0] > 0) res.push(ln.slice(0, matches[0]));
    for (var k = 0; k < matches.length; k++) {
      var nxt = k + 1 < matches.length ? matches[k + 1] : ln.length;
      res.push(ln.slice(matches[k], nxt));
    }
    return res;
  }

  var stmts = [];
  rawLines.forEach(function (ln) {
    var lnLen = ln.length + 1;
    var trimmed = ln.trim();
    if (!trimmed) {
      curOff += lnLen;
      return;
    }
    var parts = splitAlgLine(ln);
    var pOff = curOff;
    parts.forEach(function (p) {
      var pTrim = p.trim();
      if (pTrim) {
        stmts.push({ text: pTrim, off: pOff + (p.length - p.replace(/^\s+/, '').length) });
      }
      pOff += p.length;
    });
    curOff += lnLen;
  });

  stmts.forEach(function (st) {
    var txt = st.text;
    var off = st.off;
    var lineIndent = indent;
    var isNumberedLine = numbered;

    var cmdM = txt.match(/^\\([A-Za-z]+)\*?/);
    var cmdName = cmdM ? cmdM[1].toLowerCase() : '';
    var afterCmd = cmdM ? cmdM[0].length : 0;
    var rest = txt.slice(afterCmd).trim();

    var lineHtml = '';

    function formatExpr(s) {
      return renderFlow(s, ctx, off, false, true);
    }

    switch (cmdName) {
      case 'state':
        lineHtml = formatExpr(rest);
        break;

      case 'statex':
        isNumberedLine = false;
        lineHtml = formatExpr(rest);
        break;

      case 'require': case 'kwin': case 'kwdata': {
        isNumberedLine = false;
        var g = readGroup(txt, afterCmd);
        var reqText = g ? g.text : rest;
        var extraReq = g ? txt.slice(g.end + 1).trim() : '';
        lineHtml = '<span class="alg-kw">' + (cmdName === 'require' ? 'Require:' : 'Input:') + '</span> ' +
          formatExpr(reqText) + (extraReq ? ' ' + formatExpr(extraReq) : '');
        break;
      }

      case 'ensure': case 'kwout': case 'kwresult': {
        isNumberedLine = false;
        var g2 = readGroup(txt, afterCmd);
        var ensText = g2 ? g2.text : rest;
        var extraEns = g2 ? txt.slice(g2.end + 1).trim() : '';
        lineHtml = '<span class="alg-kw">' + (cmdName === 'ensure' ? 'Ensure:' : 'Output:') + '</span> ' +
          formatExpr(ensText) + (extraEns ? ' ' + formatExpr(extraEns) : '');
        break;
      }

      case 'if': {
        var gCond = readGroup(txt, afterCmd);
        var condText = gCond ? gCond.text : rest;
        var extra = gCond ? txt.slice(gCond.end + 1).trim() : '';
        lineHtml = '<span class="alg-kw">if</span> ' + formatExpr(condText) + ' <span class="alg-kw">then</span>' + (extra ? ' ' + formatExpr(extra) : '');
        lineIndent = indent;
        indent++;
        break;
      }

      case 'elsif': case 'elseif': {
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        var gCond2 = readGroup(txt, afterCmd);
        var condText2 = gCond2 ? gCond2.text : rest;
        var extra2 = gCond2 ? txt.slice(gCond2.end + 1).trim() : '';
        lineHtml = '<span class="alg-kw">else if</span> ' + formatExpr(condText2) + ' <span class="alg-kw">then</span>' + (extra2 ? ' ' + formatExpr(extra2) : '');
        indent++;
        break;
      }

      case 'else': {
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        lineHtml = '<span class="alg-kw">else</span>' + (rest ? ' ' + formatExpr(rest) : '');
        indent++;
        break;
      }

      case 'endif':
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        lineHtml = '<span class="alg-kw">end if</span>' + (rest ? ' ' + formatExpr(rest) : '');
        break;

      case 'for': case 'forall': {
        var isAll = cmdName === 'forall';
        var gFor = readGroup(txt, afterCmd);
        var forCond = gFor ? gFor.text : rest;
        var extraFor = gFor ? txt.slice(gFor.end + 1).trim() : '';
        lineHtml = '<span class="alg-kw">' + (isAll ? 'for all' : 'for') + '</span> ' + formatExpr(forCond) + ' <span class="alg-kw">do</span>' + (extraFor ? ' ' + formatExpr(extraFor) : '');
        lineIndent = indent;
        indent++;
        break;
      }

      case 'endfor':
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        lineHtml = '<span class="alg-kw">end for</span>' + (rest ? ' ' + formatExpr(rest) : '');
        break;

      case 'while': {
        var gWh = readGroup(txt, afterCmd);
        var whCond = gWh ? gWh.text : rest;
        var extraWh = gWh ? txt.slice(gWh.end + 1).trim() : '';
        lineHtml = '<span class="alg-kw">while</span> ' + formatExpr(whCond) + ' <span class="alg-kw">do</span>' + (extraWh ? ' ' + formatExpr(extraWh) : '');
        lineIndent = indent;
        indent++;
        break;
      }

      case 'endwhile':
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        lineHtml = '<span class="alg-kw">end while</span>' + (rest ? ' ' + formatExpr(rest) : '');
        break;

      case 'repeat':
        lineHtml = '<span class="alg-kw">repeat</span>' + (rest ? ' ' + formatExpr(rest) : '');
        lineIndent = indent;
        indent++;
        break;

      case 'until': {
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        var gUn = readGroup(txt, afterCmd);
        var unCond = gUn ? gUn.text : rest;
        var extraUn = gUn ? txt.slice(gUn.end + 1).trim() : '';
        lineHtml = '<span class="alg-kw">until</span> ' + formatExpr(unCond) + (extraUn ? ' ' + formatExpr(extraUn) : '');
        break;
      }

      case 'loop':
        lineHtml = '<span class="alg-kw">loop</span>' + (rest ? ' ' + formatExpr(rest) : '');
        lineIndent = indent;
        indent++;
        break;

      case 'endloop':
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        lineHtml = '<span class="alg-kw">end loop</span>' + (rest ? ' ' + formatExpr(rest) : '');
        break;

      case 'function': case 'procedure': {
        var isFn = cmdName === 'function';
        var gName = readGroup(txt, afterCmd);
        var pName = gName ? gName.text : '';
        var nextP = gName ? gName.end + 1 : afterCmd;
        var gArgs = readGroup(txt, nextP);
        var pArgs = gArgs ? gArgs.text : '';
        var extraFn = gArgs ? txt.slice(gArgs.end + 1).trim() : (gName ? txt.slice(gName.end + 1).trim() : rest);
        lineHtml = '<span class="alg-kw">' + (isFn ? 'function' : 'procedure') + '</span> <span class="alg-proc">' +
          esc(pName) + '</span>(' + renderFlow(pArgs, ctx, off, false, true) + ')' + (extraFn ? ' ' + formatExpr(extraFn) : '');
        lineIndent = indent;
        indent++;
        break;
      }

      case 'endfunction':
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        lineHtml = '<span class="alg-kw">end function</span>' + (rest ? ' ' + formatExpr(rest) : '');
        break;

      case 'endprocedure':
        indent = Math.max(0, indent - 1);
        lineIndent = indent;
        lineHtml = '<span class="alg-kw">end procedure</span>' + (rest ? ' ' + formatExpr(rest) : '');
        break;

      case 'return':
        lineHtml = '<span class="alg-kw">return</span> ' + formatExpr(rest);
        break;

      case 'print':
        lineHtml = '<span class="alg-kw">print</span> ' + formatExpr(rest);
        break;

      default:
        lineHtml = formatExpr(txt);
        break;
    }

    var noHtml = '';
    if (numbered) {
      if (isNumberedLine) {
        noHtml = '<span class="alg-lineno">' + (lineNo++) + ':</span>';
      } else {
        noHtml = '<span class="alg-lineno">&nbsp;</span>';
      }
    }

    out.push('<div class="alg-line" style="--alg-indent:' + lineIndent + '">' + noHtml + '<span class="alg-text">' + lineHtml + '</span></div>');
  });

  return out.join('\n');
}

// ---------------- 环境渲染 ----------------
function renderEnv(env, ctx, absInnerStart) {
  var inner = env.inner, base = absInnerStart;
  switch (env.name) {
    case 'document': return renderFlow(inner, ctx, base, true);

    case 'abstract':
      if (ctx.meta.layout.family === 'ieee') {
        // IEEE 版式：摘要不带边框，标签与正文同行（Abstract—…）
        return '<div class="abstract ieee-abstract"><span class="abs-label">' + esc(t('render.abstract')) + esc(t('render.termsSep')) + '</span>' + renderFlow(inner, ctx, base, false) + '</div>';
      }
      return '<div class="abstract"><h4>' + esc(t('render.abstract')) + '</h4>' + renderFlow(inner, ctx, base, false) +
        (ctx.meta.keywords ? keywordsHtml(ctx.meta.keywords, ctx) : '') + '</div>';

    case 'center':
      return '<div class="center">' + renderFlow(inner, ctx, base, false) + '</div>';
    case 'quote': case 'quotation':
      return '<blockquote>' + renderFlow(inner, ctx, base, false) + '</blockquote>';
    case 'flushleft': return '<div class="flushleft">' + renderFlow(inner, ctx, base, false) + '</div>';
    case 'flushright': return '<div class="flushright">' + renderFlow(inner, ctx, base, false) + '</div>';

    case 'itemize': case 'enumerate': {
      var items = splitItems(inner);
      var tag = env.name === 'itemize' ? 'ul' : 'ol';
      var lis = items.map(function (it) {
        var body = renderFlow(it.text, ctx, base + it.start, false);
        if (it.label !== undefined) return '<li><span class="dlabel">' + esc(it.label) + '</span>' + body + '</li>';
        return '<li>' + body + '</li>';
      }).join('');
      return '<' + tag + ' class="latex-list">' + lis + '</' + tag + '>';
    }
    case 'description': {
      var items2 = splitItems(inner);
      return '<dl class="latex-desc">' + items2.map(function (it) {
        return '<dt>' + esc(it.label || '') + '</dt><dd>' + renderFlow(it.text, ctx, base + it.start, false) + '</dd>';
      }).join('') + '</dl>';
    }

    case 'equation': case 'equation*': case 'gather': case 'gather*': case 'align': case 'align*': case 'alignat': case 'alignat*': case 'multline': case 'multline*': case 'flalign': case 'flalign*': {
      var numbered = env.name.indexOf('*') < 0;
      var tex = inner;
      var eqLabels = [];
      // 一个环境可以有多个 \label，真 LaTeX 让它们都指向同一编号
      tex = tex.replace(/\\label\{([^}]+)\}/g, function (_, k) { eqLabels.push(k); return ''; });
      tex = expandMacros(tex, ctx.macros, 0);
      var body2;
      var noNum = /\\notag|\\nonumber/.test(tex);
      tex = tex.replace(/\\notag|\\nonumber/g, '');
      if (/^(align|flalign|alignat)$/.test(env.name.replace('*',''))) {
        body2 = renderMath('\\begin{aligned}' + tex.replace(/&/g, '&').replace(/\n/g, ' \\\\ ') + '\\end{aligned}', true, ctx, katexMacrosOf(ctx), base);
      } else if (env.name.indexOf('gather') === 0) {
        body2 = renderMath('\\begin{gathered}' + tex + '\\end{gathered}', true, ctx, katexMacrosOf(ctx), base);
      } else {
        body2 = renderMath(tex, true, ctx, katexMacrosOf(ctx), base);
      }
      var num2 = '';
      if (numbered && !noNum) {
        ctx.counters.eq++;
        num2 = '(' + ctx.counters.eq + ')';
        eqLabels.forEach(function (k) { ctx.labels[k] = String(ctx.counters.eq); });
      } else eqLabels.forEach(function (k) { ctx.labels[k] = ''; });
      return '<div class="equation" data-eq="' + ctx.counters.eq + '"><span class="eq-body">' + body2 + '</span>' + (num2 ? '<span class="eq-no">' + num2 + '</span>' : '') + '</div>';
    }

    case 'figure': case 'figure*': case 'table': case 'table*': {
      var isFig = env.name.indexOf('figure') === 0;
      var cap = null, capSt = {}, capStarred = false, m;
      // 提取 \caption{...}（括号配平）：必须排除嵌套子环境（subfigure/subtable）内部的 \caption
      var subZones = [];
      var subRe = /\\begin\s*\{(subfigure|subtable)\}/g, sm;
      while ((sm = subRe.exec(inner))) {
        var subName = sm[1];
        var endRe = new RegExp('\\\\end\\s*\\{' + subName + '\\}', 'g');
        endRe.lastIndex = sm.index;
        var em = endRe.exec(inner);
        subZones.push([sm.index, em ? em.index + em[0].length : inner.length]);
      }
      var capRe = /\\caption(\*?)(?![A-Za-z])/g;
      while ((m = capRe.exec(inner))) {
        var inSub = subZones.some(function (z) { return m.index >= z[0] && m.index < z[1]; });
        if (inSub) continue;
        capStarred = m[1] === '*';
        var cg = optGroup(inner, m.index + m[0].length, capSt);
        if (!cg) { if (capSt.noClose >= 0) break; continue; }
        cap = cg.text;
        break;
      }
      var labels = labelsOf(inner);
      // caption/label 命令渲染为空（由本环境统一编号），无需从内容中删除
      // 浮动体位置选项（[h]/[!htbp] 等）不参与排版，吞掉避免渲染成正文
      var content = inner.replace(/^\s*\[[^\]]*\]/, '');

      var isStarred = env.name.endsWith('*');
      var n2 = isFig ? ++ctx.counters.fig : ++ctx.counters.tab;
      labels.forEach(function (k) { ctx.labels[k] = String(n2); });

      ctx.subfigCounter = 0;
      var hasSub = /\\begin\s*\{(?:subfigure|subtable)\}|\\(?:subfigure|subfloat|subcaptionbox)(?![A-Za-z])/.test(inner);

      var capHtml = cap !== null ? renderFlow(cap, ctx, base, false, true) : '';
      // content 相对 inner 截去了前导 [..]，base 需同步平移，否则子环境（tikzpicture）的源码偏移会错位
      var contentHtml = renderFlow(content, ctx, base + (inner.length - content.length), false);
      var capName = esc(t(isFig ? 'render.figure' : 'render.table'));
      var figCapHtml = '';
      if (cap !== null) {
        if (capStarred) {
          figCapHtml = '<figcaption>' + capHtml + '</figcaption>';
        } else {
          figCapHtml = '<figcaption>' + capName + '&nbsp;' + n2 + esc(t('render.captionSeparator')) + capHtml + '</figcaption>';
        }
      }
      return '<figure class="float ' + (isFig ? 'fig' : 'tab') + (hasSub ? ' has-subfigures' : '') + (isStarred ? ' float-span' : '') + '">' +
        (isFig ? contentHtml + figCapHtml : figCapHtml + contentHtml) + '</figure>';
    }

    case 'subfigure': case 'subtable': {
      var spos = 0, so;
      while ((so = readOpt(inner, spos))) spos = so.closeIdx + 1;
      var sw = readGroup(inner, spos);
      var widthCss = '';
      if (sw) {
        var wm = sw.text.match(/([\d.]*)\\(?:textwidth|linewidth|columnwidth)/);
        if (wm) {
          var f = wm[1] === '' ? 1 : parseFloat(wm[1]);
          if (isFinite(f)) widthCss = 'width:' + Math.min(100, Math.max(10, f * 100)) + '%;';
        } else {
          var dim = texDimCss(sw.text);
          if (dim) widthCss = 'width:' + dim + ';';
        }
        spos = sw.end + 1;
      }
      var sbody = inner.slice(spos);
      ctx.subfigCounter = (ctx.subfigCounter || 0) + 1;
      var subLetter = String.fromCharCode(96 + ctx.subfigCounter);
      var subLabel = '(' + subLetter + ')';

      var scap = null, scapSt = {}, scapStarred = false, sm;
      var scapRe = /\\(?:sub)?caption(\*?)(?![A-Za-z])/g;
      while ((sm = scapRe.exec(sbody))) {
        var scg = optGroup(sbody, sm.index + sm[0].length, scapSt);
        if (!scg) { if (scapSt.noClose >= 0) break; continue; }
        scap = scg.text;
        scapStarred = sm[1] === '*';
        break;
      }
      var slabels = labelsOf(sbody);
      slabels.forEach(function (k) {
        var parentNum = (env.name === 'subtable' ? ctx.counters.tab : ctx.counters.fig) || '';
        ctx.labels[k] = parentNum ? parentNum + subLetter : subLabel;
      });

      var sContentHtml;
      ctx.inSubfigure = true;
      try {
        sContentHtml = renderFlow(sbody, ctx, base + spos, false);
      } finally {
        ctx.inSubfigure = false;
      }
      var scapHtml = '';
      if (scap !== null) {
        var scapText = renderFlow(scap, ctx, base + spos, false, true);
        scapHtml = '<div class="subfig-cap">' + (scapStarred ? '' : subLabel + ' ') + scapText + '</div>';
      }
      return '<div class="subfigure"' + (widthCss ? ' style="' + widthCss + '"' : '') + '>' + sContentHtml + scapHtml + '</div>';
    }

    case 'algorithm': case 'algorithm*': {
      var acap = null, acapStarred = false, acapSt = {}, am;
      var acapRe = /\\caption(\*?)(?![A-Za-z])/g;
      while ((am = acapRe.exec(inner))) {
        var acg = optGroup(inner, am.index + am[0].length, acapSt);
        if (!acg) { if (acapSt.noClose >= 0) break; continue; }
        acap = acg.text;
        acapStarred = am[1] === '*';
        break;
      }
      var isAlgStarred = env.name.endsWith('*');
      var alabels = labelsOf(inner);
      var acontent = inner.replace(/^\s*\[[^\]]*\]/, '');
      var aTitle = '';
      if (acap !== null) {
        var acapHtml = renderFlow(acap, ctx, base, false, true);
        if (acapStarred) {
          aTitle = acapHtml;
        } else {
          ctx.counters.alg = (ctx.counters.alg || 0) + 1;
          var algN = ctx.counters.alg;
          alabels.forEach(function (k) { ctx.labels[k] = String(algN); });
          aTitle = esc(t('render.algorithm')) + '&nbsp;' + algN + esc(t('render.captionSeparator')) + acapHtml;
        }
      }
      var acontentHtml = renderFlow(acontent, ctx, base + (inner.length - acontent.length), false);
      return '<figure class="float algorithm' + (isAlgStarred ? ' float-span' : '') + '">' +
        (acap !== null ? '<div class="alg-caption">' + aTitle + '</div>' : '') +
        '<div class="alg-body">' + acontentHtml + '</div></figure>';
    }

    case 'algorithmic': case 'algpseudocode':
      return renderAlgorithmic(inner, ctx, base);

    case 'tikzpicture': return renderTikzEnv(env, ctx, absInnerStart);
    case 'mermaid': {
      var code = inner.trim();
      return '<div class="diagram mermaid-block" data-code="' + esc(encodeURIComponent(code)) + '"></div>';
    }

    case 'verbatim': case 'verbatim*': case 'lstlisting': {
      var lang = '';
      var vm = inner.match(/^\s*\[language=([^\]]+)\]/);
      if (vm) inner = inner.replace(/^\s*\[language=[^\]]+\]/, '');
      return '<pre class="verbatim">' + esc(inner.replace(/^\n/, '')) + '</pre>';
    }
    case 'minted': {
      var lm2 = inner.match(/^(\w+)\s*\{([\s\S]*)\}$/);
      return '<pre class="verbatim">' + esc(lm2 ? lm2[2] : inner) + '</pre>';
    }

    case 'thebibliography': {
      // 先收集全部 \bibitem 位置，再两两切片（缺右界的坏文件交给 optGroup 的水位线截断）
      var bibRe = /\\bibitem(?![A-Za-z])/g, m2, bibSt = {};
      var bibMatches = [];
      while ((m2 = bibRe.exec(inner))) {
        var bg = optGroup(inner, m2.index + m2[0].length, bibSt);
        if (!bg) { if (bibSt.noClose >= 0) break; continue; }
        bibMatches.push({ key: bg.text, bodyStart: bg.end + 1, cmdStart: m2.index });
      }
      var out2 = '<section class="bibliography"><h2 class="sec1">' + esc(t('render.references')) + '</h2><ol class="bib-list">';
      bibMatches.forEach(function (bm, ix) {
        var bodyEnd = ix + 1 < bibMatches.length ? bibMatches[ix + 1].cmdStart : inner.length;
        ctx.counters.bib++;
        ctx.cites[bm.key] = ctx.counters.bib;
        out2 += '<li id="bib-' + esc(bm.key) + '">' + renderFlow(inner.slice(bm.bodyStart, bodyEnd), ctx, base + bm.bodyStart, false) + '</li>';
      });
      out2 += '</ol></section>';
      return out2;
    }

    case 'cases': case 'matrix': case 'pmatrix': case 'bmatrix': case 'vmatrix': case 'Bmatrix': case 'array': case 'tabular': case 'tabularx': case 'tabular*': {
      if (env.name === 'tabular') return renderTabular(inner, ctx, base, false, null, env);
      if (env.name === 'tabularx' || env.name === 'tabular*') return renderTabular(inner, ctx, base, true, 'width:100%', env);
      // 数学环境出现在文本流中（少见），直接交给 KaTeX
      return '<div class="equation">' + renderMath('\\begin{' + env.name + '}' + inner + '\\end{' + env.name + '}', true, ctx, katexMacrosOf(ctx), base) + '</div>';
    }

    case 'longtable': {
      // 跨页表头/表脚：只留第一份表头与表体，其余块用等长空格抹掉（源码偏移保持一一对应）
      var lt = inner.replace(/^\s*\[[^\]]*\]/, '');
      var ltBase = base + (inner.length - lt.length);
      var mkRe = /\\end(firsthead|head|lastfoot|foot)(?![A-Za-z])/g, mm, marks = [];
      while ((mm = mkRe.exec(lt))) marks.push({ name: mm[1], from: mm.index, to: mm.index + mm[0].length });
      if (marks.length) {
        var lastMk = marks[marks.length - 1];
        var keepHead = null;
        for (var mi = 0; mi < marks.length; mi++) {
          if (marks[mi].name === 'firsthead' || marks[mi].name === 'head') { keepHead = marks[mi]; break; }
        }
        var chars = lt.split('');
        function blank(from, to) {
          for (var q = Math.max(0, from); q < Math.min(to, chars.length); q++) if (chars[q] !== '\n') chars[q] = ' ';
        }
        blank(keepHead ? keepHead.to : 0, lastMk.to);
        marks.forEach(function (x) { blank(x.from, x.to); });
        lt = chars.join('');
      }
      // longtable 自带题注（不套在 table 浮动体里），按表编号
      var ltCap = null, ltCapStarred = false, ltSt = {}, ltLabels = labelsOf(lt);
      var ltCapRe = /\\caption(\*?)(?![A-Za-z])/g, lcm;
      while ((lcm = ltCapRe.exec(lt))) {
        var lg = optGroup(lt, lcm.index + lcm[0].length, ltSt);
        if (!lg) { if (ltSt.noClose >= 0) break; continue; }
        ltCap = lg.text;
        ltCapStarred = lcm[1] === '*';
        break;
      }
      var tableHtml = renderTabular(lt, ctx, ltBase, false, 'width:100%');
      if (ltCap === null) return tableHtml;
      var capText = renderFlow(ltCap, ctx, base, false, true);
      if (ltCapStarred) {
        return '<figure class="float tab">' + tableHtml + '<figcaption>' + capText + '</figcaption></figure>';
      }
      var ltN = ++ctx.counters.tab;
      ltLabels.forEach(function (k) { ctx.labels[k] = String(ltN); });
      return '<figure class="float tab">' + tableHtml + '<figcaption>' + esc(t('render.table')) + '&nbsp;' + ltN +
        esc(t('render.captionSeparator')) + capText + '</figcaption></figure>';
    }

    case 'threeparttable':
      return '<div class="threeparttable">' + renderFlow(inner, ctx, base, false) + '</div>';

    case 'tablenotes': {
      var notesItems = splitItems(inner);
      var notesHtml = notesItems.map(function (it) {
        var itLabel = it.label !== undefined ? '<sup class="tnote">' + esc(it.label) + '</sup> ' : '';
        return '<div class="tablenote-item">' + itLabel + renderFlow(it.text, ctx, base + it.start, false, true) + '</div>';
      }).join('');
      return '<div class="tablenotes">' + notesHtml + '</div>';
    }

    case 'appendix':
      // \begin{appendix}…\end{appendix}（appendix 宏包/部分模板）与 \appendix 同义
      ctx.appendix = true;
      ctx.counters.sec = 0; ctx.counters.subsec = 0; ctx.counters.subsubsec = 0;
      return renderFlow(inner, ctx, base, false);

    case 'split': case 'aligned': case 'gathered':
      return '<div class="equation">' + renderMath('\\begin{' + env.name + '}' + inner + '\\end{' + env.name + '}', true, ctx, katexMacrosOf(ctx), base) + '</div>';

    case 'IEEEkeywords':
      return '<div class="ieee-keywords"><span class="kw-label">' + esc(t('render.indexTerms')) + esc(t('render.termsSep')) + '</span>' + renderFlow(inner, ctx, base, false) + '</div>';

    case 'IEEEbiography': case 'IEEEbiographynophoto': {
      var bopt = env.name === 'IEEEbiography' ? readOpt(inner, 0) : null;
      var bpos = bopt ? bopt.closeIdx + 1 : 0;
      var bname = readGroup(inner, bpos);
      var bbody = bname ? inner.slice(bname.end + 1) : '';
      var bstart = bname ? bname.end + 1 : bpos;
      return '<figure class="ieee-bio">' +
        (bopt ? '<div class="bio-photo">' + renderFlow(bopt.text, ctx, base + bopt.openIdx + 1, false) + '</div>' : '') +
        '<figcaption class="bio-name">' + (bname ? renderFlow(bname.text, ctx, base + bname.start, false, true) : '') + '</figcaption>' +
        '<div class="bio-text">' + renderFlow(bbody, ctx, base + bstart, false) + '</div></figure>';
    }

    case 'proof': case 'IEEEproof': {
      var isIeee = env.name === 'IEEEproof';
      var popt = readOpt(inner, 0);
      var ppos = popt ? popt.closeIdx + 1 : 0;
      var pbody = inner.slice(ppos);
      var defTitle = esc(t('render.proof'));
      var head = popt ? renderFlow(popt.text, ctx, base + popt.openIdx + 1, false, true) + (popt.text.trim().endsWith('.') || popt.text.trim().endsWith('。') ? '' : '.') : defTitle;
      var prevIeee = ctx.inIeeeProof;
      ctx.inIeeeProof = isIeee;
      var bodyHtml;
      try {
        bodyHtml = renderFlow(pbody, ctx, base + ppos, false);
      } finally {
        ctx.inIeeeProof = prevIeee;
      }
      var qedSymbol = isIeee ? '&#8718;' : '&#9633;';
      var hasQed = /\\qed(?:here)?(?![A-Za-z])|class="proof-qed"/.test(pbody);
      return '<div class="proof-block' + (isIeee ? ' ieee-proof' : '') + '"><span class="proof-head">' + head + '</span>' +
        bodyHtml + (hasQed ? '' : '<span class="proof-qed">' + qedSymbol + '</span>') + '</div>';
    }

    case 'IEEEeqnarray': case 'IEEEeqnarray*': {
      // 第一组是列格式（rCl 之类），不参与渲染；其余按 align 近似
      var spec = readGroup(inner, 0);
      return renderEnv({ name: env.name === 'IEEEeqnarray' ? 'align' : 'align*', inner: spec ? inner.slice(spec.end + 1) : inner }, ctx, base + (spec ? spec.end + 1 : 0));
    }

    default: {
      if (ctx.theorems && ctx.theorems[env.name]) {
        var thm = ctx.theorems[env.name];
        var topt = readOpt(inner, 0);
        var tpos = topt ? topt.closeIdx + 1 : 0;
        var tbody = inner.slice(tpos);
        var numStr = '';
        if (thm.numbered) {
          var cntKey = thm.sibling || env.name;
          var parent = thm.parent || (thm.sibling && ctx.theorems[thm.sibling] ? ctx.theorems[thm.sibling].parent : null);
          if (!ctx.counters.thm) ctx.counters.thm = Object.create(null);
          if (!ctx.counters.thmSec) ctx.counters.thmSec = Object.create(null);
          if (parent === 'section') {
            var curSec = ctx.counters.sec || 0;
            if (ctx.counters.thmSec[cntKey] !== curSec) {
              ctx.counters.thm[cntKey] = 0;
              ctx.counters.thmSec[cntKey] = curSec;
            }
          }
          ctx.counters.thm[cntKey] = (ctx.counters.thm[cntKey] || 0) + 1;
          var curNum = ctx.counters.thm[cntKey];
          if (parent === 'section' && ctx.counters.sec) {
            numStr = ctx.counters.sec + '.' + curNum;
          } else {
            numStr = String(curNum);
          }
          labelsOf(inner).forEach(function (k) { ctx.labels[k] = numStr; });
        }
        var headHtml = esc(thm.title) + (numStr ? '&nbsp;' + numStr : '');
        var optHtml = topt ? '<span class="thm-opt">(' + renderFlow(topt.text, ctx, base + topt.openIdx + 1, false, true) + ')</span>' : '';
        var thmBodyHtml = renderFlow(tbody, ctx, base + tpos, false);
        return '<div class="theorem-block" data-thm="' + esc(env.name) + '"><strong class="thm-head">' + headHtml + '</strong>' +
          optHtml + '<div class="thm-body">' + thmBodyHtml + '</div></div>';
      }
      ctx.warn(t('render.environmentFallback', { name: env.name }), base, 'env');
      return '<div class="env-unknown" data-env="' + esc(env.name) + '">' + renderFlow(inner, ctx, base, false) + '</div>';
    }
  }
}

// itemize/enumerate 的 \item 拆分（含 description 的 [label]）
function splitItems(inner) {
  var items = [];
  // 只切顶层 \item：内层 \begin{itemize}\item b\end{itemize} 交给递归渲染。
  // 旧版不数嵌套，嵌套列表塌平成两个平级 <li>，内层标记还漏成正文里的 \beginitemize
  // 环境词元改走 texScan 的线性游标（旧正则的 [^}]* 在缺右括号时是二次方），
  // 与 \item 各自扫完再按位置归并，深度计数与旧版单条正则等价
  var toks = [];
  forEachEnv(inner, function (tk) { toks.push({ index: tk.start, end: tk.end, kind: tk.kind }); }, { emptyName: true });
  var imRe = /\\item(?![A-Za-z])/g, im;
  while ((im = imRe.exec(inner))) toks.push({ index: im.index, end: im.index + im[0].length });
  toks.sort(function (a, b) { return a.index - b.index; });
  var depth = 0, matches = [];
  for (var t = 0; t < toks.length; t++) {
    var tk = toks[t];
    if (tk.kind === 'begin') { depth++; continue; }
    if (tk.kind === 'end') { if (depth > 0) depth--; continue; }
    if (depth === 0) matches.push(tk);
  }
  if (!matches.length) return [{ text: inner, start: 0, label: undefined }];
  for (var k = 0; k < matches.length; k++) {
    var st = matches[k].end;
    var en = k + 1 < matches.length ? matches[k + 1].index : inner.length;
    var seg = inner.slice(st, en);
    var label;
    var lm = seg.match(/^\s*\[([^\]]*)\]/);
    if (lm) { label = lm[1]; seg = seg.slice(lm[0].length); st += lm[0].length; }
    items.push({ text: seg, start: st, label: label });
  }
  return items;
}

// 行首的 \caption[..]{..} / \label{..}：longtable 常与 \toprule 同处一行，
// 不先跳过就识别不出行横线（内容本身由 handleCommand 吞掉）
function skipRowDecls(s) {
  var re = /^\s*\\(caption|label)(?![A-Za-z])\s*/;
  var m;
  while ((m = s.match(re))) {
    var p = m.index + m[0].length;
    if (s.charAt(p) === '[') {
      var ce = s.indexOf(']', p);
      if (ce > 0) p = ce + 1;
    }
    while (p < s.length && /\s/.test(s.charAt(p))) p++;
    if (s.charAt(p) !== '{') break;
    var be = braceEnd(s, p);
    if (be < 0) break;
    s = s.slice(be + 1);
  }
  return s;
}

// ---------------- tabular ----------------
// widthArg=true：{宽度} 在列格式之前（tabularx/tabular*），误当成列格式会让整行错位（\toprule 掉进首格）
// tableStyle：表格整体宽度等附加样式
// env：来自 matchEnvs 的环境对象（outerStart/innerStart 等，相对当前流）。
// 可视化表格编辑需要每个单元格/行/列格式的源码区间——渲染时顺手记录进 ctx.tables，
// id 写到 <table data-tid>，TablePanel 据此把面板编辑精确写回源码（TikZ 图样式同款思路）。
function renderTabular(inner, ctx, base, widthArg, tableStyle, env) {
  // 列格式 {} 前可能有 {宽度}（tabularx）或 [pos]（tabular[t]{...}）
  var pos = 0;
  if (widthArg) { var wg = readGroup(inner, 0); if (wg) pos = wg.end + 1; }
  var g = readGroup(inner, pos);
  if (!g) {
    // 可选的 [t]/[b] 对齐说明符在列格式之前
    var gp = readOpt(inner, pos);
    if (gp) g = readGroup(inner, gp.closeIdx + 1);
  }
  var colspec = g ? g.text : 'c';
  var bodyStr = g ? inner.slice(g.end + 1) : inner;
  var bodyStart = g ? g.end + 1 : 0;
  var cols = parseColspec(colspec);

  // 按顶层 \\ 分行（\tabularnewline 也算），尊重嵌套 {}
  var rows = [], buf = '', bufStart = 0, i = 0;
  var rulesBefore = [];
  var pendingRule = null;
  function depth0Split(s) {
    var depth = 0, envDepth = 0, out = [], cur = '', curStart = 0, curGap = null;
    for (var j = 0; j < s.length; j++) {
      var c = s.charAt(j);
      if (c === '$') {
        if (s.charAt(j + 1) === '$') {
          var me = findMathEnd(s, j + 2, '$$');
          if (me > 0) { cur += s.slice(j, me + 2); j = me + 1; continue; }
        } else {
          var me2 = findMathEnd(s, j + 1, '$');
          if (me2 > 0) { cur += s.slice(j, me2 + 1); j = me2; continue; }
        }
      }
      if (c === '\\') {
        if (s.substr(j, 2) === '\\(') {
          var me3 = findMathEnd(s, j + 2, '\\)');
          if (me3 > 0) { cur += s.slice(j, me3 + 2); j = me3 + 1; continue; }
        }
        if (s.substr(j, 2) === '\\[') {
          var me4 = findMathEnd(s, j + 2, '\\]');
          if (me4 > 0) { cur += s.slice(j, me4 + 2); j = me4 + 1; continue; }
        }
        // \begin / \end 环境保护（如内联 matrix / tabular 等）
        if (s.substr(j, 6) === '\\begin') {
          var bg = readGroup(s, j + 6);
          if (bg && s.indexOf('\\end{' + bg.text + '}', bg.end) >= 0) {
            envDepth++;
            cur += s.slice(j, bg.end + 1);
            j = bg.end;
            continue;
          }
        }
        if (s.substr(j, 4) === '\\end') {
          var eg = readGroup(s, j + 4);
          if (eg) {
            if (envDepth > 0) envDepth--;
            cur += s.slice(j, eg.end + 1);
            j = eg.end;
            continue;
          }
        }
        // \verb 定界符里的 & 与 \\ 不是分隔符，整段照抄
        var vb = verbAt(s, j);
        if (vb) { cur += s.slice(j, vb.next); j = vb.next - 1; continue; }
        if (depth === 0 && envDepth === 0) {
          var isNl = s.substr(j, 2) === '\\\\';
          var isTn = !isNl && s.substr(j, 15) === '\\tabularnewline';
          if (isNl || isTn) {
            var step = isNl ? 2 : 15;
            out.push({ text: cur, start: curStart, gap: curGap });
            var bs = breakSpace(s, j + step);   // \\[<dim>]：行间距，不吞掉会让 "[3pt]" 落到下一行首格
            cur = ''; curStart = bs ? bs.next : j + step;
            curGap = bs ? bs.css : null;
            if (bs) j = bs.next - 1;
            else j += step - 1;
            continue;
          }
        }
        cur += c + (s.charAt(j + 1) || ''); j++; continue;
      }
      if (c === '{') depth++;
      if (c === '}') { depth--; if (depth < 0) depth = 0; }
      cur += c;
    }
    out.push({ text: cur, start: curStart, gap: curGap });
    return out;
  }
  var rawRows = depth0Split(bodyStr);
  // 可视化编辑元数据：行的内容区间 + 每个单元格去空白后的源码区间与原文
  var tblId = ctx.tables.length;
  var tblRows = [];
  var skipGrid = Object.create(null);
  var curRowIdx = -1;
  // 处理行内规则线
  var trs = [];
  var lastTrIdx = -1;
  rawRows.forEach(function (rr) {
    var t = rr.text;
    // longtable 习惯把 \caption{...}\label{...} 写在首行前，先跳过才认得出行首横线
    t = skipRowDecls(t);
    // 提取行首的 \hline \toprule \midrule \bottomrule \cline \cmidrule（含各自参数）
    var ruleClass = '';
    var re = /^\s*\\(hline|toprule|midrule|bottomrule|cline|cmidrule)(?![A-Za-z])\s*(?:\([^)]*\))?\s*(?:\{[^}]*\})?/;
    var m;
    var pre = '';
    while ((m = t.match(re))) {
      var rn = m[1];
      if (rn === 'cline' || rn === 'cmidrule') ruleClass += ' cl';
      else ruleClass += ' r-' + rn;
      t = t.slice(m[0].length);
    }
    var consumed = rr.text.length - t.length;  // 行首吞掉的声明与横线，单元格偏移需补回
    if (!t.trim()) { // 独立规则行：前导规则给下一行，表尾规则附加到最后一行
      pendingRule = (pendingRule || '') + ruleClass;
      return;
    }
    curRowIdx++;
    var rowInfo = { contentStart: base + bodyStart + rr.start + consumed, contentEnd: base + bodyStart + rr.start + consumed + t.length, cells: [] };
    var colCursor = 0;
    var cellsHtml = [];
    var rawCells = splitTopLevel(t, '&');
    rawCells.forEach(function (c2) {
      var lead = c2.text.length - c2.text.replace(/^\s+/, '').length;  // trim 掉的前导空白要补进偏移，回跳才落得到单元格行
      var raw = c2.text.trim();
      var orig = raw;   // multicolumn / multirow 剥壳前的源码原文（面板按原文编辑）

      var cellStart = base + bodyStart + rr.start + consumed + c2.start + lead;
      rowInfo.cells.push({ start: cellStart, end: cellStart + orig.length, raw: orig });

      // 如果当前列已被前序行 rowspan 覆盖且当前格为空（LaTeX 标准占位写法 &），跳过生成 <td>
      while (skipGrid[curRowIdx] && skipGrid[curRowIdx][colCursor]) {
        if (!raw) {
          // 当前空单元格匹配到了被覆盖列，直接消费
          break;
        }
        colCursor++;
      }
      if (skipGrid[curRowIdx] && skipGrid[curRowIdx][colCursor] && !raw) {
        colCursor++;
        return;
      }

      var span = 1;
      var mcIdx = raw.indexOf('\\multicolumn');
      if (mcIdx >= 0) {
        var g1 = readGroup(raw, mcIdx + 12);
        if (g1 && /^\d+$/.test(g1.text.trim())) {
          var g2 = readGroup(raw, g1.end + 1);
          if (g2) {
            var g3 = readGroup(raw, g2.end + 1);
            if (g3) {
              span = parseInt(g1.text.trim(), 10);
              raw = raw.slice(0, mcIdx) + g3.text + raw.slice(g3.end + 1);
            }
          }
        }
      }

      var rowSpan = 1;
      var mrIdx = raw.indexOf('\\multirow');
      if (mrIdx >= 0) {
        var mrPos = mrIdx + 9;
        var mrOpt1 = readOpt(raw, mrPos);
        if (mrOpt1) mrPos = mrOpt1.closeIdx + 1;
        var mrg1 = readGroup(raw, mrPos);
        if (mrg1 && /^-?\d+$/.test(mrg1.text.trim())) {
          var rspanNum = parseInt(mrg1.text.trim(), 10);
          var mrg2Pos = mrg1.end + 1;
          var p2 = skipWs(raw, mrg2Pos);
          if (raw.charAt(p2) === '{') {
            var mrg2 = readGroup(raw, p2);
            mrg2Pos = mrg2 ? mrg2.end + 1 : p2;
          } else if (raw.charAt(p2) === '*') {
            mrg2Pos = p2 + 1;
          }
          var mrOpt2 = readOpt(raw, mrg2Pos);
          if (mrOpt2) mrg2Pos = mrOpt2.closeIdx + 1;
          var mrg3 = readGroup(raw, mrg2Pos);
          if (mrg3) {
            if (rspanNum > 1) rowSpan = rspanNum;
            raw = raw.slice(0, mrIdx) + mrg3.text + raw.slice(mrg3.end + 1);
          }
        }
      }

      if (rowSpan > 1) {
        for (var rs = 1; rs < rowSpan; rs++) {
          var rIdx = curRowIdx + rs;
          if (!skipGrid[rIdx]) skipGrid[rIdx] = Object.create(null);
          for (var cs = 0; cs < span; cs++) {
            skipGrid[rIdx][colCursor + cs] = true;
          }
        }
      }

      var cell = renderFlow(raw, ctx, cellStart, false);
      var cls = [];
      if (cols.rules[colCursor]) cls.push('vline');
      if (cols.align[colCursor] === 'l') cls.push('ta-l');
      if (cols.align[colCursor] === 'r') cls.push('ta-r');
      var w = cols.widths[colCursor] ? ' style="width:' + cols.widths[colCursor] + '"' : '';
      var td = '<td' + (span > 1 ? ' colspan="' + span + '"' : '') +
        (rowSpan > 1 ? ' rowspan="' + rowSpan + '"' : '') +
        (cls.length ? ' class="' + cls.join(' ') + '"' : '') + w + '>' + cell + '</td>';
      cellsHtml.push(td);
      colCursor += span;
    });
    tblRows.push(rowInfo);
    var trCls = (pendingRule || '') + ruleClass;
    pendingRule = null;
    trs.push('<tr class="' + trCls.trim() + '"' + (rr.gap ? ' style="--rg:' + rr.gap + '"' : '') + '>' + cellsHtml.join('') + '</tr>');
    lastTrIdx = trs.length - 1;
  });
  // 末尾独立规则线（如 ... \\ \bottomrule）附加到最后一行
  if (pendingRule && trs.length) {
    trs[trs.length - 1] = trs[trs.length - 1].replace('<tr class="', '<tr class="' + pendingRule.trim() + ' ');
  }

  // 行删除/插入需要「下一原始行的起点」：行内容 + 其 \\ 一并处理，规则线留给下一行
  var nRaw = rawRows.length, hostCursor = 0;
  tblRows.forEach(function (rowInfo) {
    // 行与原始行都按源码顺序递增，游标只向前走：以前每行都从 rawRows[0] 重找，
    // 64000 行的表实测 4.3s（O(行²)）
    var hostRi = -1;
    while (hostCursor < nRaw) {
      var s = base + bodyStart + rawRows[hostCursor].start;
      if (s <= rowInfo.contentStart && rowInfo.contentStart < s + Math.max(rawRows[hostCursor].text.length, 1)) { hostRi = hostCursor; break; }
      hostCursor++;
    }
    rowInfo.nextStart = hostRi >= 0 && hostRi + 1 < nRaw ? base + bodyStart + rawRows[hostRi + 1].start : rowInfo.contentEnd;
    rowInfo.hasFollowingRow = hostRi >= 0 && hostRi + 1 < nRaw;
  });

  // 记录整表元数据（env 给出 \begin...\end 的绝对区间；colspec 内容区间直接可得）
  var prefixLen = env && env.innerStart != null && env.outerStart != null ? env.innerStart - env.outerStart : '\\begin{tabular}'.length;
  var endLen = env && env.outerEnd != null && env.innerEnd != null ? env.outerEnd - env.innerEnd : '\\end{tabular}'.length;
  ctx.tables.push({
    id: tblId,
    envStart: base - prefixLen,
    envEnd: base + inner.length + endLen,
    colspec: colspec,
    colspecStart: g ? base + g.start : -1,
    colspecEnd: g ? base + g.end : -1,
    cols: cols.align.length,
    rows: tblRows,
  });

  return '<table class="tabular" data-tid="' + tblId + '"' + (tableStyle ? ' style="' + tableStyle + '"' : '') + '><tbody>' + trs.join('') + '</tbody></table>';
}

function splitTopLevel(s, sep) {
  var out = [], depth = 0, envDepth = 0, cur = '', start = 0;
  for (var j = 0; j < s.length; j++) {
    var c = s.charAt(j);
    if (c === '$') {
      if (s.charAt(j + 1) === '$') {
        var me = findMathEnd(s, j + 2, '$$');
        if (me > 0) { cur += s.slice(j, me + 2); j = me + 1; continue; }
      } else {
        var me2 = findMathEnd(s, j + 1, '$');
        if (me2 > 0) { cur += s.slice(j, me2 + 1); j = me2; continue; }
      }
    }
    if (c === '\\') {
      if (s.substr(j, 2) === '\\(') {
        var me3 = findMathEnd(s, j + 2, '\\)');
        if (me3 > 0) { cur += s.slice(j, me3 + 2); j = me3 + 1; continue; }
      }
      if (s.substr(j, 2) === '\\[') {
        var me4 = findMathEnd(s, j + 2, '\\]');
        if (me4 > 0) { cur += s.slice(j, me4 + 2); j = me4 + 1; continue; }
      }
      if (s.substr(j, 6) === '\\begin') {
        var bg = readGroup(s, j + 6);
        if (bg && s.indexOf('\\end{' + bg.text + '}', bg.end) >= 0) {
          envDepth++;
          cur += s.slice(j, bg.end + 1);
          j = bg.end;
          continue;
        }
      }
      if (s.substr(j, 4) === '\\end') {
        var eg = readGroup(s, j + 4);
        if (eg) {
          if (envDepth > 0) envDepth--;
          cur += s.slice(j, eg.end + 1);
          j = eg.end;
          continue;
        }
      }
      // \verb 定界符内的 & 属于内容，不是列分隔符
      var vb = verbAt(s, j);
      if (vb) { cur += s.slice(j, vb.next); j = vb.next - 1; continue; }
      cur += c + (s.charAt(j + 1) || ''); j++; continue;
    }
    if (c === '{') depth++;
    if (c === '}') { depth--; if (depth < 0) depth = 0; }
    if (c === sep && depth === 0 && envDepth === 0) { out.push({ text: cur, start: start }); cur = ''; start = j + 1; continue; }
    cur += c;
  }
  out.push({ text: cur, start: start });
  return out;
}

function parseColspec(spec) {
  var align = [], rules = [], widths = [];
  var i = 0;
  var j = 0;
  for (i = 0; i < spec.length; i++) {
    if (j > MAX_COLSPEC_COLS) break; // 畸形规格里 *{n} 反复展开，宁可截断也别把内存吃穿
    var c = spec.charAt(i);
    if (c === '|' || c === ':') { rules[j] = true; continue; }
    if (c === 'l' || c === 'c' || c === 'r') { align[j] = c; j++; continue; }
    if (c === 'X' || c === 'L' || c === 'C' || c === 'R') { align[j] = c === 'C' ? 'c' : c === 'R' ? 'r' : 'l'; j++; continue; } // tabularx 列
    if (c === 'p' || c === 'm' || c === 'b') {
      var e = spec.indexOf('{', i);
      // 列宽会拼进 <td style="width:...">：只接受 TeX 尺寸（texDimCss 白名单），
      // 其余（含注入载荷）丢弃，避免列格式串逃逸出属性区
      if (e > 0) { var be = spec.indexOf('}', e); widths[j] = texDimCss(spec.slice(e + 1, be > 0 ? be : spec.length)) || ''; }
      align[j] = 'l'; j++; continue;
    }
    if (c === '@') { // @{...} 忽略
      var ae = spec.indexOf('}', i);
      if (ae > 0) i = ae;
      continue;
    }
    if (c === '*') { // *{n}{cols} 简化：忽略
      var s1 = spec.indexOf('{', i), e1 = spec.indexOf('}', s1 + 1);
      // 残缺规格（缺右括号）必须收尾：-1 若继续循环会把 i 绕回 0 无限重入本分支，
      // 既冻结主线程又无限撑大 align
      if (s1 < 0 || e1 < 0) break;
      var cnt = +spec.slice(s1 + 1, e1) || 1;
      for (var q = 0; q < Math.min(cnt, MAX_COLSPEC_COLS); q++) { align[j] = 'c'; j++; }
      var e2 = spec.indexOf('}', e1 + 1);
      if (e2 < 0) break;
      i = e2;
      continue;
    }
  }
  return { align: align, rules: rules, widths: widths };
}

// ---------------- TikZ 环境接线 ----------------
function renderTikzEnv(env, ctx, absInnerStart) {
  if (!TIKZ) return '<div class="render-error">' + esc(t('render.tikzMissing')) + '</div>';
  // tikzpicture 的 [opts] 紧跟 \begin{tikzpicture} 之后 —— 配对表 matchEnvs 已把 opts 含进 inner
  var inner = env.inner;
  var optStr = '';
  var m = inner.match(/^\s*\[([^\]]*)\]/);
  if (m) optStr = m[1];
  var picBody = m ? inner.slice(m[0].length) : inner;
  var picBase = absInnerStart + (m ? m[0].length : 0);
  try {
    var res = TIKZ.render(picBody, optStr, picBase, {
      styles: ctx.styles, macros: ctx.macros, tikzsetRanges: ctx.tikzsetRanges, defaultFontPx: 13
    });
    var did = ctx.diagrams.length;
    var w = '<div class="diagram tikz-block" data-did="' + did + '">';
    if (res.svg) w += res.svg;
    else w += '<div class="render-error">' + esc(t('render.diagramError', { msg: (res.warnings || []).join('; ') })) + '</div>';
    w += '</div>';
    ctx.diagrams.push({ id: did, svg: res.svg, nodes: res.nodes, tikzsetRanges: ctx.tikzsetRanges, warnings: res.warnings || [] });
    return w;
  } catch (e) {
    ctx.warn(t('render.tikzError', { msg: e.message || e }), absInnerStart, 'tikz');
    return '<div class="render-error">' + esc(t('render.tikzError', { msg: String(e.message || e) })) + '</div>';
  }
}

// ---------------- TOC ----------------
function buildToc(ctx) {
  if (!ctx.headings.length) return '';
  var out = '<nav class="toc"><h4>' + esc(t('render.contents')) + '</h4><ul>';
  ctx.headings.forEach(function (h) {
    out += '<li class="toc-l' + h.level + '"><a href="#' + h.id + '">' + (h.num ? h.num + '&nbsp;&nbsp;' : '') + esc(h.text) + '</a></li>';
  });
  return out + '</ul></nav>';
}



export { renderLatex };
