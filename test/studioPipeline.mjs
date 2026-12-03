/* studioPipeline + studioStore：mock SSE 下六阶段编排、交付物判定、检查点拆分、
 * 中止语义；清单/批注/评审解析的容错 */
import assert from 'node:assert/strict';
import { STAGES, runStage, runPipeline, checkDeliverable } from '../src/workspace/studioPipeline.js';
import {
  defaultManifest, parseManifest, stringifyManifest, parseSpecText,
  parseAnnotations, parseReview, reviewToMarkdown,
} from '../src/workspace/studioStore.js';
import { setLang } from '../src/i18n.js';

setLang('zh');

/* ---------- mock SSE：第一轮发 save_draft_file，第二轮终答 ---------- */
function sseResponse(content) {
  const body = 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'
    + 'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }) + '\n\n'
    + 'data: [DONE]\n\n';
  const chunk = new TextEncoder().encode(body);
  let sent = false;
  return { ok: true, status: 200, headers: new Map(), body: { getReader: () => ({ read: async () => (sent++ ? { done: true } : { done: false, value: chunk }) }) } };
}

const channel = { protocol: 'openai', baseUrl: 'http://127.0.0.1:8788/v1', chatModel: 'mock-model', apiKey: '' };

function makeWorld() {
  const files = new Map();   // 项目文件：路径 -> 内容
  const requests = [];
  const realFetch = globalThis.fetch;
  // 按阶段提示词选交付路径（交付物判定按真实路径查文件，mock 必须写对地方）
  const STAGE_OUT = {
    产出研究提纲: ['research/outline.md', '# 标题\n\n要点'],
    安放文献: ['draft/references.bib', '@article{k1, title={T}}'],
    规划图表: ['research/figures.md', '## fig:overview'],
    逐节起草: ['draft/main.tex', '\\documentclass{article}\n\\input{sections/intro}'],
    三遍打磨: ['research/annotations.md', '学科：x\n判定：支持\n原句：a'],
    编译并修复: ['research/compile-report.md', '- L12: fixed'],
  };
  globalThis.fetch = async (u, opts) => {
    const body = JSON.parse(opts.body);
    const all = body.messages.map(m => m.content).join('\n');
    requests.push(all);
    const hasToolResult = body.messages.some(m => m.role === 'user' && String(m.content).includes('WROTE'));
    if (hasToolResult) return sseResponse('阶段完成。WROTE');
    const hit = Object.keys(STAGE_OUT).find(k => all.includes(k)) || '产出研究提纲';
    const [path, content] = STAGE_OUT[hit];
    const block = JSON.stringify({ tool: 'save_draft_file', args: { path, content } });
    return sseResponse('我先落盘：\n```tool\n' + block + '\n```');
  };
  const world = {
    files, requests,
    execute: async (name, args) => {
      if (name === 'save_draft_file') { files.set(args.path, args.content); return { ok: true, result: 'saved ' + args.path }; }
      if (name === 'read_file') return { ok: true, result: files.get(args.path) || '（空）' };
      return { ok: true, result: 'OK' };
    },
    readFile: async p => files.get(p) != null ? files.get(p) : null,
    restoreFetch: () => { globalThis.fetch = realFetch; },
  };
  return world;
}

const manifest = { ...defaultManifest(), title: '测试研究', venue: 'en', evidenceMode: 'synthetic', lang: 'zh', numberPolicy: 'pending', figs: true, spec: { sections: ['引言', '方法'] } };

