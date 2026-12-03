/* PaperLite · 初稿工作台五页签：提纲 / 共写 / 实验 / 评审 / 批注 */
import { useEffect, useMemo, useState } from 'react';
import { useT } from '../../useI18n.js';
import { tr, getLang } from '../../i18n.js';
import { parseBib } from '../../workspace/bibParse.js';
import { parseExperimentLog } from '../../workspace/paperGates.js';
import { reviewToMarkdown } from '../../workspace/studioStore.js';

export default function DraftWorkbench({ studio, onAskAgent, onOpenFile, onWizard, channel, lang }) {
  const t = useT();
  const [tab, setTab] = useState('outline');
  const tabs = [
    ['outline', 'rs.wb.tab.outline'], ['cowrite', 'rs.wb.tab.cowrite'], ['experiment', 'rs.wb.tab.experiment'],
    ['review', 'rs.wb.tab.review'], ['comments', 'rs.wb.tab.comments'],
  ];
  return (
    <div className="rs-wb">
      <div className="rs-wb-top">
        <h2>{studio.manifest.title || t('rs.wb.title')}</h2>
        <span className="rs-theater-acts">
          <button className="btn sm" onClick={onWizard}>{t('rs.newDraft')}</button>
        </span>
      </div>
      <nav className="rs-wb-tabs">
        {tabs.map(([id, key]) => (
          <button key={id} className={'rs-wb-tab' + (tab === id ? ' on' : '')} onClick={() => setTab(id)}>{t(key)}</button>
        ))}
      </nav>
      {tab === 'outline' && <OutlineTab studio={studio} onOpenFile={onOpenFile} onAskAgent={onAskAgent} />}
      {tab === 'cowrite' && <CowriteTab studio={studio} onOpenFile={onOpenFile} onAskAgent={onAskAgent} />}
      {tab === 'experiment' && <ExperimentTab studio={studio} />}
      {tab === 'review' && <ReviewTab studio={studio} channel={channel} lang={lang} onAskAgent={onAskAgent} />}
      {tab === 'comments' && <CommentsTab studio={studio} />}
    </div>
  );
}

