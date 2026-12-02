/* 光标前同行文本 → 补全上下文；不在 \ref/\cite 键位则 null。
 * segment = 最后一个 { 内、最后一个逗号之后的键片段（\cite{a,b|} 补 b 且不吞 a） */
import { stripTexComments } from './texComments.js';
const REF_CITE_RE = /\\(eqref|autoref|labelcref|crefrange|pageref|ref|Citealp|Citeauthor|Citeyear|Citep|Citet|Cite|citealp|citeauthor|citeyear|parencite|Parencite|textcite|Textcite|citep|citet|cite|cref|Cref)(\*)?(?:\[[^\]]*\])*\{([^}]*)$/;
export function matchRefContext(before) {
  const m = String(before || '').match(REF_CITE_RE);
  if (!m) return null;
  const body = m[3];
  const comma = body.lastIndexOf(',');
  return { cmd: m[1], isCite: m[1].indexOf('cite') >= 0, segment: comma >= 0 ? body.slice(comma + 1) : body };
}

// 与 lint/预览同一套奇偶反斜杠口径（texComments）。这里必须等长替换：
// pos 是按剥离后的字符串算的，删掉字符会让偏移整体前移，跳转就落到别的行
function stripComments(text) {
  return stripTexComments(text, { keepLength: true });
}

// collectLabels: [{ key, pos, line }] —— pos/line 用于后续展示来源（暂无 UI，先算出来备着）
// 手写 indexOf 游标而不是 /\\label\{([^}]+)\}/g：坏文件里几千个没有 } 的 \label{ 会让
// 正则从每个起点把 [^}]+ 重试到文末，180KB 实测 1.17s、360KB 4.66s（二次方），
// 而补全每敲一下就对所有打开标签调它 —— 一份别人写的 .tex 就能把打字冻住。
const LABEL_NEEDLE = '\\label{';
export function collectLabels(text) {
  const src = stripComments(text);
  const out = [];
  for (let p = src.indexOf(LABEL_NEEDLE); p >= 0; p = src.indexOf(LABEL_NEEDLE, p + LABEL_NEEDLE.length)) {
    const start = p + LABEL_NEEDLE.length;
    const end = src.indexOf('}', start);
    if (end < 0) break;                     // 后面已经没有 } 了，再往前的 \label 同样闭不上
    const key = src.slice(start, end);
    if (key.trim()) out.push({ key: key.trim(), pos: p });
  }
  return out;
}

/* ---- 宏生成的标签 ----
 * 标签不一定字面写在源码里：arXiv 一类模板常把 figure 封成宏
 *   \newcommand{\paperfig}[2]{\begin{figure}…\caption{#2}\label{#1}…\end{figure}}
 *   \paperfig{fig:arch}{The architecture}     ← 这里才出现真正的标签名
 * 纯文本扫描只能看见宏体里的字面 `\label{#1}`：静态检查据此把正文里所有
 * \ref{fig:arch} 报成「未定义的引用」，补全候选里则多出一个叫 #1 的假标签、
 * 真正的标签一个都没有。预览走的是宏展开所以是对的——两边打架。
 *
 * 这里不展开整个宏体（那要连带处理嵌套宏、条件、环境），只回答一个问题：
 * 「哪个参数会被原样放进 \label{…}」。做法是先扫宏定义，再在正文里找它的调用、
 * 按参数个数抓实参，把实参代回 \label 的模板。
 */

// 读 s[i] 起的 {…}，返回内容区间；认 \{ 转义与嵌套。i 可以先有空白
// 水位线：缺右界的坏文件里，每个调用都从这里向后扫到文末找 }，2 万个 \m{ 实测 1.3s
// （二次方）——与 collectLabels/texScan 防的是同一种病态。记下「此处之后已无 }」，
// 起点在它之后的调用直接判失败，整轮回到线性
function braceGroup(s, i, st) {
  while (i < s.length && /\s/.test(s.charAt(i))) i++;
  if (s.charAt(i) !== '{') return null;
  if (st && st.noClose >= 0 && i >= st.noClose) return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s.charAt(j);
    if (c === '\\') { j++; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return { start: i + 1, end: j }; }
  }
  if (st) st.noClose = i;
  return null;
}
// 读 s[i] 起的 […]（内部 {} 中的 ] 不算）；没有就 null。水位线同理
function optGroup(s, i, st) {
  while (i < s.length && /\s/.test(s.charAt(i))) i++;
  if (s.charAt(i) !== '[') return null;
  if (st && st.noBracket >= 0 && i >= st.noBracket) return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s.charAt(j);
    if (c === '\\') { j++; continue; }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === ']' && depth <= 0) return { start: i + 1, end: j };
  }
  if (st) st.noBracket = i;
  return null;
}

/**
 * 扫出本文件里的 \newcommand/\renewcommand/\providecommand/\def 定义。
 * 返回 { name: { argc, opt, body } }（无原型字典）。口径对齐 engines/latex.js 的 scanMacros，
 * 但不依赖它：那个模块带着 KaTeX，索引与静态检查不该为此背上整个渲染引擎。
 */
