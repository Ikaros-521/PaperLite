/* PaperLite · 研究工作台壳（左栏入口卡 + 中间视图路由 + 右栏知识库）
 *
 * 挂载语义：App 始终渲染 <main id="layout">（CodeMirror 实例在里面，替换会丢
 * 编辑器状态），工作台作为兄弟节点出现、用 body.pl-studio 隐藏主布局。
 * 三种模式不是三个隔离页面：同一条研究线上的三种视角，共享项目级研究对话。
 */
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useLang, useT } from '../../useI18n.js';
import KnowledgePanel from './KnowledgePanel.jsx';
import StudioHome from './StudioHome.jsx';
import StudioChat from './StudioChat.jsx';
import DraftWorkbench from './DraftWorkbench.jsx';

const DraftWizard = lazy(() => import('./DraftWizard.jsx'));
const PipelineTheater = lazy(() => import('./PipelineTheater.jsx'));

export default function StudioView(props) {
  const t = useT();
  const lang = useLang();
  const { studio, channels, onClose, researchFiles } = props;
  const [view, setView] = useState('home');          // home | chat | wizard | theater | workbench
  const [mode, setMode] = useState('idea');          // idea | experiment | write
  const [sideOpen, setSideOpen] = useState(true);

  const m = studio.manifest;
  const anyStageDone = Object.values(m.stages || {}).some(s => s === 'done');

  const openDraftFile = useCallback((path) => {
    if (props.openStudioPath) props.openStudioPath(path);
  }, [props.openStudioPath]);

  const goChat = useCallback((nextMode, injectText) => {
    if (nextMode) setMode(nextMode);
    setView('chat');
    if (injectText) props.setChatInject && props.setChatInject({ text: injectText, n: Date.now() });
  }, [props.setChatInject]);

  const modeCards = useMemo(() => ([
    { id: 'idea', icon: '💡', title: t('rs.mode.idea'), sub: t('rs.mode.ideaSub') },
    { id: 'experiment', icon: '🧪', title: t('rs.mode.experiment'), sub: t('rs.mode.experimentSub') },
    { id: 'write', icon: '📝', title: t('rs.mode.write'), sub: t('rs.mode.writeSub') },
  ]), [t]);

  return (
    <section id="studio">
      <div className="rs-rail">
        <div className="rs-brand">
          {/* 退出工作台回编辑器；顶栏的「写作 ⇄ 研究」切换器是另一条常驻回路 */}
          <button className="btn sm" onClick={onClose} title={t('rs.backEditor')}>← {t('rs.backEditor')}</button>
        </div>
        <div className="rs-modes">
          {modeCards.map(c => (
            <button key={c.id} className={'rs-mode-card' + (mode === c.id ? ' on' : '')}
              onClick={() => goChat(c.id)}>
              <span className="rs-mode-icon">{c.icon}</span>
              <span className="rs-mode-t">{c.title}</span>
              <span className="rs-mode-s">{c.sub}</span>
            </button>
          ))}
        </div>

        {anyStageDone && (
          <div className="rs-rail-sec">
            <div className="rs-rail-h">{t('rs.theater.pipeline')}</div>
            <button className="btn sm primary rs-rail-go" onClick={() => setView('theater')}>
              {studio.pipeline.running || studio.pipeline.checkpoint || studio.pipeline.failed ? t('rs.theater.title') : t('rs.wb.title')} →
            </button>
          </div>
        )}

        <div className="rs-rail-sec">
          <div className="rs-rail-h">{t('rs.briefFiles')}</div>
          <ul className="rs-filelist">
            {researchFiles.length
              ? researchFiles.map(f => (
                <li key={f.path}>
                  <button className="rs-filelink" title={f.path + ' · ' + f.lines}
                    onClick={() => openDraftFile(f.path)}>
                    <span className="rs-filep">{f.path}</span>
                    <span className="rs-filen">{f.lines}</span>
                  </button>
                </li>
              ))
              : <li className="rs-fileempty">{t('rs.briefNoFiles')}</li>}
          </ul>
        </div>
      </div>

      <div className="rs-main">
        {view === 'home' && (
          <StudioHome
            manifest={m}
            pipeline={studio.pipeline}
            onNew={() => setView('wizard')}
            onChat={(md) => goChat(md)}
            onWorkbench={() => setView('workbench')}
            onTheater={() => setView('theater')}
          />
        )}
        {view === 'chat' && (
          <StudioChat
            mode={mode}
            setMode={setMode}
            channels={channels}
            chat={props.chat}
            agentEnv={studio.buildStudioAgentEnv(mode)}
            agentCfg={props.agentCfg}
            onAgentApproval={props.onAgentApproval}
            onOpenSettings={props.onOpenSettings}
            inject={props.chatInject}
            busy={studio.pipeline.running}
            onBusyChange={props.onStudioChatBusy}
            scopeKey={props.scopeKey}
          />
        )}
        {view === 'wizard' && (
          <Suspense fallback={<div className="rs-loading">{t('rs.busy')}</div>}>
            <DraftWizard
              channels={channels}
              activeChannelId={props.activeChannelId}
              manifest={m}
              onLaunch={(spec, auto) => { studio.startPipeline(spec, auto).then(() => setView('theater')); setView('theater'); }}
              onCancel={() => setView('home')}
              writeByPath={studio.writeByPath}
              readByPath={studio.readByPath}
            />
          </Suspense>
        )}
        {view === 'theater' && (
          <Suspense fallback={<div className="rs-loading">{t('rs.busy')}</div>}>
            <PipelineTheater
              studio={studio}
              onWorkbench={() => setView('workbench')}
              onEditOutline={() => openDraftFile('research/outline.md')}
              onWizard={() => setView('wizard')}
            />
          </Suspense>
        )}
        {view === 'workbench' && (
          <DraftWorkbench
            studio={studio}
            onAskAgent={(q) => goChat(mode, q)}
            onOpenFile={openDraftFile}
            onWizard={() => setView('wizard')}
            channel={props.activeChannel}
            lang={lang}
          />
        )}
      </div>

      <div className={'rs-side' + (sideOpen ? '' : ' closed')}>
        <button className="rs-side-toggle" onClick={() => setSideOpen(v => !v)}
          title={t('rs.kb.title')}>{sideOpen ? '»' : '«'}</button>
        {sideOpen && <KnowledgePanel studio={studio} />}
      </div>
    </section>
  );
}
