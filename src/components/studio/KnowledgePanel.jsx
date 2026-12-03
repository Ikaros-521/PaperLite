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
      </div>
      {/* 隐藏 input 必须放在可点击拖放区的外面：程序化 .click() 派发的 click 事件会
          冒泡，input 在拖放区里面时每次打开对话框都把 onClick 再触发一遍 */}
      <input ref={fileRef} type="file" multiple hidden
        accept=".pdf,.bib,.md,.markdown,.txt,.tex"
        onChange={e => {
          // 先快照再重置：e.target.value='' 会把 FileList 换成空列表，而
          // importFiles 内部第一个 await 之后再读它就只剩 0 个文件（点选导入
          // 静默失败的根因）。File 对象本身不受重置影响，普通数组永远安全
          const files = e.target.files ? Array.from(e.target.files) : [];
          e.target.value = '';
          if (files.length) studio.importFiles(files);
        }} />
      {studio.kbNotice ? <div className="rs-kb-note">{studio.kbNotice}</div> : null}

      <div className="rs-kb-acts">
        <button className="btn sm" disabled={studio.kbBusy} onClick={() => fileRef.current && fileRef.current.click()}>📄 {t('rs.kb.import')}</button>
        {/* 这一颗是「重新扫描」（对齐 literature/ 与挂载文件夹的磁盘现状），
            不是导入——导入走上面的拖放区或「导入文献」按钮 */}
        <button className="btn sm" onClick={() => studio.syncKb()} disabled={studio.kbBusy}>⟳ {t('rs.kb.rescan')}</button>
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
