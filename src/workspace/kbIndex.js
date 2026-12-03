/* PaperLite · 研究工作台知识库检索（纯逻辑，Node 可单测）
 *
 * v1 是词法检索：BM25 + 中英混合分词，不依赖嵌入模型（渠道没配 embedModel、
 * 或用户不想把文献内容发给第三方时也能用）。索引行结构里预留 vec 字段，
 * 语义检索属于后续批次，这里不实现。
 *
 * 与 llm.retrieve（单文档、每次现算嵌入）的区别：这里是对整库的持久索引，
 * 由 kbStore 落 IndexedDB，检索零网络开销；分数按第一名归一到 0–1，
 * 供知识代理的「< 0.5 只能以弱匹配方式引用」规则使用。
 *
 * 分词口径：拉丁字母数字串小写成一个词（允许内部 ' - 连字符）；CJK 逐字
 * 一元词 + 相邻二元词（bigram）。只出一元词中文歧义大（「研究生命」），
 * 只出 bigram 又伤召回，两条都要。词元顺序与 BM25 无关，两次遍历各出各的。
 */

const K1 = 1.2, B = 0.75;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/;

/** 一段文本 → 词元数组。拉丁词小写；CJK 拆一元 + 二元。 */
export function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const out = [];
  const latin = /[a-z0-9]+(?:['’\-][a-z0-9]+)*/g;
  let m;
  while ((m = latin.exec(s))) out.push(m[0]);
  for (let i = 0; i < s.length; i++) {
    if (!CJK_RE.test(s[i])) continue;
    out.push(s[i]);
    // 与前一个字符凑 bigram：前一字不是 CJK（拉丁/标点/边界）自然不成对，无需区间守卫
    if (i > 0 && CJK_RE.test(s[i - 1])) out.push(s[i - 1] + s[i]);
  }
  return out;
}

/**
 * 建整库索引。
 * @param chunks [{doc, docTitle, heading, page, loc, text}]  doc=文档 id，loc=给人看的定位符
 * 标题命中 ×3、小节标题 ×2：题目出现的关键词几乎必然是这篇文献的主题，
 * 正文偶提的词不该压过标题命中的文献。
 */
export function buildIndex(chunks) {
  const list = [];
  const df = new Map();       // 词元 → 含它的块数
  let totalLen = 0;
  for (const c of chunks || []) {
    const text = String(c && c.text || '');
    if (!text.trim()) continue;
    const tf = new Map();
    const add = (tokens, w) => { for (const tk of tokens) tf.set(tk, (tf.get(tk) || 0) + w); };
    add(tokenize(text), 1);
    add(tokenize(c.docTitle || ''), 3);
    add(tokenize(c.heading || ''), 2);
    for (const tk of tf.keys()) df.set(tk, (df.get(tk) || 0) + 1);
    const len = [...tf.values()].reduce((a, b) => a + b, 0);
    list.push({ chunk: c, tf, len });
    totalLen += len;
  }
  return {
    list,
    df,
    n: list.length,
    avgLen: list.length ? totalLen / list.length : 0,
    idf(tk) {
      const d = this.df.get(tk) || 0;
      // Lucene 式 +1：任何词元的 idf 都为正，query 含未见过的词不会把整条分数打成负
      return Math.log((this.n - d + 0.5) / (d + 0.5) + 1);
    },
  };
}

/**
 * 检索。@returns [{chunk, score, raw}] 按 score 降序；score = raw / 最高分（0–1），
 * 空索引或零分时返回空数组——弱匹配阈值拿不到第一名就没意义。
 */
export function search(index, query, k) {
  if (!index || !index.n) return [];
  const q = tokenize(query);
  if (!q.length) return [];
  const scored = [];
  for (const item of index.list) {
    let raw = 0, hit = false;
    for (const tk of q) {
      const tf = item.tf.get(tk);
      if (!tf) continue;
      hit = true;
      const norm = tf * (K1 + 1) / (tf + K1 * (1 - B + B * item.len / (index.avgLen || 1)));
      raw += index.idf(tk) * norm;
    }
    if (hit) scored.push({ chunk: item.chunk, raw });
  }
  scored.sort((a, b) => b.raw - a.raw);
  if (!scored.length || !scored[0].raw) return [];
  const top = scored[0].raw;
  return scored.slice(0, Math.max(1, k || 6)).map(x => ({ chunk: x.chunk, raw: x.raw, score: x.raw / top }));
}
