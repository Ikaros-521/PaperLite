/* PaperLite · BibTeX 解析（纯逻辑，Node 可单测）
 *
 * 项目里此前只有键名扫描（projectIndex.collectBibKeys）：门禁要查孤儿引用、
 * 知识库要把用户自己的 .bib 变成可检索文献，都绕不开字段。这里写一个容错的
 * 解析器——用户手写的 .bib 会有嵌套花括号 {B{\'e}zier}、引号值、数字值、
 * # 拼接（month = jan # "-" # 10）、缩写宏（month = jan）、行尾逗号缺失，
 * 全都按「尽力而为」处理，解析不了的条目跳过而不是让整份文件作废。
 *
 * 写出（.bib 生成）不在本文件：复用 citation.js 的 entryToBibTeX/makeBibKey，
 * 它带 LaTeX 危险原语中和，别在这里再造一份不设防的。
 */

/** @param text .bib 全文 @returns [{type, key, fields:{title,author,...}, raw}] */
export function parseBib(text) {
  const s = String(text || '');
  const out = [];
  // 逐个 @type{ 找条目；花括号深度配平找右界，条目内部再解析字段
  const at = /@([A-Za-z]+)\s*\{/g;
  let m;
  while ((m = at.exec(s))) {
    const type = m[1].toLowerCase();
    if (type === 'string' || type === 'preamble' || type === 'comment') continue;
    const body = balancedBody(s, m.index + m[0].length - 1);  // 传入 { 的下标
    if (body == null) { at.lastIndex = m.index + m[0].length; continue; }
    const entry = parseEntryBody(type, body);
    if (entry) out.push(entry);
    at.lastIndex = m.index + m[0].length + body.length;       // 跳过整个条目，正文里的 @ 不会被误认
  }
  return out;
}

// 从 openBrace 起做花括号配平，返回 { 与 } 之间的正文（不含两端）。找不到右界返回 null
function balancedBody(s, openBrace) {
  let depth = 0;
  for (let i = openBrace; i < s.length; i++) {
    const ch = s[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (!depth) return s.slice(openBrace + 1, i);
    }
  }
  return null;
}

function parseEntryBody(type, body) {
  const comma = body.indexOf(',');
  // @comment{}、无键条目都不收
  if (comma < 0) return null;
  const key = body.slice(0, comma).trim();
  if (!key) return null;
  const fields = {};
  let i = comma + 1;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i])) i++;
    const eq = body.indexOf('=', i);
    if (eq < 0) break;
    const name = body.slice(i, eq).trim().toLowerCase();
    if (!name) break;
    i = eq + 1;
    const { value, next } = parseFieldValue(body, i);
    if (value != null) fields[name] = value;
    i = next;
  }
  return { type, key, fields, raw: '@' + type + '{' + body + '}' };
}

// 字段值 = 拼接（#）的一串 {..} | ".." | 数字 | 单词宏。宏不展开（month = jan 原样保留），
// 我们的用途是检索与键名，展开与否无关紧要
function parseFieldValue(body, start) {
  let i = start, out = '';
  for (;;) {
    while (i < body.length && /\s/.test(body[i])) i++;
    const ch = body[i];
    if (ch === '{') {
      const inner = balancedBody(body, i);
      if (inner == null) return { value: out || null, next: body.length };
      out += inner;
      i += inner.length + 2;
    } else if (ch === '"') {
      // 引号串里的花括号不参与配平（BibTeX 规定），找到下一个裸 " 为止
      let j = i + 1;
      while (j < body.length && body[j] !== '"') j++;
      out += body.slice(i + 1, j);
      i = j + 1;
    } else if (ch && /[0-9]/.test(ch)) {
      let j = i;
      while (j < body.length && /[0-9]/.test(body[j])) j++;
      out += body.slice(i, j);
      i = j;
    } else if (ch && /[A-Za-z_\\]/.test(ch)) {
      let j = i;
      while (j < body.length && /[A-Za-z0-9_.:\\+\/-]/.test(body[j])) j++;
      out += body.slice(i, j);
      i = j;
    } else {
      break;
    }
    // # 表示还有一段拼接
    let k = i;
    while (k < body.length && /\s/.test(body[k])) k++;
    if (body[k] === '#') { i = k + 1; continue; }
    i = k;
    break;
  }
  return { value: out.trim() || null, next: i };
}

/** 便捷取值。花括号不剥：{...} 值在解析时已剥过外层，剩下的都是内部保护
 *  花括号（{Need}、{B{\'e}zier}），剥了反而破坏大小写保护语义。 */
export function fieldOf(entry, name) {
  const v = entry && entry.fields && entry.fields[String(name).toLowerCase()];
  return v == null ? '' : String(v).trim();
}

/** 条目 → 可检索文本（kbIndex 的 chunk 用）：title/author/abstract/journal/year 拼一段 */
export function entrySearchText(entry) {
  const parts = [];
  for (const name of ['title', 'author', 'journal', 'booktitle', 'abstract', 'keywords', 'year', 'note']) {
    const v = fieldOf(entry, name);
    if (v) parts.push(bibTextForSearch(v));
  }
  return parts.join('\n');
}

/** LaTeX 命令要给检索「看懂」：重音命令（\'e 这类反斜杠+非字母）整体删除留下
 *  字母本体，命令名（\emph）换成空格，花括号单独剥（不吃相邻空格——否则
 *  B{\'e}zier 会被拆成 e zier 两个断词）。 */
export function bibTextForSearch(text) {
  return String(text || '')
    .replace(/\\[^A-Za-z\s]/g, '')
    .replace(/\\[A-Za-z]+\*?/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/["'`~]/g, '')
    .replace(/\s+/g, ' ').trim();
}
