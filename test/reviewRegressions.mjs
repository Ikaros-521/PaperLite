import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import katex from 'katex';

const source = name => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

// Inherited trust must not enable javascript links (GHSA-238p-pmpm-9mq7).
const inheritedOptions = Object.assign(Object.create({ trust: true }), { throwOnError: false });
assert.doesNotMatch(katex.renderToString(String.raw`\href{javascript:alert(1)}{click}`, inheritedOptions),
  /href=["']javascript:/i);
async function settles(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Operation did not settle after cancellation')), 1000);
    })]);
  } finally { clearTimeout(timer); }
}

// Exercise the actual persistence handlers without mounting CodeMirror/React.
const app = source('App.jsx');
// 标签/草稿数据层已抽到 src/workspace/tabModel.js：切那份真实实现，去掉 import 行后在 vm 里跑
const tabModelBody = source('workspace/tabModel.js').split('\n').filter(line => !line.startsWith('import ')).join('\n').replace(/^export /gm, '');
// 保存编排已从 App.jsx 抽到 useWorkspace，测试改切这份真实实现
const workspaceSrc = source('workspace/useWorkspace.js');
// 模块内部自己 const 了键名，测试必须用真实键，注入别名会被遮蔽
const DRAFT_KEY = 'paperlite.drafts.v1';
const drafts = Array.from({ length: 24 }, (_, i) => ({ name: 'draft ' + i, text: 'content ' + i }));
const stored = new Map([[DRAFT_KEY, JSON.stringify(drafts)]]);
let failWrites = false;
const storage = {
  getItem: key => stored.get(key) || null,
  setItem: (key, value) => { if (failWrites) throw new Error('QuotaExceededError'); stored.set(key, value); },
};
const model = vm.runInNewContext(tabModelBody + '\n({ readDrafts, persistDrafts, markDraftsStored })', {
  localStorage: storage, samples: { demo: 'demo' }, tr: (_, key) => key, getLang: () => 'zh',
});
const readDrafts = model.readDrafts;
assert.equal(JSON.stringify(readDrafts()), JSON.stringify(drafts), 'All persisted drafts must survive reload');
storage.setItem(DRAFT_KEY, JSON.stringify(readDrafts()));
assert.equal(JSON.parse(stored.get(DRAFT_KEY)).length, 24, 'Subsequent autosave must not discard older drafts');

let tabs = [{ id: 1, kind: 'draft', name: 'draft', dirty: true, saved: 'old', historyKey: 'h',
  doc: { getValue: () => 'new content' } }];
const flashes = [];
const SAVE_DEPS = '  }, [activeId, rootDir, saveTabAs, alertBox]);';
const saveBegin = workspaceSrc.indexOf('  const saveActive = useCallback(');
const saveEnd = workspaceSrc.indexOf(SAVE_DEPS, saveBegin) + SAVE_DEPS.length;
const saveActive = vm.runInNewContext(workspaceSrc.slice(saveBegin, saveEnd) + '\nsaveActive', {
  useCallback: fn => fn, activeId: 1, rootDir: null, flashRef: { current: msg => flashes.push(msg) },
  tabsRef: { get current() { return tabs; } }, persistDrafts: model.persistDrafts,
  recordVersion: () => ({ ok: true }), setHistoryError() {}, setHistoryTick() {},
  getLang: () => 'zh', tr: (_, key) => key, setTabs: update => { tabs = update(tabs); },
  saveTabAs: async () => false, alertBox: msg => flashes.push('alert:' + msg), fs: {},
});
failWrites = true;
await saveActive();
assert.equal(tabs[0].dirty, true, 'Failed save preserves unsaved state');
assert.equal(tabs[0].saved, 'old', 'Failed save preserves the last durable contents');
assert.deepEqual(flashes, ['app.draftSaveFailed'], 'Failed save never reports success');
failWrites = false;
await saveActive();
assert.equal(tabs[0].dirty, false);
assert.equal(tabs[0].saved, 'new content');
assert.equal(JSON.parse(stored.get(DRAFT_KEY))[0].text, 'new content');
assert.equal(flashes.at(-1), 'app.draftSaved', 'Retry can persist and acknowledge a successful save');

