/* PaperLite · 研究工作台知识库文本抽取与切块（纯逻辑，Node 可单测）
 *
 * pdfjs 的 getTextContent 返回的是排版片段（str + hasEOL），不是段落；
 * .md/.tex 按标题切；共同的下游口径是「块」：{text, heading, page, loc}。
 * loc 是给人看的定位符（p.3 / 第 2 节 / Introduction），知识代理回答里
 * [来源: 定位符] 用的就是它——模型给的偏移数从来不可信，定位符必须在
 * 抽取时就定好，检索结果原样带出去。
 *
 * 块长上限 1500 字符：够放两三段论证，回传模型时又不至于一条吃掉整个
 * 工具结果配额（agentTools 的 TOOL_RESULT_MAX_CHARS 是 12000，几条命中
 * 一起回来仍绰绰有余）。单段超限按上限硬切，切出的续块定位符带序号。
 */
import { stripTexComments } from '../texComments.js';

export const CHUNK_MAX = 1500;
const HARD_MAX = 2400;

/** 统一出口：超限硬切成多块，续块 loc 带序号方便「同一处」被认出来 */
function emit(out, chunk) {
  const head = { heading: chunk.heading || '', page: chunk.page, loc: chunk.loc || '' };
  const text = String(chunk.text || '').trim();
  if (!text) return;
  if (text.length <= HARD_MAX) { out.push({ ...head, text }); return; }
  const parts = Math.ceil(text.length / HARD_MAX);
  for (let k = 0; k < parts; k++) {
    out.push({ ...head, text: text.slice(k * HARD_MAX, (k + 1) * HARD_MAX),
      loc: head.loc ? head.loc + '(' + (k + 1) + '/' + parts + ')' : '' });
  }
}

/* ---- PDF：pdfjs 片段 → 行 → 块 ---- */

/** 一页的 items（[{str, hasEOL}]）→ 行文本数组。片段拼接时保留单词间隙：
 *  pdfjs 的相邻片段常把一个词拆成两半，直接连接会把它们粘成一个怪词。 */
export function pdfItemsToLines(items) {
  const lines = [];
  let buf = '';
  for (const it of items || []) {
    if (!it || typeof it.str !== 'string') continue;
    const s = it.str;
    if (s) {
      // 前片段结尾与后片段开头都是字母数字类 → 中间是真实的词间隙，补空格
      if (buf && /[A-Za-z0-9)\]}»”]$/.test(buf) && /^[A-Za-z0-9(\[{«“]/.test(s)) buf += ' ';
      buf += s;
    }
    if (it.hasEOL) { lines.push(buf.trim()); buf = ''; }
  }
  if (buf.trim()) lines.push(buf.trim());
  return lines.filter(Boolean);
}

/**
 * 整份 PDF → 块。@param pages [{page:1, items:[...]}]
 * 行聚块：超过半限后在句尾找机会切段；新页必起新块（定位符不横跨两页）。
 * 整页抽不出文本时产出一个「无文本」占位块，让界面能如实说
 * 「这一份是扫描版，建索引时没有文字可检索」。
 */
export function pdfPagesToChunks(pages) {
  const out = [];
  let cur = null;                       // {text, page, heading}
  const flush = () => { if (cur) emit(out, cur); cur = null; };
  for (const p of pages || []) {
    const lines = pdfItemsToLines(p.items);
    if (!lines.length) { flush(); out.push({ text: '', heading: '', page: p.page, loc: 'p.' + p.page, empty: true }); continue; }
    for (const line of lines) {
      if (!cur || cur.page !== p.page) { flush(); cur = { text: '', page: p.page, heading: '' }; }
      if (cur.text && cur.text.length > CHUNK_MAX * 0.6 && /[.!?。！？]$/.test(cur.text)) { flush(); cur = { text: '', page: p.page, heading: '' }; }
      if (cur.text) cur.text += '\n';
      cur.text += line;
      if (cur.text.length >= CHUNK_MAX) flush();
    }
  }
  flush();
  return out;
}

/* ---- Markdown：按标题切 ---- */

/** # 系标题作为块的 heading 保留；标题行本身不进正文。 */
export function markdownToChunks(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let cur = null, heading = '', para = '';
  const flush = () => { if (cur) emit(out, cur); cur = null; };
  const pushPara = () => {
    para = para.trim();
    if (!para) return;
    if (cur && cur.text.length + para.length > CHUNK_MAX) flush();
    if (!cur) cur = { text: '', heading, loc: heading };
    if (cur.text) cur.text += '\n\n';
    cur.text += para;
    para = '';
    if (cur.text.length >= CHUNK_MAX) flush();
  };
  for (const line of lines) {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { pushPara(); flush(); heading = h[2].trim(); continue; }
    if (!line.trim()) { pushPara(); continue; }
    if (para) para += '\n';
    para += line;
  }
  pushPara();
  flush();
  return out;
}

/* ---- LaTeX：按章节切 ---- */

const TEX_SEC_RE = /\\(part|chapter|section|subsection|subsubsection)\*?\s*\{([^}]*)\}/;

/** 先剥注释再按 \section 系切块；第一个章节标题之前的内容（导言区）不进
 *  索引——宏定义与 \usepackage 对「这篇文献讲什么」没有检索价值，进去只会
 *  稀释 BM25。\title 记为文档标题语境但不单独开块。 */
export function texToChunks(text) {
  const lines = stripTexComments(text).split(/\r?\n/);
  const out = [];
  let cur = null, started = false, heading = '', para = '';
  const flush = () => { if (cur) emit(out, cur); cur = null; };
  const pushPara = () => {
    para = para.trim();
    if (!para) return;
    if (cur && cur.text.length + para.length > CHUNK_MAX) flush();
    if (!cur) cur = { text: '', heading, loc: heading };
    if (cur.text) cur.text += '\n\n';
    cur.text += para;
    para = '';
    if (cur.text.length >= CHUNK_MAX) flush();
  };
  for (const line of lines) {
    const m = line.match(TEX_SEC_RE);
    if (m) {
      pushPara();
      flush();
      started = true;
      // part/chapter/section 系开新块；正文里没有这些命令的 tex（如摘要单页）不产块，
      // 由调用方对空结果回落到 plainToChunks
      heading = m[2].trim();
      continue;
    }
    if (!started) continue;
    if (!line.trim()) { pushPara(); continue; }
    if (para) para += '\n';
    para += line;
  }
  pushPara();
  flush();
  return out;
}

/* ---- 通用兜底：无结构的纯文本按段落合并 ---- */

export function plainToChunks(text) {
  const paras = String(text || '').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  const out = [];
  let cur = null;
  for (const p of paras) {
    if (cur && cur.text.length + p.length > CHUNK_MAX) { if (cur) emit(out, cur); cur = null; }
    if (!cur) cur = { text: '', heading: '', loc: '' };
    if (cur.text) cur.text += '\n\n';
    cur.text += p;
    if (cur.text.length >= CHUNK_MAX) { emit(out, cur); cur = null; }
  }
  if (cur) emit(out, cur);
  return out;
}