/* ---------- runStage：落盘 → 交付物校验通过 ---------- */
{
  const w = makeWorld();
  try {
    const r = await runStage({
      id: 'outline', channel, execute: w.execute, readFile: w.readFile,
      brief: '知识库：2 篇', lang: 'zh', numPolicy: manifest.numberPolicy, figs: true,
      approval: 'auto',
    });
    assert.ok(r.ok, '落盘后阶段通过：' + JSON.stringify(r));
    assert.ok(w.files.get('research/outline.md').includes('# 标题'), '交付物真实写入');
    assert.ok(w.requests[0].includes('流水线的执行代理'), '系统提示是流水线人格');
    assert.ok(w.requests[0].includes('产出研究提纲'), '阶段任务是提纲');
    assert.ok(w.requests[0].includes('知识库：2 篇'), '研究简报作为 doc 注入');
    assert.ok(!w.requests[0].includes('set_plan'), '流水线不开计划模式');
    assert.ok(r.usage && r.usage.input > 0, '用量被带出');
  } finally { w.restoreFetch(); }
}

/* ---------- runStage：没落盘 → 交付物缺失 ---------- */
{
  const w = makeWorld();
  try {
    globalThis.fetch = async () => sseResponse('我直接口述结论，不写文件。');
    const r = await runStage({ id: 'outline', channel, execute: w.execute, readFile: w.readFile, lang: 'zh', numPolicy: 'pending' });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'rs.deliverMissing', '不落盘就是失败：' + r.reason);
  } finally { w.restoreFetch(); }
}

/* ---------- checkDeliverable 判定表 ---------- */
{
  const rf = async p => filesOf[p] || null;
  const filesOf = {};
  filesOf['draft/references.bib'] = '@article{k1}';
  filesOf['draft/main.tex'] = '\\documentclass{article}';
  assert.equal(await checkDeliverable('lit', rf), null, 'bib 要有 @');
  assert.equal(await checkDeliverable('write', rf), null, 'main.tex 要有 documentclass');
  filesOf['draft/main.tex'] = '正文';
  assert.ok(await checkDeliverable('write', rf), '无 documentclass 判失败');
  assert.equal(await checkDeliverable('figs', rf, { figs: false }), null, 'figs 关闭时图表阶段自动通过');
  filesOf['research/figures.md'] = '有';
  assert.equal(await checkDeliverable('figs', async p => null, { figs: true }), 'rs.deliverMissing', 'figs 开着但没文件');
  filesOf['research/compile-report.md'] = '修复记录';
  assert.equal(await checkDeliverable('compile', rf), null);
  assert.equal(await checkDeliverable('nope', rf), 'rs.badStage');
}

/* ---------- runPipeline：顺序、事件序列、失败即停 ---------- */
{
  const w = makeWorld();
  try {
    const events = [];
    const r = await runPipeline({
      ids: ['outline', 'lit'], channel, execute: w.execute, readFile: w.readFile,
      brief: '', spec: manifest, approval: 'auto',
      onStage: (id, status) => events.push(id + ':' + status),
    });
    assert.deepEqual(r.completed, ['outline', 'lit']);
    assert.deepEqual(events, ['outline:running', 'outline:done', 'lit:running', 'lit:done'], '事件序列');
    assert.ok(w.files.has('draft/references.bib'), '第二阶段交付物落盘');
  } finally { w.restoreFetch(); }

  // 第二阶段失败 → completed 停在第一阶段
  const w2 = makeWorld();
  try {
    globalThis.fetch = async () => sseResponse('不做。');
    const events = [];
    const r = await runPipeline({
      ids: ['outline', 'lit'], channel, execute: w2.execute, readFile: w2.readFile,
      brief: '', spec: manifest, onStage: (id, status) => events.push(id + ':' + status),
    });
    assert.deepEqual(r.completed, []);
    assert.equal(r.failed.id, 'outline');
    assert.equal(events[events.length - 1], 'outline:failed');
  } finally { w2.restoreFetch(); }

  // 预先中止 → aborted
  const ac = new AbortController();
  ac.abort();
  const events = [];
  const r3 = await runPipeline({
    ids: ['outline'], channel, execute: w2.execute, readFile: w2.readFile,
    brief: '', spec: manifest, signal: ac.signal, onStage: (id, s) => events.push(id + ':' + s),
  });
  assert.equal(r3.aborted, true);
  assert.deepEqual(events, ['outline:aborted']);
}

