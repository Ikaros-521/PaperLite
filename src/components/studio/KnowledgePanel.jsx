/* PaperLite · 知识库面板：文献清单 / 导入（点击+拖放）/ 挂载文件夹 / 检索测试 */
import { useRef, useState } from 'react';
import { useT } from '../../useI18n.js';

export default function KnowledgePanel({ studio }) {
  const t = useT();
  const fileRef = useRef(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState([]);
  const [dragOver, setDragOver] = useState(false);

  const doSearch = (q) => {
    setQuery(q);
    setHits(q.trim() ? studio.kbSearch(q, 5) : []);
  };

  return (
    <div className="rs-kb">
      <div className="rs-kb-h">
        <b>{t('rs.kb.title')}</b>
        <span className="pb-chip">{studio.kbRows.length ? t('rs.kb.docs', { docs: studio.kbRows.length, chunks: studio.kbRows.reduce((a, r) => a + (r.chunks || []).length, 0) }) : ''}</span>
      </div>

      <div
        className={'rs-kb-drop' + (dragOver ? ' over' : '')}
        onClick={() => fileRef.current && fileRef.current.click()}
        onDragOver={e => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={e => {
          e.preventDefault(); setDragOver(false);
          if (e.dataTransfer && e.dataTransfer.files.length) studio.importFiles(e.dataTransfer.files);
        }}
      >
        {studio.kbBusy && studio.kbBusy.done != null
          ? t('rs.kb.scanning', { done: studio.kbBusy.done, total: studio.kbBusy.total })
          : t('rs.kb.drop')}
        <input ref={fileRef} type="file" multiple hidden
          accept=".pdf,.bib,.md,.markdown,.txt,.tex"
          onChange={e => { if (e.target.files && e.target.files.length) studio.importFiles(e.target.files); e.target.value = ''; }} />
      </div>
      {studio.kbNotice ? <div className="rs-kb-note">{studio.kbNotice}</div> : null}

      <div className="rs-kb-acts">
        <button className="btn sm" onClick={() => studio.syncKb()} disabled={studio.kbBusy}>⟳ {t('rs.kb.import')}</button>
        <button className="btn sm" onClick={() => studio.mountFolder()}>📁 {t('rs.kb.mount')}</button>
      </div>
      {studio.mounts.length ? (
        <ul className="rs-kb-mounts">
          {studio.mounts.map(m => (
            <li key={m.id}>
              <span className="rs-kb-mount-n" title={m.name}>📁 {m.name}</span>
              <button className="rs-kb-mount-x" title={t('rs.kb.unmount')} onClick={() => studio.unmountFolder(m.id)}>✕</button>
            </li>
          ))}
          <li><button className="btn sm" onClick={() => studio.relitMounts()}>{t('rs.kb.relit')}</button></li>
        </ul>
      ) : null}

      <input className="rs-kb-search" placeholder={t('rs.kb.searchPh')}
        value={query} onChange={e => doSearch(e.target.value)} />

      {hits.length ? (
        <ul className="rs-kb-hits">
          {hits.map((h, i) => (
            <li key={i}>
              <div className="rs-hit-head">{h.docTitle} · {h.loc || ''} <em>{h.score.toFixed(2)}</em></div>
              <div className="rs-hit-body">{h.text.slice(0, 160)}</div>
            </li>
          ))}
        </ul>
      ) : null}

      <ul className="rs-kb-list">
        {studio.kbRows.length === 0 && !studio.kbBusy
          ? <li className="rs-kb-empty">{t('rs.kb.empty')}</li>
          : studio.kbRows.map(r => (
            <li key={r.id} className="rs-kb-row">
              <span className="rs-kb-type">[{(r.type || '').toUpperCase()}]</span>
              <span className="rs-kb-name" title={r.path}>{r.name}</span>
              <span className="rs-kb-meta">
                {t('rs.kb.chunks', { n: (r.chunks || []).length })}
                {r.numPages ? ' · ' + t('rs.kb.pages', { n: r.numPages }) : ''}
              </span>
              {r.textless ? <span className="rs-kb-warn" title={t('rs.kb.noText')}>⚠</span> : null}
              <button className="rs-kb-mount-x" title={t('rs.kb.confirmRemove', { name: r.name })}
                onClick={() => studio.removeKbRow(r.id)}>✕</button>
            </li>
          ))}
      </ul>
      <p className="hint rs-kb-foot">{t('rs.kb.limit')}</p>
    </div>
  );
}
