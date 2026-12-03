/* litSearch：OpenAlex 摘要倒排还原、arXiv Atom 解析、S2/Crossref、BibTeX 生成、web_search 请求形态；studioSettings 读写 */
import assert from 'node:assert/strict';
import {
  openAlexAbstract, parseArxivAtom, parseOpenAlexWorks,
  searchLiterature, webSearch, LIT_SOURCES, WEB_PROVIDERS,
} from '../src/workspace/litSearch.js';
import { loadStudioSettings, saveStudioSettings } from '../src/workspace/studioSettings.js';

/* ---------- openAlexAbstract ---------- */
{
  const inv = { 'Attention': [0, 5], 'is': [1], 'all': [2], 'you': [3], 'need': [4] };
  assert.equal(openAlexAbstract({ abstract_inverted_index: inv }), 'Attention is all you need Attention', '倒排还原（乱序词回位）');
  assert.equal(openAlexAbstract({ abstract_inverted_index: { 'hole': [2] } }), 'hole', '空洞位置过滤');
  assert.equal(openAlexAbstract({}), '');
  assert.equal(openAlexAbstract(null), '');
}

/* ---------- parseOpenAlexWorks ---------- */
{
  const works = parseOpenAlexWorks({
    results: [{
      display_name: 'A study',
      publication_year: 2023,
      doi: 'https://doi.org/10.1234/x',
      authorships: [{ author: { display_name: 'Alice Smith' } }],
      primary_location: { source: { display_name: 'Nature' }, landing_page_url: 'https://example.org/p' },
      abstract_inverted_index: { 'Hello': [0], 'world': [1] },
    }],
  }, 5);
  assert.equal(works[0].doi, '10.1234/x', 'doi 剥前缀');
  assert.equal(works[0].abstract, 'Hello world');
  assert.deepEqual(works[0].authors, ['Alice Smith']);
}

