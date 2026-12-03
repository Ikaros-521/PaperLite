/* PaperLite · 研究工作台工具执行器（studioTools）
 *
 * 组合而非重写：fs 类只读工具（列文件/读文件/项目搜索）直接转发给编辑器的
 * makeAgentExecutor——同一套隐藏路径闸、同一套预算与判重；studio 专属工具
 * （知识库/文献/网页/编译/落盘）在这里分发。
 *
 * 写入白名单是这条链的关键约束：工作台的 agent 只许写 research/ 与 draft/
 * （literature/ 由导入流程管理，模板文件归用户）。edit_file/insert_text 的
 * 「局部替换」语义在嵌入面板里没有光标可言，一律指回 save_draft_file 的
 * 整体重写——错误码给 adviceFor，模型下一步就知道该怎么改。
 * 纯逻辑：Node 可单测（kb/lit/web/compile/saveFile 全部闭包注入）。
 */
import { tr, getLang } from '../i18n.js';
import { ok, fail } from './agentTools.js';
import { toolDef, validateCall, contentSig } from './toolRegistry.js';
import { agentPathCheck } from '../fileActions.js';

// 落盘白名单：路径必须落在这些前缀下（agentPathCheck 先做合法性，这里只管边界）
const WRITE_ROOTS = ['research/', 'draft/'];
// 明确拦截并指路的 fs 工具：写类被 save_draft_file 替代，open_file 在工作台
// 没有可见的编辑器可「打开」
const REDIRECT = {
  edit_file: 'rs.degOutsideWhitelist',
  insert_text: 'rs.degOutsideWhitelist',
  create_file: 'rs.degOutsideWhitelist',
  open_file: 'rs.degOpenFile',
};

const briefText = (s) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > 60 ? t.slice(0, 60) + '…' : t;
};

/**
 * @param deps {{
 *   base: (name, args) => Promise<res>,   // 编辑器 agent 执行器（fs 只读工具转发给它）
 *   kb: {                                   // 知识库（kbStore 装配，见 useStudio）
 *     rows: () => any[],                    // 当前可见行（元数据）
 *     search: (query, k) => any[],
 *     read: (doc, chunk, around) => {name, loc, text} | null,
 *   },
 *   lit: (source, query, limit, signal) => Promise<any[]>,
 *   web: (query, limit, signal) => Promise<any[] | null>,   // null = 未配置
 *   compile: () => Promise<{ok, pages?, errors?, logTail?}>,
 *   saveFile: (path, content) => Promise<{ok, msg?, code?, path?}>,
 *   signal?: () => AbortSignal | null,
 * }}
 */
