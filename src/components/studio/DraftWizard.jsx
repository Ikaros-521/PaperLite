/* PaperLite · 写作向导（六步）：选题 → 证据 → 版式 → 材料 → 规格 → 启动
 * t1 的向导范式接到 PaperLite 的真实能力：选题代理走真实 LLM 渠道，
 * 规格落 studio.json，材料直接写 experiment-log.md。 */
import { useMemo, useRef, useState } from 'react';
import { useT, useLang } from '../../useI18n.js';
import { tr } from '../../i18n.js';
import { defaultSpecText, parseSpecText } from '../../workspace/studioStore.js';

export default function DraftWizard({ channels, activeChannelId, manifest, onLaunch, onCancel, writeByPath }) {
  const t = useT();
  const lang = useLang();
  const [step, setStep] = useState(0);
  const [topic, setTopic] = useState(manifest.title || '');
  const [evidenceMode, setEvidenceMode] = useState(manifest.evidenceMode || 'synthetic');
  const [venue, setVenue] = useState(manifest.venue || 'en');
  const [draftLang, setDraftLang] = useState(manifest.lang || 'en');
  const [numberPolicy, setNumberPolicy] = useState(manifest.numberPolicy || 'pending');
  const [figs, setFigs] = useState(manifest.figs !== false);
  const [auto, setAuto] = useState(false);
  const [materials, setMaterials] = useState('');
  const [specText, setSpecText] = useState(manifest.title ? '' : '');
  const [agent, setAgent] = useState({ running: false, text: '' });
  const specInitialized = useRef(false);

  const specValue = useMemo(() => {
    if (specText) return specText;
    return defaultSpecText(topic, evidenceMode, draftLang);
  }, [specText, topic, evidenceMode, draftLang]);

  const channel = channels.filter(c => c.id === activeChannelId)[0] || channels[0] || null;
  const steps = ['rs.wizard.stepTopic', 'rs.wizard.stepEvidence', 'rs.wizard.stepLayout', 'rs.wizard.stepMaterial', 'rs.wizard.stepSpec'].map(k => t(k));

  async function runTopicAgent() {
    if (!topic.trim() || !channel || agent.running) return;
    setAgent({ running: true, text: '' });
    try {
      const llm = await import('../../llm.js');
      const r = await llm.chat(channel, [
        { role: 'system', content: tr(lang, 'rs.topicAgent', { lang: lang === 'zh' ? '中文' : 'English' }) },
        { role: 'user', content: topic.trim() },
      ], { stream: false, noReasoning: true, timeoutMs: 120000 });
      setAgent({ running: false, text: (r.content || '').trim() || t('chat.reqFailed', { msg: 'empty' }) });
    } catch (e) {
      setAgent({ running: false, text: t('chat.reqFailed', { msg: (e && e.message) || e }) });
    }
  }

  async function launch() {
    const parsed = parseSpecText(specValue);
    const spec = {
      title: parsed.title || topic.trim() || '',
      venue, evidenceMode, lang: draftLang, numberPolicy, figs,
      spec: { sections: parsed.sections },
    };
    if (materials.trim()) await writeByPath('research/experiment-log.md', materials.trim() + '\n');
    onLaunch(spec, auto);
  }

  const canNext = step !== 0 || !!topic.trim();

  return (
    <div className="rs-wizard">
      <div className="rs-wizard-top">
        <button className="btn sm" onClick={step === 0 ? onCancel : () => setStep(s => s - 1)}>← {t('rs.backHome')}</button>
        <h2>{t('rs.wizard.title')}</h2>
      </div>

      <ol className="rs-steps">
        {steps.map((label, i) => (
          <li key={label}>
            <button className={'rs-step' + (i === step ? ' on' : i < step ? ' done' : '')} onClick={() => setStep(i)}>
              {i + 1}. {label}
            </button>
          </li>
        ))}
      </ol>

      <div className="rs-wizard-body">
        {step === 0 && (
          <div className="rs-wsec">
            <label className="rs-label">{t('rs.wizard.topicLabel')}</label>
            <input className="rs-input" value={topic} onChange={e => setTopic(e.target.value)} placeholder={t('rs.wizard.topicPh')} />
            <div className="rs-topic-agent">
              <button className="btn sm" disabled={!topic.trim() || !channel || agent.running} onClick={runTopicAgent}>
                {agent.running ? t('rs.wizard.topicAgentRunning') : '✦ ' + t('rs.wizard.runTopicAgent')}
              </button>
              {!channel ? <span className="hint">{t('chat.needChannel')}</span> : null}
            </div>
            {agent.text ? (
              <div className="rs-agent-out">
                <div className="rs-agent-h">{t('rs.wizard.topicAgentOptions')}</div>
                <pre className="rs-agent-text">{agent.text}</pre>
              </div>
            ) : null}
          </div>
        )}

        {step === 1 && (
          <div className="rs-wsec">
            <label className="rs-label">{t('rs.wizard.evidenceLabel')}</label>
            {['proposal', 'synthetic', 'empirical'].map(id => (
              <button key={id} className={'rs-pick' + (evidenceMode === id ? ' on' : '')} onClick={() => setEvidenceMode(id)}>
                <span className="rs-pick-t">{id}</span>
                <span className="rs-pick-s">{t('rs.wizard.ev.' + id)}</span>
              </button>
            ))}
          </div>
        )}

        {step === 2 && (
          <div className="rs-wsec">
            <label className="rs-label">{t('rs.wizard.venueLabel')}</label>
            <div className="rs-grid2">
              {['cn', 'en', 'ieee', 'inherit'].map(id => (
                <button key={id} className={'rs-pick slim' + (venue === id ? ' on' : '')} onClick={() => {
                  setVenue(id);
                  if (id === 'cn') setDraftLang('zh'); else if (id !== 'inherit') setDraftLang('en');
                }}>{t('rs.wizard.venue.' + id)}</button>
              ))}
            </div>
            <label className="rs-label">{t('rs.wizard.numLabel')}</label>
            <div className="rs-row">
              {['pending', 'simulate'].map(id => (
                <button key={id} className={'ct-chip' + (numberPolicy === id ? ' on' : '')} onClick={() => setNumberPolicy(id)}>
                  {t('rs.wizard.num.' + id)}
                </button>
              ))}
              <button className={'ct-chip' + (figs ? ' on' : '')} onClick={() => setFigs(v => !v)}>
                {t('rs.wizard.figsLabel')}
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="rs-wsec">
            <label className="rs-label">{t('rs.wizard.matLabel')}</label>
            <p className="hint">{t('rs.wizard.matHint')}</p>
            <textarea className="rs-textarea" rows={7} value={materials}
              onChange={e => setMaterials(e.target.value)} placeholder={t('rs.wizard.matPh')} />
          </div>
        )}

        {step === 4 && (
          <div className="rs-wsec">
            <label className="rs-label">{t('rs.wizard.specLabel')}</label>
            <p className="hint">{t('rs.wizard.specHint')}</p>
            <textarea className="rs-textarea mono" rows={10}
              value={specValue}
              onChange={e => { specInitialized.current = true; setSpecText(e.target.value); }} />
            <button className="btn sm" onClick={() => {
              const lines = specValue.split('\n');
              lines.push('## ' + t('rs.specDefault.intro'));
              setSpecText(lines.join('\n'));
            }}>＋ {t('rs.wizard.specAdd')}</button>
            <label className="rs-check">
              <input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />
              {t('rs.wizard.autoLabel')}
            </label>
          </div>
        )}
      </div>

      <div className="rs-wizard-f">
        {step < steps.length - 1 ? (
          <button className="btn primary" disabled={!canNext} onClick={() => setStep(s => s + 1)}>{t('chat.next')} →</button>
        ) : (
          <button className="btn primary" onClick={launch}>{t('rs.wizard.launch')} →</button>
        )}
      </div>
    </div>
  );
}