export function scanMacroDefs(text) {
  const macros = Object.create(null);
  const src = stripComments(text);
  const st = {};   // 水位线：缺右界的定义不反复重扫（见 braceGroup）
  const re = /\\(?:re|provide)?newcommand/g;
  let m;
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length;
    while (i < src.length && /\s/.test(src.charAt(i))) i++;
    if (src.charAt(i) === '*') { i++; while (i < src.length && /\s/.test(src.charAt(i))) i++; }
    if (src.charAt(i) === '{') { i++; while (i < src.length && /\s/.test(src.charAt(i))) i++; }
    if (src.charAt(i) !== '\\') continue;
    let j = i + 1;
    while (j < src.length && /[A-Za-z]/.test(src.charAt(j))) j++;
    if (j === i + 1) continue;
    const name = src.slice(i + 1, j);
    i = j;
    while (i < src.length && /\s/.test(src.charAt(i))) i++;
    if (src.charAt(i) === '}') { i++; while (i < src.length && /\s/.test(src.charAt(i))) i++; }
    let argc = 0, opt = null;
    // [n] 才是参数个数；[默认值] 是首个可选参数的默认值
    const digit = src.slice(i, i + 3);
    if (/^\[\d\]$/.test(digit)) { argc = +digit[1]; i += 3; while (i < src.length && /\s/.test(src.charAt(i))) i++; }
    const og = optGroup(src, i, st);
    if (og) { opt = src.slice(og.start, og.end); i = og.end + 1; }
    const body = braceGroup(src, i, st);
    if (!body) continue;
    macros[name] = { argc, opt, body: src.slice(body.start, body.end) };
  }
  const reDef = /\\def\s*(\\[A-Za-z]+)\s*\{/g;
  while ((m = reDef.exec(src))) {
    const body = braceGroup(src, m.index + m[0].length - 1, st);
    if (body) macros[m[1].slice(1)] = { argc: 0, opt: null, body: src.slice(body.start, body.end) };
  }
  return macros;
}

// 宏体里「名字含参数」的 \label 模板：\label{#1}、\label{fig:#2}。宏体固定，按宏算一次缓存
function labelTemplates(mac) {
  if (mac.templates) return mac.templates;
  const templates = [];
  const st = {};
  let p = 0;
  while (p < mac.body.length) {
    const lb = mac.body.indexOf('\\label{', p);
    if (lb < 0) break;
    const g = braceGroup(mac.body, lb + 6, st);
    if (!g) break;
    const tpl = mac.body.slice(g.start, g.end);
    if (/#\d/.test(tpl)) templates.push(tpl);
    p = g.end + 1;
  }
  mac.templates = templates;
  return templates;
}

/**
 * 返回宏调用生成的标签：[{ key, pos }]。pos 指向正文里该宏调用的反斜杠。
 * 只处理「标签 = 某个参数（或参数拼接的定串）」的宏：\label{#1}、\label{fig:#1}。
 * 标签名若来自宏体里的定串（\label{always}），它字面就在那，collectLabels 本来就扫得到。
 */
export function macroLabels(text, macros) {
  const src = stripComments(text);
  const out = [];
  const names = Object.keys(macros || {});
  if (!names.length) return out;
  // 单遍扫正文里的反斜杠词：比「每个宏名各扫一遍全文」省（宏数 × 文长）
  let i = 0;
  const seen = new Set();
  const st = {};   // 正文的水位线：缺右界的调用不反复重扫（见 braceGroup）
  while (i < src.length) {
    const b = src.indexOf('\\', i);
    if (b < 0) break;
    let j = b + 1;
    while (j < src.length && /[A-Za-z]/.test(src.charAt(j))) j++;
    if (j > b + 1) {
      const name = src.slice(b + 1, j);
      // \newcommand{\foo}{…} 的定义处本身不是调用：宏名紧跟在 { 后面，跳过
      const mac = Object.hasOwn(macros, name) ? macros[name] : null;
      if (mac && !seen.has(name + '@' + b)) {
        seen.add(name + '@' + b);
        const templates = labelTemplates(mac);
        if (templates.length) {
          // 抓实参：口径与渲染引擎一致（首参可选时缺省用默认值）
          const args = [];
          let pos = j, ok = true;
          for (let a = 0; a < mac.argc; a++) {
            if (a === 0 && mac.opt != null) {
              const og = optGroup(src, pos, st);
              if (og) { args.push(src.slice(og.start, og.end)); pos = og.end + 1; }
              else args.push(mac.opt);
              continue;
            }
            const g = braceGroup(src, pos, st);
            if (!g) { ok = false; break; }
            args.push(src.slice(g.start, g.end));
            pos = g.end + 1;
          }
          if (ok) for (const tpl of templates) {
            const key = tpl.replace(/#(\d)/g, (_, d) => args[+d - 1] ?? '').trim();
            if (key && !/^#\d/.test(key)) out.push({ key, pos: b });
          }
        }
      }
    }
    i = j > b + 1 ? j : b + 1;
  }
  return out;
}

/**
 * 一个文件里「实际存在」的标签 = 字面写的 + 宏调用生成的。补全与静态检查都该用它：
 * 字面集合里那个 \label{#1} 的 #1 不是真标签，这里剔掉。
 */
export function collectAllLabels(text) {
  const literal = collectLabels(text).filter(l => !/#\d/.test(l.key));
  const fromMacros = macroLabels(text, scanMacroDefs(text));
  const seen = new Set(literal.map(l => l.key));
  return literal.concat(fromMacros.filter(l => !seen.has(l.key)));
}

// collectBibKeys: 解析 .bib 条目 @type{key, …}，key 到第一个逗号/空白为止
export function collectBibKeys(text) {
  const src = stripComments(text);
  const out = [];
  const re = /@\w+\s*\{\s*([^,}\s]+)/g;
  let m;
  while ((m = re.exec(src))) {
    if (!m[1].trim()) continue;
    out.push({ key: m[1].trim(), pos: m.index });
  }
  return out;
}
