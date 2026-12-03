/* PaperLite · 研究工作台清单与产物解析（research/studio.json 等，纯逻辑 Node 可单测）
 *
 * studio.json 是流水线与工作台的唯一状态文件：写作规格（标题/版式/证据模式/
 * 章节列表）+ 各阶段状态。落盘成项目里的真实文件而不是 localStorage——
 * 换机器、换会话、直接手改提纲都成立，「文件归你」。
 *
 * annotations.md / review.md 是给模型与人共同阅读的 markdown；解析器按
 * 宽松口径取结构化字段（工作台渲染用），解析不出的块跳过而不是报错。
 */
import { tr, getLang } from '../i18n.js';

export const STAGE_IDS = ['outline', 'lit', 'figs', 'write', 'refine', 'compile'];

export function defaultManifest() {
  const stages = {};
  for (const id of STAGE_IDS) stages[id] = 'idle';
  return {
    version: 1,
    title: '',
    venue: 'en',             // cn | en | ieee | inherit
    evidenceMode: 'synthetic', // proposal | synthetic | empirical
    lang: 'en',              // 草稿写作语言
    numberPolicy: 'pending', // pending | simulate
    figs: true,
    spec: { sections: [] },  // 计划章节（门禁与提纲阶段的依据）
    stages,
    updatedAt: 0,
  };
}

