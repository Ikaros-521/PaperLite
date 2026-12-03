/* PaperLite · 工作台研究对话：模式切换条 + 嵌入的 ChatPanel */
import { useMemo } from 'react';
import ChatPanel from '../ChatPanel.jsx';
import { useT } from '../../useI18n.js';

export default function StudioChat({ mode, setMode, channels, chat, agentEnv, agentCfg, onAgentApproval, onOpenSettings, inject, busy, onBusyChange, scopeKey }) {
  const t = useT();
  const modes = [
    { id: 'idea', icon: '💡' }, { id: 'experiment', icon: '🧪' }, { id: 'write', icon: '📝' },
  ];
  const suggest = useMemo(() => {
    const key = mode === 'experiment' ? 'exp' : mode === 'write' ? 'write' : 'idea';
    return [t('rs.sug.' + key + '1'), t('rs.sug.' + key + '2'), t('rs.sug.' + key + '3')];
  }, [mode, t]);

  return (
    <div className="rs-chat">
      <div className="rs-chat-modes">
        {modes.map(md => (
          <button key={md.id} className={'ct-chip' + (mode === md.id ? ' on' : '')}
            disabled={busy} onClick={() => setMode(md.id)}>
            {md.icon} {t('rs.mode.' + md.id)}
          </button>
        ))}
        {busy ? <span className="pb-chip">{t('rs.busy')}</span> : null}
      </div>
      <ChatPanel
        open
        embedded
        suggest={suggest}
        channels={channels}
        activeChannelId={chat.activeChannelId}
        setActiveChannelId={chat.setActiveChannelId}
        setChannels={chat.setChannels}
        onOpenSettings={onOpenSettings}
        buildContext={chat.buildContext}
        messages={chat.messages}
        setMessages={chat.setMessages}
        inject={inject}
        agentEnv={agentEnv}
        agentCfg={agentCfg}
        onAgentApproval={onAgentApproval}
        onBusyChange={onBusyChange}
        scopeKey={scopeKey}
        sessions={chat.briefs}
        activeSessionId={chat.activeId}
        persistFailed={chat.persistFailed}
        onNewSession={chat.onStart}
        onSwitchSession={chat.onSwitch}
        onDeleteSession={chat.onDelete}
        onForkSession={chat.onFork}
      />
    </div>
  );
}
