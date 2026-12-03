/* PaperLite · 研究工作台首页：三张入口卡 + 继续/状态摘要 */
import { useT } from '../../useI18n.js';

const STAGE_ORDER = ['outline', 'lit', 'figs', 'write', 'refine', 'compile'];

export default function StudioHome({ manifest, pipeline, onNew, onChat, onWorkbench, onTheater }) {
  const t = useT();
  const m = manifest;
  const cards = [
    { id: 'idea', icon: '💡', title: t('rs.mode.idea'), sub: t('rs.mode.ideaSub') },
    { id: 'experiment', icon: '🧪', title: t('rs.mode.experiment'), sub: t('rs.mode.experimentSub') },
    { id: 'write', icon: '📝', title: t('rs.mode.write'), sub: t('rs.mode.writeSub') },
  ];
  const doneCount = STAGE_ORDER.filter(id => (m.stages || {})[id] === 'done').length;
  const started = !!m.title && (doneCount > 0 || pipeline.running || pipeline.checkpoint || !!pipeline.failed);

  return (
    <div className="rs-home">
      <h1 className="rs-home-h">{t('rs.homeTitle')}</h1>
      <p className="rs-home-sub">{t('rs.homeSub')}</p>

      <div className="rs-home-cards">
        {cards.map(c => (
          <button key={c.id} className="rs-home-card" onClick={() => onChat(c.id)}>
            <span className="rs-home-icon">{c.icon}</span>
            <span className="rs-home-t">{c.title}</span>
            <span className="rs-home-s">{c.sub}</span>
          </button>
        ))}
      </div>

      {started ? (
        <div className="rs-home-resume">
          <div className="rs-resume-info">
            <b>{m.title}</b>
            <span className="pb-chip">{t('rs.stage.outline')}…{t('rs.stage.compile')} · {doneCount}/6</span>
            {pipeline.running ? <span className="pb-chip">{t('rs.busy')}</span> : null}
          </div>
          <div className="rs-resume-acts">
            {pipeline.checkpoint || pipeline.failed || pipeline.running
              ? <button className="btn sm primary" onClick={onTheater}>{t('rs.theater.title')} →</button>
              : <button className="btn sm primary" onClick={onWorkbench}>{t('rs.wb.title')} →</button>}
            <button className="btn sm" onClick={onNew}>{t('rs.newDraft')}</button>
          </div>
        </div>
      ) : (
        <div className="rs-home-new">
          <button className="btn primary" onClick={onNew}>＋ {t('rs.newDraft')}</button>
          <p className="hint">{t('rs.kb.empty')}</p>
        </div>
      )}
    </div>
  );
}