/* ---- 提纲页：outline.md + 章节 + 文献 ---- */
function OutlineTab({ studio, onOpenFile, onAskAgent }) {
  const t = useT();
  const [outline, setOutline] = useState('');
  const [refs, setRefs] = useState([]);
  const sections = (studio.manifest.spec && studio.manifest.spec.sections) || [];

  useEffect(() => {
    let alive = true;
    (async () => {
      const md = await studio.readByPath('research/outline.md');
      if (alive) setOutline(md || '');
      const bib = await studio.readByPath('draft/references.bib');
      if (alive) setRefs(bib ? parseBib(bib) : []);
    })();
    return () => { alive = false; };
  }, [studio.readByPath, studio.gates, studio.manifest.updatedAt]);

  if (!outline && !refs.length && !sections.length) {
    return <div className="rs-wb-sec"><p className="hint">{t('rs.wb.outlineEmpty')}</p>
      <button className="btn sm" onClick={onWizard}>{t('rs.newDraft')}</button></div>;
  }
  return (
    <div className="rs-wb-sec">
      {outline ? (
        <section className="rs-card">
          <div className="rs-card-h">{t('rs.theater.checkpoint').split('：')[0]} · research/outline.md</div>
          <pre className="rs-pre">{outline}</pre>
          <div className="rs-row">
            <button className="btn sm" onClick={() => onOpenFile('research/outline.md')}>{t('rs.wb.openInEditor')}</button>
            <button className="btn sm" onClick={() => onAskAgent(t('rs.sug.write1'))}>{t('rs.wb.askAgent')}</button>
          </div>
        </section>
      ) : null}
      {sections.length ? (
        <section>
          <div className="rs-rail-h">{t('rs.wb.sections')}</div>
          <ul className="rs-sec-list">
            {sections.map((s, i) => {
              const gate = studio.gates.find(g => g.kind === 'structure' && g.section === s);
              return (
                <li key={s} className={gate ? 'missing' : ''}>
                  <span>{i + 1}. {s}</span>
                  {gate ? <span className="pb-chip warn">{t('rs.gate.structure')}</span>
                    : <button className="btn sm" onClick={() => onOpenFile('draft/main.tex')}>{t('rs.wb.openInEditor')}</button>}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {refs.length ? (
        <section>
          <div className="rs-rail-h">{t('rs.wb.refs')} · {refs.length}</div>
          <ul className="rs-ref-list">
            {refs.map(r => (
              <li key={r.key}>
                <code>\cite{'{'}{r.key}{'}'}</code>
                <span>{(r.fields.title || '').replace(/[{}]/g, '')}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/* ---- 共写页：选节 → 在编辑器打开 / 让 agent 改 ---- */
function CowriteTab({ studio, onOpenFile, onAskAgent }) {
  const t = useT();
  const list = useMemo(() => {
    // 从规格合成章节清单；对应文件是否存在由结构门禁另行标注
    const spec = (studio.manifest.spec && studio.manifest.spec.sections) || [];
    return spec.map(s => ({ name: s }));
  }, [studio.manifest]);
  const [pick, setPick] = useState('');
  const cur = list.find(s => s.name === pick) || list[0];
  const askPrompt = (section) => tr(getLang(), 'rs.askReviseSection', { section: section || '' });

  return (
    <div className="rs-wb-sec">
      <div className="rs-row wrap">
        {list.map(s => (
          <button key={s.name} className={'ct-chip' + (cur && cur.name === s.name ? ' on' : '')}
            onClick={() => setPick(s.name)}>{s.name}</button>
        ))}
        {!list.length ? <p className="hint">{t('rs.wb.outlineEmpty')}</p> : null}
      </div>
      {cur ? (
        <div className="rs-row">
          <button className="btn sm" onClick={() => onOpenFile('draft/main.tex')}>{t('rs.wb.openInEditor')}</button>
          <button className="btn sm primary" onClick={() => onAskAgent(askPrompt(cur.name))}>{t('rs.wb.askAgent')}</button>
        </div>
      ) : null}
    </div>
  );
}

/* ---- 实验页：实验记录编辑 + 图表计划 ---- */
function ExperimentTab({ studio }) {
  const t = useT();
  const [log, setLog] = useState('');
  const [figs, setFigs] = useState('');
  const [dirty, setDirty] = useState(false);
  const [rows, setRows] = useState([]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const lg = await studio.readByPath('research/experiment-log.md');
      if (!alive) return;
      setLog(lg || '');
      setRows(parseExperimentLog(lg || ''));
      const fp = await studio.readByPath('research/figures.md');
      if (alive) setFigs(fp || '');
    })();
    return () => { alive = false; };
  }, [studio.readByPath, studio.manifest.updatedAt]);

  async function saveLog(text) {
    setLog(text); setDirty(false);
    await studio.writeByPath('research/experiment-log.md', text);
  }
  async function saveFigs(text) {
    setFigs(text);
    await studio.writeByPath('research/figures.md', text);
  }

  return (
    <div className="rs-wb-sec">
      <section>
        <div className="rs-card-h">{t('rs.wb.expTitle')}</div>
        <p className="hint">{t('rs.wb.expHint')}</p>
        {rows.length ? (
          <table className="rs-log-table">
            <thead><tr><th>{t('rs.wb.expMetric')}</th><th>{t('rs.wb.expValue')}</th><th>{t('rs.wb.expBacking')}</th></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}><td>{r.metric}</td><td><code>{r.value}</code></td><td>{r.backing}</td></tr>
              ))}
            </tbody>
          </table>
        ) : null}
        <textarea className="rs-textarea mono" rows={8} value={log}
          onChange={e => { setLog(e.target.value); setDirty(true); }} />
        <div className="rs-row">
          <button className="btn sm primary" disabled={!dirty} onClick={() => saveLog(log)}>{t('rs.wb.expImport')}</button>
        </div>
      </section>
      <section>
        <div className="rs-card-h">{t('rs.wb.figs')}</div>
        {!figs ? <p className="hint">{t('rs.wb.figsEmpty')}</p> : null}
        <textarea className="rs-textarea mono" rows={7} value={figs}
          onChange={e => setFigs(e.target.value)}
          onBlur={e => saveFigs(e.target.value)} />
      </section>
    </div>
  );
}

/* ---- 评审页：门禁列表 + 评审轮次 ---- */
function ReviewTab({ studio, channel, lang, onAskAgent }) {
  const t = useT();
  const [reviewing, setReviewing] = useState(false);
  const gates = studio.gates;
  const fixPrompt = (g) => {
    if (g.kind === 'structure') return tr(getLang(), 'rs.fixPromptStructure', { section: g.section });
    if (g.kind === 'orphan') return tr(getLang(), 'rs.fixPromptOrphan', { key: g.key });
    return tr(getLang(), 'rs.fixPromptNumber', { value: g.value });
  };

  async function runReviewRound() {
    if (!channel || reviewing) return;
    setReviewing(true);
    try {
      const prev = await studio.readByPath('research/review.md') || '';
      const n = studio.reviews.length + 1;
      const outline = await studio.readByPath('research/outline.md') || '';
      const log = await studio.readByPath('research/experiment-log.md') || '';
      const main = await studio.readByPath('draft/main.tex') || '';
      const evidence = [outline, log, main].join('\n\n---\n\n').slice(0, 30000);
      const llm = await import('../../llm.js');
      const r = await llm.chat(channel, [
        { role: 'system', content: tr(lang, 'rs.reviewSystem', { lang: lang === 'zh' ? '中文' : 'English' }) },
        { role: 'user', content: tr(lang, 'rs.reviewAsk') + '\n\n' + evidence },
      ], { stream: false, noReasoning: true, timeoutMs: 180000 });
      const card = parseVerdictToCard(r.content || '', n);
      const merged = prev.trim() + (prev.trim() ? '\n\n' : '') + reviewToMarkdown(card) + '\n';
      await studio.writeByPath('research/review.md', merged);
      await studio.recomputeArtifacts();
    } finally { setReviewing(false); }
  }

  return (
    <div className="rs-wb-sec">
      <section>
        <div className="rs-card-h">{t('rs.gatesTitle')} <span className="hint">{t('rs.gatesHint')}</span></div>
        {gates.length === 0 ? (
          <p className="rs-gates-clean">✓ {t('rs.gatesClean')}</p>
        ) : (
          <ul className="rs-gate-list">
            {gates.map((g, i) => (
              <li key={i} className="rs-gate">
                <span className={'rs-gate-kind ' + g.kind}>{t('rs.gate.' + g.kind)}</span>
                <span className="rs-gate-detail">
                  {g.kind === 'structure' ? t('rs.gateStructureDetail', { section: g.section })
                    : g.kind === 'orphan' ? t('rs.gateOrphanDetail', { key: g.key, line: g.line })
                      : t('rs.gateNumberDetail', { value: g.value, line: g.line })}
                </span>
                <button className="btn sm" onClick={() => onAskAgent(fixPrompt(g))}>
                  {t('rs.gateFix.' + (g.fix || 'add_row'))}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section>
        <div className="rs-card-h">
          {t('rs.reviewTitle')}
          <button className="btn sm primary" disabled={!channel || reviewing || !studio.gates.length} onClick={runReviewRound}>
            {reviewing ? t('rs.busy') : t('rs.reviewRun', { n: studio.reviews.length + 1 })}
          </button>
        </div>
        {!channel ? <p className="hint">{t('chat.needChannel')}</p> : null}
        {studio.reviews.length === 0 ? (
          <p className="hint">{t('rs.annEmpty')}</p>
        ) : (
          <ul className="rs-review-list">
            {studio.reviews.slice().reverse().map(r => (
              <li key={r.round} className="rs-review-card">
                <div className="rs-review-head">
                  <b>{t('rs.reviewRoundHead', { n: r.round })}</b>
                  <span className={'rs-verdict ' + r.decision}>{t('rs.review.decision' + (r.decision === 'accept' ? 'Accept' : r.decision === 'weak' ? 'Weak' : 'Reject'))}</span>
                </div>
                {r.summary ? <p className="rs-review-summary">{r.summary}</p> : null}
                <div className="rs-review-cols">
                  <ul>{r.strengths.map((s, i) => <li key={i}>+ {s}</li>)}</ul>
                  <ul>{r.limits.map((s, i) => <li key={i}>− {s}</li>)}</ul>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/* ---- 批注页：7 行卡片 ---- */
function CommentsTab({ studio }) {
  const t = useT();
  const anns = studio.annotations;
  return (
    <div className="rs-wb-sec">
      {anns.length === 0 ? <p className="hint">{t('rs.annEmpty')}</p> : (
        <ul className="rs-ann-list">
          {anns.map((a, i) => (
            <li key={i} className="rs-ann-card">
              <div className="rs-ann-head">
                <span className="rs-ann-meta">{a.field} · {a.tag} · {a.code}</span>
                <span className={'rs-verdict ' + a.verdict}>{t(a.verdict === 'supported' ? 'rs.verdictSupported' : a.verdict === 'overclaimed' ? 'rs.verdictOver' : 'rs.verdictUn')}</span>
              </div>
              <dl className="rs-ann-dl">
                <Row k={t('rs.annOriginal')} v={a.original} />
                <Row k={t('rs.annContract')} v={a.contract} />
                <Row k={t('rs.annRewrite')} v={a.rewrite} />
              </dl>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Row({ k, v }) {
  return v ? (
    <div className="rs-ann-row"><dt>{k}</dt><dd>{v}</dd></div>
  ) : null;
}

/** 评审输出 → 卡片（宽松取 JSON；取不到就全文当 summary） */
function parseVerdictToCard(text, round) {
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      const norm = s => Array.isArray(s) ? s.map(String) : [];
      const dec = String(j.decision || '');
      return {
        round,
        decision: /弱|weak/i.test(dec) ? 'weak' : /接|accept/i.test(dec) ? 'accept' : 'reject',
        summary: String(j.summary || ''),
        strengths: norm(j.strengths).slice(0, 4),
        limits: norm(j.limits).slice(0, 4),
      };
    } catch (e) { /* 落到全文 */ }
  }
  return { round, decision: '', summary: text.trim().slice(0, 500), strengths: [], limits: [] };
}