/** 解析 studio.json；损坏/缺字段逐项回默认（部分损坏保留能用的部分） */
export function parseManifest(text) {
  const dflt = defaultManifest();
  let raw = null;
  try { raw = JSON.parse(String(text || '')); } catch (e) { return dflt; }
  if (!raw || typeof raw !== 'object') return dflt;
  const stages = {};
  for (const id of STAGE_IDS) {
    stages[id] = ['idle', 'running', 'done', 'failed'].includes(raw.stages && raw.stages[id]) ? raw.stages[id] : 'idle';
  }
  return {
    version: 1,
    title: typeof raw.title === 'string' ? raw.title : '',
    venue: ['cn', 'en', 'ieee', 'inherit'].includes(raw.venue) ? raw.venue : dflt.venue,
    evidenceMode: ['proposal', 'synthetic', 'empirical'].includes(raw.evidenceMode) ? raw.evidenceMode : dflt.evidenceMode,
    lang: raw.lang === 'zh' || raw.lang === 'en' ? raw.lang : dflt.lang,
    numberPolicy: ['pending', 'simulate'].includes(raw.numberPolicy) ? raw.numberPolicy : dflt.numberPolicy,
    figs: raw.figs !== false,
    spec: {
      sections: Array.isArray(raw.spec && raw.spec.sections)
        ? raw.spec.sections.filter(s => typeof s === 'string' && s.trim()).slice(0, 24) : [],
    },
    stages,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

export function stringifyManifest(m) {
  return JSON.stringify({ ...m, version: 1, updatedAt: Date.now() }, null, 2) + '\n';
}

/** 默认写作规格文本（向导第 6 步的初始值；章节名随界面语言） */
export function defaultSpecText(title, evidenceMode, lang) {
  const L = lang || getLang();
  const method = evidenceMode === 'proposal'
    ? tr(L, 'rs.specDefault.aims') : tr(L, 'rs.specDefault.method');
  const chapters = [tr(L, 'rs.specDefault.intro'), tr(L, 'rs.specDefault.related'), method,
    tr(L, 'rs.specDefault.experiments'), tr(L, 'rs.specDefault.results'), tr(L, 'rs.specDefault.conclusion')];
  return '# ' + (title || tr(L, 'rs.specDefault.untitled')) + '\n\n' + chapters.map(c => '## ' + c).join('\n') + '\n';
}

/** 从规格文本解析 {title, sections}（## 前缀即计划章节；与 t1 的 parseSpec 同口径） */
export function parseSpecText(text) {
  const lines = String(text || '').split('\n').map(l => l.trim());
  const titleLine = lines.find(l => l.startsWith('# ') && !l.startsWith('## '));
  const sections = lines.filter(l => l.startsWith('## ')).map(l => l.replace(/^##\s+/, '')).filter(Boolean);
  return { title: titleLine ? titleLine.replace(/^#\s+/, '') : '', sections };
}

/* ---- annotations.md 的 7 行批注解析 ---- */

// 中英双语文案键：学科/field、标签/tag、代码/code、判定/verdict、原句/original、合同/contract、改写/rewrite
const ANN_KEYS = [
  ['field', /^(?:学科|field)\s*[:：]\s*/i],
  ['tag', /^(?:标签|tag)\s*[:：]\s*/i],
  ['code', /^(?:代码|code)\s*[:：]\s*/i],
  ['verdict', /^(?:判定|verdict)\s*[:：]\s*/i],
  ['original', /^(?:原句|original)\s*[:：]\s*/i],
  ['contract', /^(?:合同|contract)\s*[:：]\s*/i],
  ['rewrite', /^(?:改写|rewrite)\s*[:：]\s*/i],
];

const VERDICT_MAP = [
  [/^支持$|^supported$/i, 'supported'],
  [/^过度声明$|^overclaimed$/i, 'overclaimed'],
  [/^无依据$|^unsupported$/i, 'unsupported'],
];

/**
 * 解析批注文件。@returns [{field, tag, code, verdict, original, contract, rewrite}]
 * 块间以空行分隔；一行解析不出就跳过那一行，七行不全的块按已有行尽力渲染。
 */
export function parseAnnotations(text) {
  const blocks = String(text || '').split(/\n\s*\n/);
  const out = [];
  for (const block of blocks) {
    const ann = { field: '', tag: '', code: '', verdict: '', original: '', contract: '', rewrite: '' };
    let hit = 0;
    for (const rawLine of block.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      for (const [key, re] of ANN_KEYS) {
        const m = line.match(re);
        if (m) { ann[key] = line.slice(m[0].length).trim(); hit++; break; }
      }
    }
    if (!hit || (!ann.original && !ann.rewrite)) continue;   // 连原句/改写都没有的块不是批注
    const verdict = VERDICT_MAP.find(([re]) => re.test(ann.verdict));
    ann.verdict = verdict ? verdict[1] : (ann.verdict || 'unsupported');
    out.push(ann);
  }
  return out;
}

/* ---- review.md 的评审轮次解析 ---- */

/**
 * 轮次格式（流水线/评审工具落盘）：
 *   ## 第 1 轮 · 接收        （或 ## Round 1 · Weak accept）
 *   结论：……
 *   - + 优点一
 *   - − 限制一
 */
export function parseReview(text) {
  const rounds = [];
  const parts = String(text || '').split(/^##\s+/m).slice(1);
  for (const part of parts) {
    const lines = part.split('\n');
    const head = lines[0] || '';
    const num = (head.match(/(?:第\s*(\d+)\s*轮|Round\s*(\d+))/i) || []);
    const round = +(num[1] || num[2] || 0) || rounds.length + 1;
    const decision = /接收|accept/i.test(head) ? (/弱|weak/i.test(head) ? 'weak' : 'accept') : /拒|reject/i.test(head) ? 'reject' : '';
    let summary = '';
    const strengths = [], limits = [];
    for (const rawLine of lines.slice(1)) {
      const line = rawLine.trim();
      const sum = line.match(/^(?:结论|summary)\s*[:：]\s*/i);
      if (sum) { summary = line.slice(sum[0].length).trim(); continue; }
      if (/^[-*]\s*\+/.test(line)) strengths.push(line.replace(/^[-*]\s*\+\s*/, ''));
      else if (/^[-*]\s*[−-]/.test(line)) limits.push(line.replace(/^[-*]\s*[−-]\s*/, ''));
    }
    if (decision || summary || strengths.length) rounds.push({ round, decision, summary, strengths, limits });
  }
  return rounds;
}

/** 把一轮评审结果追加成 markdown（writeReviewRound 的落盘格式） */
export function reviewToMarkdown(card) {
  const L = getLang();
  const decision = card.decision === 'accept' ? tr(L, 'rs.review.decisionAccept')
    : card.decision === 'weak' ? tr(L, 'rs.review.decisionWeak') : tr(L, 'rs.review.decisionReject');
  const lines = ['## ' + tr(L, 'rs.reviewRoundHead', { n: card.round }) + ' · ' + decision];
  if (card.summary) lines.push(tr(L, 'rs.reviewSummaryLabel') + '：' + card.summary);
  for (const s of card.strengths || []) lines.push('- + ' + s);
  for (const s of card.limits || []) lines.push('- − ' + s);
  return lines.join('\n');
}
