/* PaperLite · 研究工作台文献/网页检索网络层（纯逻辑，Node 可单测）
 *
 * 与 citationSearch.js（Crossref/OpenAlex/DBLP 三家，CiteDialog 用）的分工：
 * 这一层服务 agent 的 lit_search 工具，多了 arXiv 与 Semantic Scholar，
 * 并在每条结果上带摘要与 BibTeX——写文献阶段要的是「能直接进 references.bib
 * 的真实条目 + 支撑论断用的摘要」，不是检索弹窗里的候选列表。
 * BibTeX 生成复用 citation.js 的 entryToBibTeX（带危险原语中和）。
 *
 * 网页搜索是可选能力：用户在设置里自备 key（Tavily / Serper / Brave /
 * 自定义 Tavily 兼容端点）。key 只存本机 localStorage，随请求发给对应服务；
 * 没配置时工具直接不可见，不发给模型一个必然失败的调用。
 * 各家是否允许浏览器直连（CORS）随实现实测，结论如实写进 README——
 * 不允许直连的供应商走「自定义端点」由用户自备代理。
 */
import { entryToBibTeX, makeBibKey } from '../citation.js';

export const LIT_SOURCES = ['openalex', 'arxiv', 'semanticscholar', 'crossref'];

const LIMIT_DEFAULT = 6;

/* ---- OpenAlex：摘要以倒排索引下发（词 → 出现位置数组），还原成句子 ---- */

export function openAlexAbstract(work) {
  const inv = work && work.abstract_inverted_index;
  if (!inv) return '';
  const words = [];
  for (const [w, positions] of Object.entries(inv)) {
    for (const p of positions || []) words[p] = w;
  }
  return words.filter(Boolean).join(' ');
}

export function parseOpenAlexWorks(json, limit) {
  const items = (json && Array.isArray(json.results)) ? json.results : [];
  return items.slice(0, limit).map(it => {
    const authors = (it.authorships || []).map(a => a.author && a.author.display_name).filter(Boolean);
    const doi = String(it.doi || '').replace(/^https?:\/\/doi\.org\//, '');
    return {
      title: it.display_name || '',
      authors,
      year: it.publication_year || null,
      venue: (it.primary_location && it.primary_location.source && it.primary_location.source.display_name) || '',
      doi,
      url: (it.primary_location && it.primary_location.landing_page_url) || it.id || '',
      abstract: openAlexAbstract(it),
      source: 'OpenAlex',
    };
  }).filter(e => e.title);
}

/* ---- arXiv：Atom XML，容错正则解析（无需 DOMParser，Node 测试可跑） ---- */

function xmlText(block, tag) {
  const m = block.match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)</' + tag + '>', 'i'));
  return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim() : '';
}

export function parseArxivAtom(xml, limit) {
  const out = [];
  const entries = String(xml || '').split(/<entry>/).slice(1);
  for (const raw of entries.slice(0, limit)) {
    const id = xmlText(raw, 'id');
    const title = xmlText(raw, 'title').replace(/\s+/g, ' ');
    if (!title) continue;
    const authors = [];
    const authorRe = /<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g;
    let am;
    while ((am = authorRe.exec(raw))) authors.push(am[1].trim());
    out.push({
      title,
      authors,
      year: (xmlText(raw, 'published').match(/^(\d{4})/) || [])[1] ? +xmlText(raw, 'published').slice(0, 4) : null,
      venue: 'arXiv',
      doi: '',
      url: id,
      abstract: xmlText(raw, 'summary').replace(/\s+/g, ' '),
      source: 'arXiv',
    });
  }
  return out;
}

/* ---- Semantic Scholar ---- */

function parseS2(json, limit) {
  const items = json && json.data && Array.isArray(json.data) ? json.data : [];
  return items.slice(0, limit).map(it => ({
    title: it.title || '',
    authors: (it.authors || []).map(a => a.name).filter(Boolean),
    year: it.year || null,
    venue: it.venue || '',
    doi: (it.externalIds && it.externalIds.DOI) || '',
    url: it.url || '',
    abstract: it.abstract || '',
    source: 'Semantic Scholar',
  })).filter(e => e.title);
}

/* ---- Crossref：归一化口径与 citation.js 一致，这里补摘要字段（Crossref 通常无） ---- */

