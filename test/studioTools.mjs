/* studioTools：分发、fs 只读转发、写入白名单、未配置 web_search 的诚实失败、kb/lit 结果格式 */
import assert from 'node:assert/strict';
import { makeStudioExecutor } from '../src/workspace/studioTools.js';
import { makeAgentExecutor } from '../src/workspace/agentTools.js';
import { setLang } from '../src/i18n.js';

setLang('zh');

/* ---------- 基座执行器（fs 只读转发用） ---------- */
function makeBase() {
  const tab = { id: 't1', name: 'main.tex', path: 'main.tex', doc: fakeDoc('hello world\nsecond line') };
  return makeAgentExecutor({
    cm: () => tab.doc,
    tabs: () => [tab],
    activeId: () => 't1',
    tabPath: t => t.path,
    folderIndex: () => ({ texFiles: [{ path: 'main.tex', source: tab.doc.getValue() }], bibFiles: [], textFiles: [], imageFiles: [] }),
    rootDir: () => null,
    getDiagnostics: () => [],
    beforeEdit: () => null,
    createFile: async () => ({ ok: true }),
    openByPath: async () => ({ ok: true }),
  });
}
function fakeDoc(text) {
  let value = text;
  return {
    getValue: () => value,
    posFromIndex: i => ({ line: 0, ch: i }),
    replaceRange: (n, f, t) => { value = value.slice(0, f.ch) + n + value.slice(t.ch); },
    getSelection: () => '',
  };
}

function makeDeps(over = {}) {
  const calls = [];
  const kbRows = over.kbRows || [
    { id: 'lit:p1:a.pdf', name: 'a.pdf', type: 'pdf', numPages: 12, chunks: [{ text: 'attention is all you need' }] },
    { id: 'm:mount1:bib/x.bib', name: 'x.bib', type: 'bib', chunks: [{ text: '@article{k1, title={Deep}}', loc: '@k1' }] },
  ];
  return {
    calls,
    base: makeBase(),
    kb: {
      rows: () => kbRows,
      search: (query, k) => (query.toLowerCase().includes('attention')
        ? [{ doc: 'lit:p1:a.pdf', docTitle: 'a.pdf', loc: 'p.1', chunk: 0, score: 1, text: 'attention is all you need' }]
        : []),
      read: (doc, chunk) => doc === 'lit:p1:a.pdf' ? { name: 'a.pdf', loc: 'p.1', text: 'attention is all you need' } : null,
    },
    lit: async (source, query, limit) => {
      calls.push(['lit', source, query, limit]);
      return [{ key: 'vaswani2017attention', title: 'Attention Is All You Need', authors: ['Vaswani'], year: 2017, venue: 'NeurIPS', abstract: 'We propose the Transformer.', bibtex: '@article{vaswani2017attention, title={Attention Is All You Need}}' }];
    },
    web: async (query, limit) => {
      calls.push(['web', query, limit]);
      return over.webResults !== undefined ? over.webResults : [{ title: 'T', url: 'https://t', snippet: 's' }];
    },
    compile: async () => {
      calls.push(['compile']);
      return over.compileResult || { ok: true, pages: 9 };
    },
    saveFile: async (path, content) => {
      calls.push(['save', path, content.length]);
      return { ok: true, path, msg: 'saved ' + path };
    },
    signal: () => null,
  };
}

/* ---------- kb 三件套 ---------- */
{
  const ex = makeStudioExecutor(makeDeps());
  const list = await ex('kb_list', {});
  assert.ok(list.ok && list.result.includes('a.pdf') && list.result.includes('PDF') && list.result.includes('doc: lit:p1:a.pdf'), '元数据含类型与 doc id：' + list.result);
  assert.ok(list.sig, '只读工具带签名供判重');

  const hit = await ex('kb_search', { query: 'attention' });
  assert.ok(hit.ok && hit.result.includes('a.pdf') && hit.result.includes('p.1') && hit.result.includes('chunk: 0'), '命中带定位符与块号');
  assert.ok(hit.result.includes('[1.00]'), '分数归一化展示');

  const miss = await ex('kb_read', { doc: 'nope' });
  assert.equal(miss.ok, false);
  assert.equal(miss.code, 'kb_doc_not_found');
  const read = await ex('kb_read', { doc: 'lit:p1:a.pdf', chunk: 0 });
  assert.ok(read.ok && read.result.includes('[来源: a.pdf · p.1]') && read.result.includes('attention'), '读块带来源头');

  const none = await ex('kb_search', { query: 'zzz-no-such' });
  assert.ok(none.ok && none.result.length > 0, '空命中也是一条回执（不是失败）');
}

