/* PaperLite · 工作台研究对话：模式切换条 + 会话历史条 + 嵌入的 ChatPanel
 *
 * 会话管理做成显式的一条（新建/切换/删除），不再藏在面板标题栏的小 🗂 后面：
 * 研究对话一条线谈好几天，切回上一条思路是高频动作。数据本身一直是隔离的——
 * 每条会话各自落 IndexedDB（studio:<项目>/<会话id>），切换整体换装，编辑器
 * 聊天在另一个 key 下互不可见；上限 16 条、按最近使用淘汰（useChatSessions）。
 */
import { useMemo, useState } from 'react';
import { showConfirm } from '../../dialogs.js';
import ChatPanel from '../ChatPanel.jsx';
import { useT } from '../../useI18n.js';

export default function StudioChat({ mode, setMode, channels, chat, agentEnv, agentCfg, onAgentApproval, onOpenSettings, inject, busy, onBusyChange, scopeKey }) {
  const t = useT();
  const [chatBusy, setChatBusy] = useState(false);
  const modes = [
    { id: 'idea', icon: '💡' }, { id: 'experiment', icon: '🧪' }, { id: 'write', icon: '📝' },
  ];
  const suggest = useMemo(() => {
    const key = mode === 'experiment' ? 'exp' : mode === 'write' ? 'write' : 'idea';
    return [t('rs.sug.' + key + '1'), t('rs.sug.' + key + '2'), t('rs.sug.' + key + '3')];
  }, [mode, t]);
  const locked = busy || chatBusy;

  async function removeSession(id) {
    const ok = await showConfirm(t('chat.deleteSessionConfirm'));
    if (!ok) return;
    chat.onDelete(id);
  }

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

      {/* 会话历史条：新建 / 切换 / 删除。流式或流水线运行期间锁住——
          流式正往活动会话写，此刻切换等于把回答写进另一条会话 */}
      <div className="rs-sessions">
        <button className="rs-sess-new" title={t('chat.newSession')} disabled={locked}
          onClick={() => chat.onStart && chat.onStart()}>＋</button>
        <div className="rs-sess-list">
          {(chat.briefs || []).map(b => (
            <span key={b.id} className={'rs-sess' + (b.id === chat.activeId ? ' on' : '')}>
              <button className="rs-sess-t" disabled={locked} title={b.title}
                onClick={() => chat.onSwitch(b.id)}>
                {b.title || t('rs.sessUntitled')}
              </button>
              <button className="rs-sess-x" disabled={locked} title={t('chat.deleteSession')}
                onClick={() => removeSession(b.id)}>✕</button>
            </span>
          ))}
          {!(chat.briefs || []).length && <span className="rs-sess-empty">{t('rs.sessEmpty')}</span>}
        </div>
        <span className="rs-sess-hint" title={t('rs.sessHintTip')}>{t('rs.sessHint')}</span>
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
        onBusyChange={v => { setChatBusy(v); if (onBusyChange) onBusyChange(v); }}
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