// Run the graphics effect against persistent DOM nodes, as React does when only
// result changes (typing). Same-signature restarts must reuse the cached live URL
// (no disk re-read); a real asset change must revoke the old URL and install a new one.
const preview = source('components/PreviewPane.jsx');
const effectBegin = preview.indexOf('  useEffect(() => {');
const effectEnd = preview.indexOf('  }, [result, assetDir, assetTabs]);', effectBegin)
  + '  }, [result, assetDir, assetTabs]);'.length;
let graphicsEffect, nextUrl = 0;
const revoked = new Set();
function image(src) {
  const attrs = new Map([['src', src]]);
  return { get src() { return attrs.get('src'); }, set src(value) { attrs.set('src', value); },
    getAttribute: name => attrs.get(name) || null, setAttribute: (name, value) => attrs.set(name, value) };
}
const localImage = image('figure.png'), remoteImage = image('https://example.test/figure.png');
const graphicsContext = {
  useEffect: callback => { graphicsEffect = callback; }, result: {}, assetDir: null,
  imgCacheRef: { current: null },
  paperRef: { current: { querySelectorAll: () => [localImage, remoteImage] } },
  assetTabs: [{ name: 'figure.png', uploadedFile: { name: 'figure.png', lastModified: 1, size: 10 } }],
  URL: { createObjectURL: () => 'blob:figure-' + ++nextUrl, revokeObjectURL: url => revoked.add(url) },
};
vm.runInNewContext(preview.slice(effectBegin, effectEnd), graphicsContext);
let cleanup = graphicsEffect();
await tick(); await tick();
const firstUrl = localImage.src;
assert.match(firstUrl, /^blob:/);
assert.equal(remoteImage.src, 'https://example.test/figure.png', 'Remote schemes stay untouched');
assert.equal(revoked.has(firstUrl), false, 'Cached URL stays live across effect restarts');

// 打字重渲：innerHTML 换出全新 <img> 节点，同路径同资产 —— 复用缓存 URL，不重读资产
const reNode = image('figure.png');
graphicsContext.paperRef.current.querySelectorAll = () => [reNode, remoteImage];
cleanup && cleanup();
cleanup = graphicsEffect();
await tick(); await tick();
assert.equal(reNode.src, firstUrl, 'Same signature reuses the cached URL');
assert.equal(revoked.has(firstUrl), false);
cleanup && cleanup();

// 资产真变了（重传同名文件）：旧 URL 吊销、新活 URL 安装
graphicsContext.assetTabs[0] = { name: 'figure.png', uploadedFile: { name: 'figure.png', lastModified: 2, size: 11 } };
cleanup = graphicsEffect();
await tick(); await tick();
assert.ok(revoked.has(firstUrl), 'Replacing the asset revokes the old URL');
assert.notEqual(reNode.src, firstUrl);
assert.equal(revoked.has(reNode.src), false, 'A fresh run installs a live URL');
cleanup && cleanup();

// 轮次被取代：作废之后才造出来的 blob 不归任何仍被持有的缓存对象管（下一轮只回收
// 它自己那份），生产者必须就地吊销，否则打字一轮漏一个
const created = [];
graphicsContext.URL.createObjectURL = () => { const u = 'blob:race-' + ++nextUrl; created.push(u); return u; };
graphicsContext.assetTabs[0] = { name: 'figure.png', uploadedFile: { name: 'figure.png', lastModified: 3, size: 12 } };
const raced = image('figure.png');
graphicsContext.paperRef.current.querySelectorAll = () => [raced, remoteImage];
cleanup = graphicsEffect();
cleanup();                      // 不给这一轮落定的机会：cleanup 先跑，cancelled 立即为真
await tick(); await tick();
assert.equal(raced.src, 'figure.png', '取消的一轮不把 URL 写到新节点上');
assert.ok(created.length, '这一轮确实造过 blob');
assert.ok(revoked.has(created[created.length - 1]), '取消后才创建的 blob 就地吊销：' + created.join(','));
cleanup && cleanup();