/* ---------- lit_search / web_search ---------- */
{
  const d = makeDeps();
  const ex = makeStudioExecutor(d);
  const lit = await ex('lit_search', { query: 'attention transformer', source: 'openalex', limit: 3 });
  assert.ok(lit.ok && lit.result.includes('[vaswani2017attention]') && lit.result.includes('bibtex:'), '文献条目带 key 与 bibtex');
  assert.deepEqual(d.calls[0], ['lit', 'openalex', 'attention transformer', 3], '参数透传');

  const web = await ex('web_search', { query: 'dataset' });
  assert.ok(web.ok && web.result.includes('https://t'), '网页结果');
  const noWeb = makeStudioExecutor(makeDeps({ webResults: null }));
  const blocked = await noWeb('web_search', { query: 'x' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'not_configured', '未配置诚实失败而非编造');
  assert.ok(blocked.result.includes('未配置') || blocked.result.includes('settings'), '错误信息指路设置');
}

/* ---------- compile_draft ---------- */
{
  const okEx = makeStudioExecutor(makeDeps());
  const okRes = await okEx('compile_draft', {});
  assert.ok(okRes.ok && okRes.result.includes('9'), '成功带页数');
  const failEx = makeStudioExecutor(makeDeps({ compileResult: { ok: false, errors: [{ line: 12, msg: 'Undefined control sequence' }], logTail: 'tail...' } }));
  const failRes = await failEx('compile_draft', {});
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'compile_failed');
  assert.ok(failRes.result.includes('L12') && failRes.result.includes('Undefined control sequence'), '错误带行号与信息');
}

/* ---------- save_draft_file：白名单 ---------- */
{
  const ex = makeStudioExecutor(makeDeps());
  for (const good of ['research/idea.md', 'draft/main.tex', 'draft/sections/intro.tex']) {
    const r = await ex('save_draft_file', { path: good, content: 'x' });
    assert.ok(r.ok, '白名单内可写：' + good);
  }
  for (const bad of ['main.tex', 'literature/paper.pdf', 'figures/a.png', 'template.tex']) {
    const r = await ex('save_draft_file', { path: bad, content: 'x' });
    assert.equal(r.ok, false, '白名单外拒绝：' + bad);
    assert.equal(r.code, 'outside_whitelist', bad + ' 的错误码');
    assert.ok(r.result.includes('save_draft_file'), '拒绝信息指路正确的工具');
  }
  // 隐藏路径与非法名在路径检查层就拦住
  assert.equal((await ex('save_draft_file', { path: '.latexmkrc', content: 'x' })).code, 'hidden_path');
  assert.equal((await ex('save_draft_file', { path: 'con.tex', content: 'x' })).code, 'bad_name');
  // 转发层拒绝 edit_file 类
  const redirect = await ex('edit_file', { old_text: 'hello', new_text: 'hi' });
  assert.equal(redirect.ok, false);
  assert.equal(redirect.code, 'outside_whitelist');
}

/* ---------- fs 只读转发 ---------- */
{
  const ex = makeStudioExecutor(makeDeps());
  const files = await ex('list_files', {});
  assert.ok(files.ok && files.result.includes('main.tex'), 'list_files 走基座');
  const read = await ex('read_file', { path: 'main.tex', from_line: 2, max_lines: 1 });
  assert.ok(read.ok && read.result === 'second line', 'read_file 行区间走基座');
}

/* ---------- describe（审批弹窗） ---------- */
{
  const ex = makeStudioExecutor(makeDeps());
  const d1 = ex.describe('save_draft_file', { path: 'research/idea.md', content: '第一行\n很长' });
  assert.ok(d1.mutates && d1.path === 'research/idea.md' && d1.detail.includes('第一行'), 'save_draft_file 的审批描述');
  const d2 = ex.describe('read_file', { path: 'x' });
  assert.equal(d2.mutates, false, '只读工具的描述透传基座');
}

/* ---------- 参数校验先行 ---------- */
{
  const ex = makeStudioExecutor(makeDeps());
  const bad = await ex('kb_search', {});
  assert.equal(bad.code, 'missing_arg', 'query 必填在注册表');
  const long = await ex('lit_search', { query: 'x'.repeat(201) });
  assert.equal(long.code, 'arg_too_long');
  const unknown = await ex('hack_the_planet', {});
  assert.equal(unknown.code, 'unknown_tool');
}

console.log('studioTools: all tests passed');
