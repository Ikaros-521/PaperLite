// Exercise the shipped WASM engines and local mirror, with no TeX installation/network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { samples } from '../src/engines/samples.js';
import { prepareXeLaTeXSource } from '../src/engines/xelatexCompatibility.js';

const engineDir = fileURLToPath(new URL('../public/xelatex/', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(engineDir, 'repo/manifest.json'), 'utf8'));
const requests = new Set();
const missingRequests = [];
let requestCount = 0;
const engineRequests = { tex: new Set(), pdf: new Set() };

async function loadEngine(name) {
  let reply;
  let ready;
  const initialized = new Promise(resolve => { ready = resolve; });
  const context = vm.createContext({
    require: createRequire(import.meta.url), process: { ...process, on() {} },
    __dirname: engineDir, setTimeout, clearTimeout,
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer,
    Module: { wasmBinary: fs.readFileSync(path.join(engineDir, name + '.wasm')) },
    console: { log() {}, error() {}, warn() {} },
    texlive_localrepo: path.join(engineDir, 'repo') + '/',
    // Route the actual synchronous XHR code through the static mirror. Any
    // missing HTTP resource fails, including optional kpathsea probes.
    XMLHttpRequest: class {
      open(method, url) { this.url = url; }
      send() {
        requestCount++;
        const key = new URL(this.url).pathname.split('/repo/xetex/')[1];
        if (!key || !manifest.files.includes(key)) missingRequests.push(this.url);
        assert.ok(key && manifest.files.includes(key), `Unexpected HTTP request: ${this.url}`);
        requests.add(key);
        engineRequests[name === 'swiftlatexxetex' ? 'tex' : 'pdf'].add(key);
        const bytes = fs.readFileSync(path.join(engineDir, 'repo/xetex', key));
        this.status = 200;
        this.response = Uint8Array.from(bytes).buffer;
      }
      getResponseHeader() { return null; }
    },
    postMessage(data) {
      if (!data.cmd && data.result === 'ok') ready();
      else reply = data;
    },
  });
  context.self = context;
  vm.runInContext(fs.readFileSync(path.join(engineDir, name + '.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(engineDir, 'resource-cache.js'), 'utf8'), context);
  await initialized;
  // Keep Emscripten's Node bootstrap, then exercise its browser resource path.
  context.process = new Proxy(process, {
    get(target, key) { return key === 'versions' ? {} : Reflect.get(target, key); },
  });
  context.onmessage({ data: { cmd: 'settexliveurl', url: 'https://paperlite.test/xelatex/repo/' } });
  context.onmessage({ data: { cmd: 'settexlivemanifest', files: manifest.files } });
  const send = (cmd, payload = {}) => {
    reply = undefined;
    context.onmessage({ data: { cmd, ...payload } });
    return reply;
  };
  send.readFile = name => {
    try { return context.FS.readFile(context.FS.cwd() + '/' + name, { encoding: 'utf8' }); }
    catch { return ''; }
  };
  return send;
}

const tex = await loadEngine('swiftlatexxetex');
const source = String.raw`\documentclass{ctexart}
\usepackage{booktabs}
\begin{document}
中文宋体 \textbf{中文粗体} \textit{中文楷体}
{\sffamily 中文黑体 \bfseries 中文粗黑体}
{\ttfamily 中文仿宋}
\begin{tabular}{ll}
\toprule
名称 & 数值 \\
\midrule
测试 & 42 \\
\cmidrule(lr){1-2}
\multicolumn{2}{c}{合计} \\
\bottomrule
\end{tabular}
\end{document}`;
tex('writefile', { url: 'main.tex', src: source });
tex('setmainfile', { url: 'main.tex' });
let result;
for (let pass = 1; pass <= 2; pass++) {
  result = tex('compilelatex');
  assert.equal(result?.result, 'ok', `XeTeX pass ${pass}:\n${result?.log}`);
  assert.equal(result.status, 0, result.log);
}
for (const font of ['FandolSong-Regular', 'FandolSong-Bold', 'FandolKai-Regular',
  'FandolHei-Regular', 'FandolHei-Bold', 'FandolFang-Regular']) {
  assert.ok(result.log.includes(font + '.fontspec'), `Configuration loaded: ${font}`);
}
assert.ok(result.log.includes('booktabs.sty'), 'booktabs loaded from mirror');

const pdf = await loadEngine('swiftlatexdvipdfm');
pdf('writefile', { url: 'main.xdv', src: new Uint8Array(result.pdf) });
pdf('setmainfile', { url: 'main.xdv' });
result = pdf('compilepdf');
assert.equal(result?.result, 'ok', result?.log);
assert.ok(result.pdf, 'PDF produced');
assert.equal(Buffer.from(result.pdf).subarray(0, 5).toString(), '%PDF-');
console.log('XeLaTeX regression passed: Chinese fonts + booktabs → XDV → PDF');

// pdfLaTeX-era font stacks under XeLaTeX. arXiv/journal templates carry
// \usepackage[T1]{fontenc} plus \renewcommand{\rmdefault}{ptm} (arxiv.sty): T1 needs
// the EC metrics, ptm needs the psnfss .fd layer and Type1 glyphs with a font map
// whose lines name the .pfb explicitly — the in-browser kpathsea has no fontname
// database to resolve "Times-Roman". The mirror used to ship none of that and the
// compile died at "Font T1/cmr/m/n/10=ecrm1000 not loadable" or silently fell back
// from Times/bold/italic to Computer Modern regular.
{
  const t1 = await loadEngine('swiftlatexxetex');
  const fontSource = String.raw`\documentclass{article}
\renewcommand{\rmdefault}{ptm}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\begin{document}
Times in T1: regular, \textbf{bold}, \textit{italic}, \textbf{\textit{bold italic}}, {\itshape slanted}.
\end{document}`;
  t1('writefile', { url: 'main.tex', src: fontSource });
  t1('setmainfile', { url: 'main.tex' });
  const fontRun = t1('compilelatex');
  assert.equal(fontRun?.result, 'ok', `T1/ptm XeTeX:\n${fontRun?.log}`);
  assert.equal(fontRun.status, 0, fontRun.log);
  assert.ok(/Output written on main\.xdv/.test(fontRun.log), fontRun.log);
  // a silent fallback to CM would still "succeed": every requested shape must be defined
  assert.ok(!/Font shape .* undefined/.test(fontRun.log), `T1 ptm shapes must all be defined, not fall back:\n${fontRun.log}`);
  assert.ok(!/ecrm1000 at .* not loadable/.test(fontRun.log), fontRun.log);
  const dvi = await loadEngine('swiftlatexdvipdfm');
  dvi('writefile', { url: 'main.xdv', src: new Uint8Array(fontRun.pdf) });
  dvi('setmainfile', { url: 'main.xdv' });
  const fontPdf = dvi('compilepdf');
  assert.equal(fontPdf?.result, 'ok', `T1/ptm dvipdfmx:\n${fontPdf?.log}`);
  assert.ok(!/no valid font mapping entry|Cannot proceed without/i.test(fontPdf.log || ''), fontPdf.log);
  const embedded = Buffer.from(fontPdf.pdf).toString('latin1').match(/\/BaseFont\s*\/[A-Za-z0-9+\-]+/g) || [];
  const fontNames = embedded.map(x => x.split('/').pop().replace(/^[A-Z]{6}\+/, ''));
  // NimbusRoman is the URW Times; Regular/Medi/BoldItal/ReguItal = roman, bold, bold italic, italic
  for (const shape of ['NimbusRomNo9L-Regu', 'NimbusRomNo9L-Medi', 'NimbusRomNo9L-ReguItal', 'NimbusRomNo9L-MediItal']) {
    assert.ok(fontNames.includes(shape), `PDF must embed ${shape} (Times family), got: ${[...new Set(fontNames)].join(', ')}`);
  }
  assert.ok(!fontNames.includes('ecrm1000') && !/CMR10/.test(fontNames.join()), `body text must be Times, not a Computer Modern fallback: ${[...new Set(fontNames)].join(', ')}`);
  // the font map line that makes this work must carry the glyph file itself
  const map = fs.readFileSync(path.join(engineDir, 'repo/xetex/11/pdftex.map'), 'utf8');
  for (const tfm of ['ptmr8r', 'ptmb8r', 'ptmri8r', 'ptmbi8r', 'ptmro8r', 'ptmbo8r']) {
    const line = map.split('\n').find(l => l.startsWith(tfm + ' ')) || '';
    assert.ok(/<\w+\.pfb/.test(line), `pdftex.map line for ${tfm} must name its .pfb explicitly (no fontname database in the browser): "${line}"`);
  }
  for (const file of ['3/ecrm1000.tfm', '26/t1ptm.fd', '44/8r.enc', '32/utmr8a.pfb', '33/ptmr8t.vf']) {
    assert.ok(manifest.files.includes(file), `mirror must ship ${file}`);
  }
  console.log('XeLaTeX regression passed: fontenc T1 + Times (ptm) → XDV → PDF with Nimbus Roman embedded');
}

// A tiny, valid vector PDF authored here: no user assets or external fixtures.
function vectorPdf() {
  const stream = '0 0 1 RG 4 w 10 10 180 80 re S';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, i) => { offsets.push(body.length); body += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 5\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) body += String(offset).padStart(10, '0') + ' 00000 n \n';
  return Buffer.from(body + `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
const graphicsFiles = [
  { name: 'figures/中文.pdf', bytes: vectorPdf() },
  { name: '1 (cropped) (figure).pdf', bytes: vectorPdf() },
  { name: 'sections/正文.tex', bytes: Buffer.from('中文附件与 PDF 插图。') },
  { name: '本地图像.png', bytes: fs.readFileSync(new URL('./fixtures/graphics.png', import.meta.url)) },
  { name: '本地图像.jpg', bytes: fs.readFileSync(new URL('./fixtures/graphics.jpg', import.meta.url)) },
  // Browser-converted SVG retains its path and is read through the bmp rule.
  { name: 'figures/中文 (1).svg', bytes: fs.readFileSync(new URL('./fixtures/graphics.png', import.meta.url)) },
];
const bibliographyFiles = [{ name: 'refs.bib', bytes: Buffer.from('@article{paperlite2026, author={Example, Ada}, title={Vector figures}, journal={Test}, year={2026}}') }];

const fixtures = {
  ...samples,
  bibtexProject: String.raw`\documentclass{article}
\begin{document}
Test \cite{paperlite2026}.
\bibliographystyle{alpha}
\bibliography{refs}
\end{document}`,
  projectGraphics: String.raw`\documentclass{ctexart}
\usepackage[english]{babel}
\usepackage{graphicx,svg,unicode-math,pdfpages}
\DeclareGraphicsRule{.svg}{bmp}{.xbb}{}
\begin{document}
\input{sections/正文.tex}
Inline \verb|.bib| with a lazily loaded CJK monospace font.
\includegraphics[width=0.6\textwidth]{figures/中文.pdf}
\includegraphics[width=0.6\textwidth]{1 (cropped) (figure).pdf}
\includegraphics[width=0.3\textwidth]{本地图像.png}
\includegraphics[width=0.3\textwidth]{本地图像.jpg}
\includegraphics[width=0.3\textwidth]{figures/中文 (1).svg}
\includepdf{figures/中文.pdf}
\end{document}`,
  elegantpaper: fs.readFileSync(new URL('./fixtures/elegantpaper-demo.tex', import.meta.url), 'utf8'),
  // Reproduce documents already saved before the template dependencies were
  // fixed; replacing samples alone does not update these browser documents.
  legacyDemo: samples.demo
    .replace('booktabs,amsmath,amssymb,graphicx', 'booktabs,amsmath,graphicx')
    .replace(/^.*(?:fancyvrb|Mermaid 在网页|DefineVerbatimEnvironment|usetikzlibrary).*\n/gm, ''),
  legacyFlow: samples.flow.replace(/^.*usetikzlibrary.*\n/gm, ''),
  mathematics: String.raw`\documentclass{article}
\usepackage{amsmath,amssymb,amsthm,mathtools,bm,mathrsfs,cancel,siunitx}
\newtheorem{theorem}{Theorem}
\begin{document}
\textbf{Bold} \textit{Italic} \texttt{Monospace} {\sffamily Sans}
\begin{align}
\bm{x} &\in \mathbb{R}^{3}, &\mathscr{F}(x)&=\int_0^\infty e^{-x^2}\,dx\\
A&=\begin{pmatrix}1&2\\3&4\end{pmatrix}, &f(x)&=\cancel{x}+\dfrac{1}{2}
\end{align}
\begin{theorem}For every $x$, $x=x$.\end{theorem}
\qty{1.23}{\metre\per\second}
\end{document}`,
  packages: String.raw`\documentclass{ctexrep}
\usepackage{geometry,graphicx,xcolor,hyperref,bookmark,cleveref}
\usepackage{booktabs,longtable,tabularx,multirow,makecell,colortbl,threeparttable}
\usepackage{enumitem,fancyhdr,setspace,caption,subcaption,float,listings,ulem}
\usepackage{adjustbox,csquotes,natbib,parskip,wrapfig}
\geometry{margin=25mm}
\begin{document}
\chapter{宏包组合验证}\label{chap:test}
\href{https://example.com}{超链接} \cref{chap:test} \enquote{quoted}
\begin{enumerate}[label=\arabic*.]\item 中文列表\end{enumerate}
\begin{tabularx}{\linewidth}{lX}\toprule
\makecell{第一行\\第二行} & \textcolor{red}{测试}\\\bottomrule
\end{tabularx}
\begin{longtable}{ll}\toprule A&B\\\midrule C&D\\\bottomrule\end{longtable}
\begin{lstlisting}[language=Python]
print(42)
\end{lstlisting}
\rotatebox{15}{\fbox{Graphic transform}}
\end{document}`,
  // biblatex loads its citation style (.cbx) from the chosen style; the ElegantPaper
  // class only exercises numeric-comp, so cover the plain numeric style here too.
  biblatexNumeric: String.raw`\documentclass{article}
\usepackage[style=numeric]{biblatex}
\addbibresource{refs.bib}
\begin{document}
Test \cite{knuth1984}
\end{document}`,
  plots: String.raw`\documentclass{article}
\usepackage{pgfplots}
\pgfplotsset{compat=1.18}
\usetikzlibrary{arrows.meta,calc,decorations.pathmorphing,shapes.geometric}
\begin{document}
\begin{tikzpicture}\begin{axis}[xlabel=$x$,ylabel=$y$]
\addplot[blue,domain=0:2]{x^2};
\end{axis}\end{tikzpicture}
\end{document}`,
  unicodeMath: String.raw`\documentclass{ctexbook}
\usepackage{unicode-math}
\setmathfont{latinmodern-math.otf}
\begin{document}
\chapter{Unicode 数学}
\[\symbf{x}\in\mathbb{R},\quad\int_0^1 x^2\,dx=\frac13\]
\end{document}`,
  additionalPackages: String.raw`\documentclass{article}
\usepackage{physics,stmaryrd,wasysym,xltxtra,fvextra,microtype}
\usepackage{algorithm,algorithmic,titlesec,titling,footmisc,threeparttable}
\usepackage{environ,newunicodechar,xurl}
\begin{document}
\[\dv{f}{x}=\braket{a}{b},\quad\llbracket x\rrbracket\]
\smiley
\begin{algorithm}\caption{Example}
\begin{algorithmic}\STATE $x\gets 1$\end{algorithmic}\end{algorithm}
\end{document}`,
  pseudocode: String.raw`\documentclass{article}
\usepackage{algorithm,algpseudocode}
\begin{document}
\begin{algorithm}\caption{Example}
\begin{algorithmic}[1]\Require{$n$}\State $x\gets 1$
\If{$x>1$}\State $x\gets x+1$\Else\State $x\gets 0$\EndIf
\State \textbf{return} $x$
\end{algorithmic}\end{algorithm}
\end{document}`,
};
const flags = process.argv.slice(2).filter(arg => arg.startsWith('--'));
// Compiled fixtures may be passed positionally: node test/xelatex.mjs in.tex out.pdf
const fixturePaths = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
if (fixturePaths[0]) fixtures.userDocument = fs.readFileSync(fixturePaths[0], 'utf8');
const userProjectFiles = fixturePaths[0] ? fs.readdirSync(path.dirname(fixturePaths[0]), { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name !== path.basename(fixturePaths[0])
    && !entry.name.endsWith('.log') && path.resolve(path.dirname(fixturePaths[0]), entry.name) !== path.resolve(fixturePaths[1] || fixturePaths[0]))
  .map(entry => ({ name: entry.name, bytes: fs.readFileSync(path.join(path.dirname(fixturePaths[0]), entry.name)) })) : [];
for (const [name, source] of Object.entries(fixtures)) {
  const beforeUser = name === 'userDocument' ? { files: [...requests], tex: [...engineRequests.tex], pdf: [...engineRequests.pdf] } : null;
  tex('flushcache');
  const projectFiles = name === 'userDocument' ? userProjectFiles
    : name === 'projectGraphics' ? graphicsFiles : name === 'bibtexProject' ? bibliographyFiles : [];
  assert.equal(tex('writeproject', { files: projectFiles }).result, 'ok');
  const prepared = prepareXeLaTeXSource(source);
  assert.equal(prepared.split('\n').length, source.split('\n').length, `${name}: error line numbers preserved`);
  assert.equal(prepareXeLaTeXSource(prepared), prepared, `${name}: preparation is idempotent`);
  if (!name.startsWith('legacy') && !['userDocument', 'projectGraphics'].includes(name)) assert.equal(prepared, source, `${name}: no compatibility changes needed`);
  tex('writefile', { url: 'main.tex', src: prepared });
  for (let pass = 1; pass <= (/\\bibliography\s*\{/.test(source) ? 3 : 2); pass++) {
    result = tex('compilelatex');
    assert.equal(result?.result, 'ok', `${name} pass ${pass}:\n${result?.log}`);
  }
  if (name === 'bibtexProject') {
    assert.match(tex.readFile('main.bbl'), /paperlite2026/, tex.readFile('main.blg'));
    assert.doesNotMatch(result.log, /Citation .* undefined/, 'BibTeX citation labels resolved');
  }
  pdf('flushcache');
  assert.equal(pdf('writeproject', { files: projectFiles }).result, 'ok');
  pdf('writefile', { url: 'main.xdv', src: new Uint8Array(result.pdf) });
  result = pdf('compilepdf');
  assert.equal(result?.result, 'ok', `${name} PDF:\n${result?.log}`);
  assert.equal(Buffer.from(result.pdf).subarray(0, 5).toString(), '%PDF-');
  if (name === 'userDocument' && fixturePaths[1]) {
    if (source.includes('greenwade93')) assert.match(tex.readFile('main.bbl'), /greenwade93/, 'Example bibliography produced');
    fs.writeFileSync(fixturePaths[1], Buffer.from(result.pdf));
  }
  console.log(`Template ${name}: XeTeX → PDF passed`);
  if (beforeUser) {
    requests.clear(); beforeUser.files.forEach(key => requests.add(key));
    for (const engine of ['tex', 'pdf']) {
      engineRequests[engine].clear(); beforeUser[engine].forEach(key => engineRequests[engine].add(key));
    }
  }
}
tex('flushcache');
tex('writefile', { url: 'main.tex', src: String.raw`\documentclass{article}
\usepackage{paperlite-deliberately-missing}\begin{document}Test\end{document}` });
result = tex('compilelatex');
assert.equal(result.result, 'failed', 'A genuinely missing package must still fail');
assert.match(result.log, /paperlite-deliberately-missing\.sty/);
assert.deepEqual(missingRequests, [], 'No HTTP requests for absent resources, including optional probes');
console.log(`${requests.size} distinct HTTP resources loaded; zero missing-resource requests`);

// The cold-compile request sequence is exactly what the browser must prefetch in the
// background, so the shipped warm-up list is derived from it instead of hand-maintained.
const warmPath = path.join(engineDir, 'repo/warm.json');
const warmFiles = [...requests];
const warmEngines = Object.fromEntries(Object.entries(engineRequests).map(([name, files]) => [name, [...files]]));
if (flags.includes('--write-warm')) {
  fs.writeFileSync(warmPath, JSON.stringify({ version: 1, files: warmFiles, engines: warmEngines }, null, 2) + '\n');
  console.log(`Warm-up list written: repo/warm.json with ${warmFiles.length} resources`);
} else {
  const stored = JSON.parse(fs.readFileSync(warmPath, 'utf8'));
  assert.equal(stored.version, 1, 'Warm-up list version');
  assert.deepEqual(new Set(stored.files), new Set(warmFiles),
    'Warm-up list no longer matches the resources a cold compile loads. Run npm run tex:warm.');
  for (const name of ['tex', 'pdf']) {
    assert.deepEqual(new Set(stored.engines?.[name]), new Set(warmEngines[name]),
      `Warm-up Worker allocation changed (${name}). Run npm run tex:warm.`);
  }
}

// Exercise the application's warm-up orchestration with real WASM Workers and
// uncached resource reads. A Set alone cannot detect repeat downloads.
const savedGlobals = { Worker: globalThis.Worker, document: globalThis.document, fetch: globalThis.fetch };
const commands = [];
const prefetched = new Set();
class TestWorker {
  listeners = new Map();
  constructor(url) {
    this.engine = loadEngine(url.endsWith('tex-worker.js') ? 'swiftlatexxetex' : 'swiftlatexdvipdfm');
    this.engine.then(() => this.emit('message', { data: { result: 'ok' } }));
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, event) { for (const fn of [...(this.listeners.get(type) || [])]) fn(event); }
  postMessage(data) {
    commands.push(data.cmd);
    this.engine.then(send => {
      const reply = send(data.cmd, data);
      if (reply) this.emit('message', { data: reply });
    });
  }
  terminate() {}
}
try {
  globalThis.Worker = TestWorker;
  globalThis.document = { baseURI: 'https://paperlite.test/' };
  globalThis.fetch = async url => {
    const filename = new URL(url).pathname.split('/repo/')[1];
    assert.ok(filename && !filename.includes('..'), 'Fetch stays inside the mirror');
    prefetched.add(filename);
    return new Response(fs.readFileSync(path.join(engineDir, 'repo', filename)), {
      headers: { 'Cache-Control': 'no-store' },
    });
  };
  const engineUrl = new URL('../src/engines/xelatex.js', import.meta.url);
  const appSource = fs.readFileSync(engineUrl, 'utf8')
    // SVG fixture bytes above are already rasterized. Browser decode/canvas is
    // covered in-browser; keep exercising the real driver/upload path in Node.
    .replace('import { prepareCompileGraphics }', 'import { prepareCompileGraphics as prepareGraphics }')
    // data: URL 没有可解析的基准，相对 import 必须先换成绝对 file:// URL。
    // 逐条手写 replace 清单会在下一个相对 import 出现时静默失效
    // （../texComments.js 就是这么漏的：npm run test:xelatex 当场 ERR_INVALID_URL）
    .replace(/from\s*(['"])(\.[^'"]+)\1/g, (m, q, spec) => 'from ' + JSON.stringify(new URL(spec, engineUrl).href))
    + '\nconst prepareCompileGraphics = (source, files) => prepareGraphics(source, files, async bytes => bytes);\n';
  const app = await import('data:text/javascript;base64,' + Buffer.from(appSource).toString('base64'));
  const warm = app.warmEngine(samples.demo);
  assert.equal(app.warmEngine(samples.demo), warm, 'Concurrent warm-up calls share the same job');
  await warm;
  assert.ok(commands.includes('compilepdf'), 'Warm-up reaches the PDF Worker');
  assert.ok(prefetched.has('xetex/26/elegantpaper.cls'), 'ElegantPaper is prefetched before opening it, even with no-store');
  const warmedRequests = requestCount;
  // This font is prefetched by the TeX Worker but absent from the PDF Worker's
  // warm list. A cold compile alone cannot catch synthetic font names in XDV.
  fixtures.preloadedFont = String.raw`\documentclass{article}
\usepackage{unicode-math}
\begin{document}{\small Native nine-point font.}\end{document}`;
  for (const name of ['elegantpaper', 'mathematics', 'unicodeMath', 'projectGraphics', 'bibtexProject', 'preloadedFont', ...(fixturePaths[0] ? ['userDocument'] : [])]) {
    const files = name === 'userDocument' ? userProjectFiles
      : name === 'projectGraphics' ? graphicsFiles : name === 'bibtexProject' ? bibliographyFiles : [];
    const compiled = await app.compileXeLaTeX(fixtures[name], files);
    assert.equal(compiled.ok, true, `${name}: ${JSON.stringify(compiled.errors)}\n${compiled.log}`);
    assert.equal(Buffer.from(compiled.pdfBytes).subarray(0, 5).toString(), '%PDF-');
    if (!['preloadedFont', 'userDocument'].includes(name)) assert.equal(requestCount, warmedRequests, `${name}: switching documents after warm-up downloads zero resources, even without HTTP caching`);
    if (name === 'userDocument' && fixturePaths[1]) fs.writeFileSync(fixturePaths[1], compiled.pdfBytes);
    if (['preloadedFont', 'userDocument'].includes(name)) console.log(`Warm-cache ${name}: XeTeX → PDF passed`);
  }
  const afterDocuments = requestCount;
  const busy = new Promise(resolve => {
    const off = app.onEngineStatus(s => { if (s === 'busy') { off(); resolve(); } });
  });
  const foreground = app.compileXeLaTeX(samples.demo);
  await busy;
  const queuedWarm = app.warmEngine(fixtures.elegantpaper);
  assert.equal((await foreground).ok, true, 'Foreground compile survives a document warm-up request');
  await queuedWarm;
  assert.equal(requestCount, afterDocuments, 'Queued document warm-up reuses the preloaded resources');
  assert.equal(app.engineStatus(), 'ready');
  console.log('Application warm-up: default document → ElegantPaper/math/Unicode, zero compile downloads with no-store');
} finally {
  Object.assign(globalThis, savedGlobals);
}