// \IfFileExists 探测图的异步判定：引擎把「存在支 / 不存在支」都交给产物，这里才是落点。
// 用真实引擎的产物喂进最小 DOM，测端到端：文件在就显示图，不在就逐层退到能找到的那一层，
// 全都没有就落到最内层的「图缺失」占位框；打字重渲走缓存复用那条路时结论不丢。
{
  const { renderLatex } = await import('../src/engines/latex.js');
  const tex = String.raw`\documentclass{article}
\newcommand{\paperfig}[2]{\begin{figure}[htbp]\centering
\IfFileExists{#1.png}{\includegraphics[width=0.95\linewidth]{#1.png}}{%
\IfFileExists{#1.jpg}{\includegraphics[width=0.95\linewidth]{#1.jpg}}{%
\fbox{\parbox[c][0.85in][c]{0.9\linewidth}{\centering\small{\ttfamily [fig:\detokenize{#1}]}}}}}
\caption{#2}\label{#1}\end{figure}}
\begin{document}
\paperfig{a}{Has png}\paperfig{b}{Only jpg}\paperfig{c}{No file at all}
\end{document}`;
  const html = renderLatex(tex, {}).html;
  assert.ok(!/IfFileExists/.test(html), 'engine keeps \\IfFileExists out of the visible text');

  // 最小 DOM：只认引擎产物的形状——<img …/> 自闭合与成对标签。<div>.innerHTML 解析出子节点，
  // 属性值里的实体还原一层（与浏览器一致：data-if-missing 读回来恰好是上一层转义的标签）
  const decode = s => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const parseAttrs = tag => new Map([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1], decode(m[2])]));
  const textNode = text => ({ nodeType: 3, kind: '#text', attrs: new Map(), children: [], textContent: decode(text), parent: null,
    getAttribute: () => null, setAttribute() {}, replaceWith() {}, querySelectorAll: () => [] });
  function baseNode(attrs, kind) {
    return {
      nodeType: 1, kind, attrs, children: [], parent: null,
      get src() { return attrs.get('src') || ''; }, set src(v) { attrs.set('src', v); },
      get textContent() { return this.children.map(c => c.textContent).join(''); },
      getAttribute: n => (attrs.has(n) ? attrs.get(n) : null), setAttribute: (n, v) => attrs.set(n, String(v)),
      replaceWith(...nodes) {
        const sib = this.parent.children, at = sib.indexOf(this);
        sib.splice(at, 1, ...nodes);
        nodes.forEach(n => { n.parent = this.parent; });
      },
    };
  }
  function elNode(tag, attrs, children = []) {
    const el = baseNode(attrs, tag);
    el.children = children; children.forEach(c => { c.parent = el; });
    el.querySelectorAll = (sel) => {
      const [t, ...cls] = sel.split('.');
      const hit = n => n.kind === t && cls.every(c => (n.attrs.get('class') || '').split(/\s+/).includes(c));
      const walk = n => n.children.flatMap(c => (hit(c) ? [c, ...walk(c)] : walk(c)));
      return walk(el);
    };
    return el;
  }
  // 极简解析：按「开标签 / 闭标签 / 自闭合 img / 文本」四类令牌线性扫描，用栈配对。
  // 只需认引擎产物的形状（属性值不带 >），不求通用
  function parse(markup) {
    const rootEl = elNode('#root', new Map());
    const stack = [rootEl];
    const re = /<img ([^>]*?)\/>|<([\w-]+)([^>]*)>|<\/[\w-]+\s*>|([^<]+)/g;
    let m;
    while ((m = re.exec(markup))) {
      const top = stack[stack.length - 1];
      if (m[1] !== undefined) top.children.push(baseNode(parseAttrs(m[1]), 'img'));
      else if (m[2] !== undefined) { const el = elNode(m[2], parseAttrs(m[3])); top.children.push(el); stack.push(el); }
      else if (m[3] === undefined && m[2] === undefined && m[4] === undefined) { if (stack.length > 1) stack.pop(); }
      else if (m[4] !== undefined && m[4].trim()) top.children.push(textNode(m[4]));
    }
    // 父指针统一连一次：img / 文本分支 push 时没经过 elNode
    const wire = n => { n.children.forEach(c => { c.parent = n; wire(c); }); };
    wire(rootEl);
    return rootEl.children;
  }
  const disk = new Map();   // 原路径 → 是否存在
  // 把被测 effect 里那段读磁盘的 resolve（assetDir.getDirectoryHandle / getFileHandle）换成同步查表；
  // 其余（build / resolveProbe / swapIfMissing）跑真实源码
  const resolveBegin = preview.indexOf('    const resolve = async name => {');
  const resolveEnd = preview.indexOf('    // 一个「唯一文件名」一趟解析');
  assert.ok(resolveBegin > 0 && resolveEnd > resolveBegin, 'PreviewPane 的 resolve 段落定位得到（源码结构变了要同步改这里）');
  const effectCode = preview.slice(effectBegin, effectEnd)
    .replace(preview.slice(resolveBegin, resolveEnd), `
    const resolve = async name => {
      const parts = name.replace(/\\\\/g, '/').replace(/^\\.\\//, '').split('/');
      if (parts.some(p => !p || p === '..')) return null;
      return disk.has(parts.join('/')) ? { name: parts.at(-1) } : null;
    };
`)
    .replace('loadPdfLibrary()', '(async () => ({ getDocument() { throw new Error("no pdf in test"); } }))()');
  const runEffect = () => {
    let effect, cleanup;
    const ctx = {
      useEffect: cb => { effect = cb; }, result: {}, assetDir: {}, assetTabs: [],
      imgCacheRef: { current: null },
      paperRef: { current: { querySelectorAll: sel => paperRoot.querySelectorAll(sel) } },
      document: { createElement: () => makeDiv() },
      URL: { createObjectURL: f => 'blob:' + f.name, revokeObjectURL() {} }, disk,
    };
    vm.runInNewContext(effectCode, ctx);
    cleanup = effect();
    return () => cleanup && cleanup();
  };
  const settleAll = async () => { for (let i = 0; i < 8; i++) await tick(); };
  const mount = (host, markup) => { host.children = parse(markup); host.children.forEach(c => { c.parent = host; }); };
  const paperRoot = elNode('div', new Map([['id', 'paper']]));
  mount(paperRoot, html);
  const figOf = cap => paperRoot.querySelectorAll('figure').find(f => f.textContent.includes(cap));
  // document.createElement('div') 的替身：写 innerHTML 即解析成 childNodes（浏览器语义）
  const makeDiv = () => {
    const el = elNode('div', new Map());
    Object.defineProperty(el, 'innerHTML', {
      set(markup) { el.children = parse(markup); el.children.forEach(c => { c.parent = el; }); },
      get() { return ''; },
    });
    Object.defineProperty(el, 'childNodes', { get: () => el.children });
    return el;
  };

  disk.set('a.png', true); disk.set('b.jpg', true);   // c.* 一个都没有
  runEffect(); await settleAll();
  assert.deepEqual(figOf('Has png').querySelectorAll('img').map(i => i.src), ['blob:a.png'], 'png 在：第一层探测直接命中');
  assert.deepEqual(figOf('Only jpg').querySelectorAll('img').map(i => i.src), ['blob:b.jpg'], 'png 不在、jpg 在：退到第二层探测图，而不是留一张破图');
  const missing = figOf('No file at all');
  assert.equal(missing.querySelectorAll('img').length, 0, '两层全落空：没有残留的 <img>');
  const box = missing.querySelectorAll('span').find(s => s.getAttribute('class') === 'parbox');
  assert.equal(box.textContent.trim(), '[fig:c]', '全落空时显示最内层的「图缺失」占位框（\\parbox 定宽、\\detokenize 原样打出 label）');

  // 打字重渲：同签名走缓存复用分支，上一轮的结论要原样重放（否则备用支随 innerHTML 消失）
  mount(paperRoot, html);
  runEffect(); await settleAll();
  assert.deepEqual(figOf('Has png').querySelectorAll('img').map(i => i.src), ['blob:a.png'], '复用缓存：命中的图装回');
  assert.deepEqual(figOf('Only jpg').querySelectorAll('img').map(i => i.src), ['blob:b.jpg'], '复用缓存：退层的图也装回');
  assert.equal(figOf('No file at all').querySelectorAll('img').length, 0, '复用缓存：落空的探测图仍被替换，不退回破图');
}