/* ---------- 检查点拆分：outline 单跑，其余继续 ---------- */
{
  const w = makeWorld();
  try {
    const first = await runPipeline({ ids: ['outline'], channel, execute: w.execute, readFile: w.readFile, brief: '', spec: manifest });
    assert.deepEqual(first.completed, ['outline']);
    // 用户「继续」后跑剩余五阶段
    const second = await runPipeline({ ids: ['lit', 'figs', 'write', 'refine', 'compile'], channel, execute: w.execute, readFile: w.readFile, brief: '', spec: manifest });
    assert.deepEqual(second.completed, ['lit', 'figs', 'write', 'refine', 'compile']);
    for (const p of ['draft/references.bib', 'research/figures.md', 'draft/main.tex', 'research/annotations.md', 'research/compile-report.md']) {
      assert.ok(w.files.has(p), '续跑交付物齐：' + p);
    }
  } finally { w.restoreFetch(); }
}

/* ---------- studioStore：清单与解析 ---------- */
{
  const m = { ...defaultManifest(), title: 'T', stages: { outline: 'done' } };
  const parsed = parseManifest(stringifyManifest(m));
  assert.equal(parsed.title, 'T');
  assert.equal(parsed.stages.outline, 'done');
  assert.equal(parseManifest('{broken').venue, 'en', '损坏回默认');
  assert.equal(parseManifest('{"stages":{"outline":"hack"}}').stages.outline, 'idle', '野值阶段状态回 idle');
  assert.equal(parseManifest('{"spec":{"sections":["A", "", 42]}}').spec.sections.length, 1, '章节列表清洗');
  assert.ok(stringifyManifest(parseManifest('{}')).trim().endsWith('}'), '可往返序列化');

  const spec = parseSpecText('# 我的题目\n\n## 引言\n## 方法\n');
  assert.equal(spec.title, '我的题目');
  assert.deepEqual(spec.sections, ['引言', '方法']);

  const annText = [
    '## 批注',
    '',
    '学科：实验方法',
    '标签：性能',
    '代码：acc94',
    '判定：无依据',
    '原句：准确率 94.2。',
    '合同：记录里要有 94.2 的行。',
    '改写：删去或补记录。',
    '',
    'field: empirical',
    'tag: novelty',
    'code: k1',
    'verdict: supported',
    'original: Foo beats bar.',
    'contract: A cited paper states it.',
    'rewrite: Keep.',
  ].join('\n');
  const anns = parseAnnotations(annText);
  assert.equal(anns.length, 2, '两块批注：' + anns.length);
  assert.equal(anns[0].verdict, 'unsupported');
  assert.deepEqual(anns[0], { field: '实验方法', tag: '性能', code: 'acc94', verdict: 'unsupported', original: '准确率 94.2。', contract: '记录里要有 94.2 的行。', rewrite: '删去或补记录。' });
  assert.equal(anns[1].verdict, 'supported', '英文键与判定同口径');
  assert.equal(parseAnnotations('没有任何批注格式').length, 0);

  const revText = '## 第 1 轮 · 弱接收\n结论：核心想法成立。\n- + 提纲清楚\n- − 缺基线\n\n## Round 2 · Accept\nsummary: Ready.\n- + numbers backed\n';
  const rounds = parseReview(revText);
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0].decision, 'weak');
  assert.deepEqual(rounds[0].strengths, ['提纲清楚']);
  assert.deepEqual(rounds[0].limits, ['缺基线']);
  assert.equal(rounds[1].decision, 'accept');
  assert.equal(rounds[1].round, 2);
  const md = reviewToMarkdown({ round: 3, decision: 'reject', summary: '不行', strengths: ['a'], limits: ['b'] });
  assert.ok(md.startsWith('## 第 3 轮评审') && md.includes('拒稿'), '评审落盘格式可往返：' + md);
  assert.ok(parseReview(md)[0].decision === 'reject', '写出的格式读得回来');
}

console.log('studioPipeline: all tests passed');
