/* PaperLite · 流水线剧场：六阶段真进度（活动来自工具回执，不是动画）+ 检查点 + 失败重试 */
import { useT } from '../../useI18n.js';
import { STAGES } from '../../workspace/studioPipeline.js';

export default function PipelineTheater({ studio, onWorkbench, onEditOutline, onWizard }) {
  const t = useT();
  const { pipeline, stageState, activity, manifest } = studio;

  const doneCount = STAGES.filter(s => stageState[s.id] === 'done' || (manifest.stages || {})[s.id] === 'done').length;
  const total = STAGES.length;
  const pct = Math.round((doneCount / total) * 100);
  const written = STAGES.some(s => s.id === 'write' && (stageState[s.id] === 'done' || (manifest.stages || {})[s.id] === 'done'));

  return (
    <div className="rs-theater">
      <div className="rs-theater-top">
        <h2>{pipeline.running ? t('rs.theater.title') : pipeline.failed ? t('rs.theater.failed', { stage: t('rs.stage.' + pipeline.failed.id), msg: pipeline.failed.reason }) : t('rs.theater.done')}</h2>
        <span className="pb-chip">{manifest.title}</span>
        <span className="rs-theater-acts">
          {!pipeline.running && !manifest.title ? <button className="btn sm" onClick={onWizard}>{t('rs.newDraft')}</button> : null}
          {written && !pipeline.running
            ? <button className="btn sm primary" onClick={onWorkbench}>{t('rs.wb.title')} →</button> : null}
        </span>
      </div>

      <div className="rs-prog"><i style={{ width: pct + '%' }} /></div>

      <ol className="rs-stagelist">
        {STAGES.map((s, i) => {
          const st = stageState[s.id] || (manifest.stages || {})[s.id] || 'idle';
          return (
            <li key={s.id} className={'rs-stage ' + st}>
              <span className="rs-stage-mark">{st === 'done' ? '✓' : st === 'running' ? '◌' : st === 'failed' ? '✗' : i + 1}</span>
              <span className="rs-stage-name">{t(s.labelKey)}</span>
              <span className="rs-stage-msg">
                {st === 'running' ? t(s.msgKey)
                  : st === 'done' ? '✓'
                    : st === 'failed' ? (pipeline.failed && pipeline.failed.id === s.id ? pipeline.failed.reason : '')
                      : '—'}
              </span>
              {st === 'failed' && !pipeline.running
                ? <button className="btn sm" onClick={() => studio.retryStage(s.id)}>{t('rs.theater.retryStage')}</button> : null}
            </li>
          );
        })}
      </ol>

      {pipeline.checkpoint ? (
        <div className="rs-checkpoint">
          <p>{t('rs.theater.checkpoint')}</p>
          <div className="rs-row">
            <button className="btn sm" onClick={onEditOutline}>{t('rs.wb.openInEditor')}</button>
            <button className="btn sm primary" onClick={() => studio.continuePipeline()}>{t('rs.theater.continue')} →</button>
          </div>
        </div>
      ) : null}

      {pipeline.running ? (
        <div className="rs-theater-foot">
          <button className="btn sm" onClick={() => studio.stopPipeline()}>{t('rs.theater.stop')}</button>
        </div>
      ) : null}

      <div className="rs-activity">
        <div className="rs-rail-h">{t('rs.theater.activity')}</div>
        <ul className="rs-act-list">
          {activity.length === 0 ? <li className="rs-fileempty">—</li> : activity.slice().reverse().map((a, i) => (
            <li key={i} className={a.ok === false ? 'bad' : ''}>
              <span className="rs-act-stage">{t('rs.stage.' + a.stage)}</span>
              <code>{a.tool}</code>
              <span>{a.ok === false ? '✗' : '✓'}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