/* ---------- parseArxivAtom ---------- */
{
  const xml = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <title>Attention Is All
      You Need</title>
    <published>2017-06-12T17:57:34Z</published>
    <summary>We propose a new architecture.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
  </entry>
  <entry><id>x</id><title></title></entry>
</feed>`;
  const entries = parseArxivAtom(xml, 5);
  assert.equal(entries.length, 1, '空标题条目丢弃');
  assert.equal(entries[0].title, 'Attention Is All You Need', '跨行标题压空白');
  assert.equal(entries[0].year, 2017);
  assert.deepEqual(entries[0].authors, ['Ashish Vaswani', 'Noam Shazeer']);
  assert.equal(entries[0].source, 'arXiv');
}

/* ---------- searchLiterature：fetch mock + BibTeX 携带 ---------- */
{
  const realFetch = globalThis.fetch;
  let requested = '';
  globalThis.fetch = async (url) => {
    requested = String(url);
    return { ok: true, status: 200, json: async () => ({ results: [{ display_name: 'Mock work', publication_year: 2024, authorships: [], abstract_inverted_index: { 'Abs': [0] } }] }), text: async () => '<feed></feed>' };
  };
  try {
    const rows = await searchLiterature('openalex', 'attention', { limit: 3, existingKeys: [] });
    assert.ok(requested.includes('api.openalex.org') && requested.includes('per-page=3'), 'openalex URL：' + requested);
    assert.equal(rows[0].title, 'Mock work');
    assert.ok(rows[0].key, '生成 BibTeX 键');
    assert.ok(rows[0].bibtex.startsWith('@misc{') && rows[0].bibtex.includes('title = {Mock work}'), 'bibtex 直接可写 .bib：' + rows[0].bibtex);
    // 撞键追加后缀
    const again = await searchLiterature('openalex', 'attention', { existingKeys: new Set([rows[0].key]) });
    assert.notEqual(again[0].key, rows[0].key, '已有键让位给新条目');
    // 未知来源走 openalex 兜底
    const fallback = await searchLiterature('nope', 'x', {});
    assert.ok(fallback.length, '未知来源回落 openalex');
    // HTTP 失败如实抛错（不静默降级）
    globalThis.fetch = async () => ({ ok: false, status: 429 });
    await assert.rejects(() => searchLiterature('arxiv', 'x', {}), /HTTP 429/, '失败要抛出而不是给空结果');
    assert.ok(LIT_SOURCES.includes('semanticscholar') && LIT_SOURCES.length === 4);
  } finally {
    globalThis.fetch = realFetch;
  }
}

/* ---------- webSearch：请求形态与鉴权头 ---------- */
{
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts: opts || {} });
    const u = String(url);
    if (u.includes('serper.dev')) return { ok: true, json: async () => ({ organic: [{ title: 'S', link: 'https://s', snippet: 'sn' }] }) };
    if (u.includes('brave.com')) return { ok: true, json: async () => ({ web: { results: [{ title: 'B', url: 'https://b', description: 'd' }] } }) };
    return { ok: true, json: async () => ({ results: [{ title: 'T', url: 'https://t', content: 'c' }] }) };
  };
  try {
    await assert.rejects(() => webSearch({ provider: 'tavily', apiKey: '' }, 'q'), /no web search key/, '没 key 明确拒绝');
    const tav = await webSearch({ provider: 'tavily', apiKey: 'k' }, 'q', { limit: 3 });
    assert.equal(tav[0].title, 'T');
    assert.equal(JSON.parse(calls.at(-1).opts.body).api_key, 'k', 'tavily key 在请求体');
    const sp = await webSearch({ provider: 'serper', apiKey: 'sk' }, 'q');
    assert.equal(sp[0].title, 'S');
    assert.equal(calls.at(-1).opts.headers['X-API-KEY'], 'sk', 'serper key 在鉴权头');
    const bv = await webSearch({ provider: 'brave', apiKey: 'bk' }, 'q');
    assert.equal(bv[0].title, 'B');
    assert.equal(calls.at(-1).opts.headers['X-Subscription-Token'], 'bk', 'brave key 在订阅头');
    const cu = await webSearch({ provider: 'custom', endpoint: 'https://proxy.example/tavily', apiKey: '' }, 'q');
    assert.equal(cu[0].url, 'https://t', '自定义端点走 Tavily 兼容请求体');
    assert.ok(calls.at(-1).url === 'https://proxy.example/tavily');
    assert.ok(WEB_PROVIDERS.length === 4);
  } finally {
    globalThis.fetch = realFetch;
  }
}

/* ---------- studioSettings：钳制与损坏回退 ---------- */
{
  const mem = {};
  globalThis.localStorage = {
    getItem: k => (k in mem ? mem[k] : null),
    setItem: (k, v) => { mem[k] = String(v); },
    removeItem: k => { delete mem[k]; },
  };
  assert.equal(loadStudioSettings().webSearch.provider, 'tavily', '默认档');
  saveStudioSettings({ webSearch: { provider: 'brave', apiKey: 'k'.repeat(500), endpoint: '' }, autoPipeline: true });
  const saved = loadStudioSettings();
  assert.equal(saved.webSearch.provider, 'brave');
  assert.equal(saved.webSearch.apiKey.length, 400, 'key 超长钳制');
  assert.equal(saved.autoPipeline, true);
  mem['paperlite.studioSettings.v1'] = '{broken json';
  assert.equal(loadStudioSettings().webSearch.provider, 'tavily', '损坏回默认');
  mem['paperlite.studioSettings.v1'] = '{"webSearch":{"provider":"hack"},"autoPipeline":"yes"}';
  const wild = loadStudioSettings();
  assert.equal(wild.webSearch.provider, 'tavily', '野值供应商回默认');
  assert.equal(wild.autoPipeline, false, '布尔只认真值');
}

console.log('litSearch: all tests passed');