export function makeStudioExecutor(deps) {
  const signal = () => (typeof deps.signal === 'function' ? deps.signal() : null);

  function toolKbList() {
    const L = getLang();
    const rows = deps.kb.rows() || [];
    if (!rows.length) return ok(tr(L, 'rs.kb.empty'));
    const lines = rows.map(r => {
      const pages = r.numPages ? ` · ${tr(L, 'rs.kb.pages', { n: r.numPages })}` : '';
      const warn = r.textless ? ' · ' + tr(L, 'rs.kb.noText') : '';
      return `- ${r.name} [${(r.type || '').toUpperCase()}] ${tr(L, 'rs.kb.chunks', { n: (r.chunks || []).length })}${pages}${warn} (doc: ${r.id})`;
    });
    return { ...ok(lines.join('\n')), sig: contentSig(lines.join('\n')) };
  }

  function toolKbSearch(args) {
    const L = getLang();
    const k = args.k || 6;
    const hits = deps.kb.search(String(args.query || ''), k);
    if (!hits.length) return { ...ok(tr(L, 'agent.searchNoHit', { query: String(args.query || '') })), sig: contentSig('nohit:' + args.query) };
    const lines = hits.map(h => {
      const loc = h.loc || (h.page ? 'p.' + h.page : '');
      return `- [${h.score.toFixed(2)}] ${h.docTitle}${loc ? ' · ' + loc : ''} (doc: ${h.doc}, chunk: ${h.chunk})\n  ${briefText(h.text)}`;
    });
    return { ...ok(lines.join('\n')), sig: contentSig(args.query + '\n' + lines.join('\n')) };
  }

  function toolKbRead(args) {
    const L = getLang();
    const r = deps.kb.read(String(args.doc || ''), args.chunk, args.around !== false);
    if (!r) return fail(tr(L, 'rs.kbReadMiss', { doc: String(args.doc || '') }), 'kb_doc_not_found');
    return { ...ok(`[来源: ${r.name} · ${r.loc}]\n${r.text}`), sig: contentSig(r.text) };
  }

  async function toolLitSearch(args) {
    const L = getLang();
    const rows = await deps.lit(String(args.source || ''), String(args.query || ''), args.limit || 6, signal());
    if (!rows.length) return { ...ok(tr(L, 'rs.litNoHit', { query: String(args.query || '') })), sig: contentSig('litnohit:' + args.query) };
    const lines = rows.map(e => {
      const abs = e.abstract ? '\n  abstract: ' + briefLong(e.abstract, 400) : '';
      return `- [${e.key}] ${e.title} (${e.authors.slice(0, 3).join(', ')}${e.authors.length > 3 ? ' et al.' : ''}, ${e.year || 'n.d.'}, ${e.venue || e.source})${abs}\n  bibtex: ${briefLong(e.bibtex, 600)}`;
    });
    return { ...ok(lines.join('\n')), sig: contentSig(args.query + '\n' + lines.join('\n')) };
  }

  async function toolWebSearch(args) {
    const L = getLang();
    const rows = await deps.web(String(args.query || ''), args.limit || 5, signal());
    if (rows === null) return fail(tr(L, 'rs.webNotConfigured'), 'not_configured');
    if (!rows.length) return { ...ok(tr(L, 'rs.litNoHit', { query: String(args.query || '') })), sig: contentSig('webnohit:' + args.query) };
    const lines = rows.map(r => `- ${r.title}\n  ${r.url}\n  ${briefLong(r.snippet, 300)}`);
    return { ...ok(lines.join('\n')), sig: contentSig(args.query + '\n' + lines.join('\n')) };
  }

  async function toolCompileDraft() {
    const L = getLang();
    const r = await deps.compile();
    if (r.ok) {
      const head = tr(L, 'rs.compile.ok', { pages: r.pages || '?' });
      return { ...ok(head + (r.logTail ? '\n--- log tail ---\n' + r.logTail : '')), sig: contentSig('compileok:' + (r.pages || '')) };
    }
    const lines = (r.errors || []).slice(0, 12).map(e => `- ${e.line != null ? 'L' + e.line : '?'}: ${e.msg}`);
    const kinds = r.kinds ? ` (${r.kinds})` : '';
    return fail(tr(L, 'rs.compile.fail') + kinds + '\n' + lines.join('\n') + (r.logTail ? '\n--- log tail ---\n' + r.logTail : ''), 'compile_failed');
  }

  async function toolSaveDraftFile(args) {
    const L = getLang();
    const checked = agentPathCheck(String(args.path || ''));
    if (checked.code) {
      return fail(tr(L, checked.code === 'hidden_path' ? 'agent.errHiddenPath' : 'app.badFileName', { path: String(args.path || '') }), checked.code);
    }
    const path = checked.path;
    if (!WRITE_ROOTS.some(root => path === root.slice(0, -1) || path.startsWith(root))) {
      return fail(tr(L, 'rs.degOutsideWhitelist'), 'outside_whitelist');
    }
    const r = await deps.saveFile(path, String(args.content == null ? '' : args.content));
    return r && r.ok ? { ...ok(r.msg || 'ok'), file: r.path || path } : fail((r && r.msg) || tr(L, 'agent.errCreateFailed'), (r && r.code) || 'create_failed');
  }

  const execute = async function (name, args) {
    const v = validateCall(name, args);
    if (!v.ok) return fail(v.error, v.code);
    const a = v.args;
    const def = toolDef(name);
    if (!def || (def.domain !== 'studio' && def.domain !== 'fs')) return fail(tr(getLang(), 'agent.errUnknownTool', { name }), 'unknown_tool');
    const redirectKey = REDIRECT[name];
    if (redirectKey) return fail(tr(getLang(), redirectKey), 'outside_whitelist');
    try {
      switch (name) {
        case 'kb_list': return toolKbList();
        case 'kb_search': return toolKbSearch(a);
        case 'kb_read': return toolKbRead(a);
        case 'lit_search': return await toolLitSearch(a);
        case 'web_search': return await toolWebSearch(a);
        case 'compile_draft': return await toolCompileDraft();
        case 'save_draft_file': return await toolSaveDraftFile(a);
        default: return await deps.base(name, a);   // fs 只读工具走编辑器执行器
      }
    } catch (e) {
      const msg = String((e && e.message) || e);
      // lit/web 的 HTTP 失败如实回传（模型可以换来源重试），不包装成工具崩溃
      if (/^HTTP \d+/.test(msg)) return fail(`${name}: ${msg}`, 'remote_http');
      return fail(tr(getLang(), 'agent.toolCrashed', { msg }), 'tool_crashed');
    }
  };

  // 审批弹窗文案：save_draft_file 是工作台唯一的写工具，自己说清「写哪、多大」
  execute.describe = (name, args) => {
    if (name === 'save_draft_file') {
      const content = String((args && args.content) || '');
      return {
        mutates: true, tool: name, path: String((args && args.path) || ''),
        detail: tr(getLang(), 'rs.reviewSave', { n: content.length, first: briefText(content.split('\n')[0] || '') }),
      };
    }
    return typeof deps.base.describe === 'function' ? deps.base.describe(name, args) : { mutates: false, tool: name, path: '', detail: '' };
  };
  execute.level = typeof deps.base.level === 'function' ? deps.base.level : () => 'auto';
  return execute;
}

function briefLong(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}