function parseCrossrefWorks(json, limit) {
  const items = (json && json.message && Array.isArray(json.message.items)) ? json.message.items : [];
  return items.slice(0, limit).map(it => ({
    title: (it.title || [])[0] || '',
    authors: (it.author || []).map(a => [a.family, a.given].filter(Boolean).join(', ')).filter(Boolean),
    year: (it.issued && it.issued['date-parts'] || [])[0] && it.issued['date-parts'][0][0] || null,
    venue: (it['container-title'] || [])[0] || '',
    doi: it.DOI || '',
    url: it.URL || '',
    abstract: String(it.abstract || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    source: 'Crossref',
  })).filter(e => e.title);
}

/* ---- 统一入口 ---- */

function sourceUrl(source, query, limit) {
  const q = encodeURIComponent(query);
  switch (source) {
    case 'openalex': return 'https://api.openalex.org/works?mailto=paperlite-users@example.org&search=' + q + '&per-page=' + limit;
    case 'arxiv': return 'https://export.arxiv.org/api/query?search_query=all:' + q + '&max_results=' + limit;
    case 'semanticscholar': return 'https://api.semanticscholar.org/graph/v1/paper/search?query=' + q + '&limit=' + limit + '&fields=title,authors,year,venue,abstract,externalIds,url';
    case 'crossref': return 'https://api.crossref.org/works?rows=' + limit + '&query=' + q;
    default: return null;
  }
}

function parseSource(source, body, limit) {
  switch (source) {
    case 'openalex': return parseOpenAlexWorks(body, limit);
    case 'arxiv': return parseArxivAtom(body, limit);
    case 'semanticscholar': return parseS2(body, limit);
    case 'crossref': return parseCrossrefWorks(body, limit);
    default: return [];
  }
}

/**
 * 学术检索。单个来源失败抛 Error('HTTP xxx')，由工具层决定降级到下一家；
 * 不在这里做静默 fallback——agent 需要知道「arXiv 没搜到」和「arXiv 请求挂了」
 * 是两回事，后者可能换个来源就成。
 * @returns [{title, authors, year, venue, doi, url, abstract, source, bibtex, key}]
 */
export async function searchLiterature(source, query, { signal, limit, existingKeys } = {}) {
  const src = LIT_SOURCES.includes(source) ? source : 'openalex';
  const n = Math.min(Math.max(1, limit || LIMIT_DEFAULT), 12);
  const url = sourceUrl(src, query, n);
  if (!url) throw new Error('unknown source: ' + source);
  const r = await fetch(url, { signal: signal || undefined });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const body = src === 'arxiv' ? await r.text() : await r.json();
  const taken = existingKeys instanceof Set ? existingKeys : new Set(existingKeys || []);
  return parseSource(src, body, n).map(e => {
    const key = makeBibKey(e, taken);
    taken.add(key);
    return { ...e, key, bibtex: entryToBibTeX(e, key) };
  });
}

/* ---- 网页搜索（可选，自备 key） ---- */

export const WEB_PROVIDERS = ['tavily', 'serper', 'brave', 'custom'];

/**
 * @param cfg {provider, apiKey, endpoint}  studioSettings 里的 webSearch 段
 * @returns [{title, url, snippet}]
 */
export async function webSearch(cfg, query, { signal, limit } = {}) {
  const n = Math.min(Math.max(1, limit || 5), 10);
  const key = String((cfg && cfg.apiKey) || '');
  const provider = cfg && WEB_PROVIDERS.includes(cfg.provider) ? cfg.provider : 'tavily';
  if (!key && provider !== 'custom') throw new Error('no web search key');
  let r;
  if (provider === 'serper') {
    r = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: query, num: n }),
      signal: signal || undefined,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return (j.organic || []).slice(0, n).map(x => ({ title: x.title || '', url: x.link || '', snippet: x.snippet || '' }));
  }
  if (provider === 'brave') {
    r = await fetch('https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(query) + '&count=' + n, {
      headers: { 'X-Subscription-Token': key, Accept: 'application/json' },
      signal: signal || undefined,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return ((j.web && j.web.results) || []).slice(0, n).map(x => ({ title: x.title || '', url: x.url || '', snippet: x.description || '' }));
  }
  // tavily 与 custom（Tavily 兼容端点）同一种请求体
  const endpoint = provider === 'custom' ? String((cfg && cfg.endpoint) || '') : 'https://api.tavily.com/search';
  if (!endpoint) throw new Error('no web search endpoint');
  r = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: key, query, max_results: n }),
    signal: signal || undefined,
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  return (j.results || []).slice(0, n).map(x => ({ title: x.title || '', url: x.url || '', snippet: x.content || '' }));
}