// Mock only browser transports; execute the engine module and lifecycle logic.
function engineHarness({ manifestPending = false, prepareGraphics } = {}) {
  const workers = [], timers = new Map();
  let timerId = 0;
  class Worker {
    constructor() { this.listeners = new Map(); this.messages = []; this.terminated = false; workers.push(this); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    emit(data) { for (const fn of [...(this.listeners.get('message') || [])]) fn({ data }); }
    postMessage(data) {
      assert.equal(this.terminated, false, 'Never send work to a terminated worker');
      this.messages.push(data);
      if (data.cmd === 'writeproject') queueMicrotask(() => this.emit({ cmd: data.cmd, result: 'ok' }));
    }
    terminate() { this.terminated = true; }
  }
  const code = source('engines/xelatex.js').replace(/^import .*;\r?\n/gm, '')
    .replace(/export /g, '').replace(/import.meta.env/g, '({})');
  const engine = vm.runInNewContext(code + '\n({compileXeLaTeX, cancelCompile, preloadEngine, warmEngine, engineStatus})', {
    document: { baseURI: 'https://paperlite.test/' }, URL, Worker, AbortController,
    setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id),
    prepareXeLaTeXSource: text => text,
    prepareCompileGraphics: prepareGraphics || (async (source, files) => ({ source, files })),
    stripTexComments: text => text,   // 第三趟判定只看去注释文本，沙箱里给恒等实现即可
    fetch: async (_url, { signal }) => {
      if (manifestPending) return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return { ok: true, json: async () => ({ version: 1, files: [] }) };
    },
  });
  const ready = () => workers.filter(w => !w.terminated).forEach(w => w.emit({ result: 'ok' }));
  const clean = () => {
    assert.equal(timers.size, 0, 'Cancellation clears all worker wait timers');
    for (const w of workers) for (const list of w.listeners.values()) assert.equal(list.size, 0);
  };
  return { ...engine, workers, timers, ready, clean };
}

// Cancellation must be immediate even if workers never become ready.
let engine = engineHarness();
let compiling = engine.compileXeLaTeX('source');
engine.cancelCompile();
assert.equal((await settles(compiling)).cancelled, true);
assert.equal(engine.engineStatus(), 'idle');
engine.clean();

// Start a replacement before the cancelled load's catch/finally callbacks run.
engine = engineHarness();
compiling = engine.compileXeLaTeX('source');
engine.cancelCompile();
let replacement = engine.preloadEngine();
engine.ready();
assert.equal((await settles(compiling)).cancelled, true);
await settles(replacement);
assert.equal(engine.engineStatus(), 'ready');
assert.equal(engine.workers.filter(w => !w.terminated).length, 2, 'Stale load cleanup cannot kill the replacement');
engine.cancelCompile();
engine.clean();

// Ready workers are insufficient if manifest fetching stalls.
engine = engineHarness({ manifestPending: true });
compiling = engine.compileXeLaTeX('source');
engine.ready();
await tick();
engine.cancelCompile();
assert.equal((await settles(compiling)).cancelled, true);
engine.clean();

// Cancel a running XeTeX pass and verify its listeners and timer are removed.
engine = engineHarness();
compiling = engine.compileXeLaTeX('source');
engine.ready();
await tick();
assert.ok(engine.workers[0].messages.some(m => m.cmd === 'compilelatex'));
engine.cancelCompile();
assert.equal((await settles(compiling)).cancelled, true);
engine.clean();

// An SVG conversion that completes after cancellation cannot write into new workers.
let finishGraphics;
engine = engineHarness({ prepareGraphics: (source, files) => new Promise(resolve => {
  finishGraphics = () => resolve({ source, files });
}) });
compiling = engine.compileXeLaTeX('source');
engine.ready();
await tick();
engine.cancelCompile();
replacement = engine.preloadEngine();
engine.ready();
await settles(replacement);
finishGraphics();
assert.equal((await settles(compiling)).cancelled, true);
assert.equal(engine.engineStatus(), 'ready');
assert.equal(engine.workers.at(-1).messages.some(m => m.cmd === 'writeproject' || m.cmd === 'flushcache'), false);
engine.cancelCompile();
engine.clean();

// Warm-up cancellation must not reset the replacement's promise/status.
engine = engineHarness();
const warming = engine.warmEngine('\\documentclass{article}');
engine.ready();
await tick();
engine.cancelCompile();
replacement = engine.preloadEngine();
engine.ready();
await assert.rejects(settles(warming), /cancelled/);
await settles(replacement);
assert.equal(engine.engineStatus(), 'ready');
engine.cancelCompile();
engine.clean();

console.log('Review regressions: draft quota failure/retry, 24-draft restore, image URL lifecycle, cancellation and replacement races passed.');
