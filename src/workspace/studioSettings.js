/* PaperLite · 研究工作台设置（localStorage，模式同 agentSettings：读时钳制、损坏回退） */

const KEY = 'paperlite.studioSettings.v1';
import { WEB_PROVIDERS } from './litSearch.js';

const DFLT = {
  // 网页搜索是可选能力：不配就只有学术 API（免 key）。key 只存本机 localStorage，
  // 发请求时才随调用带给对应服务——README 里要如实写这一点
  webSearch: { provider: 'tavily', apiKey: '', endpoint: '' },
  autoPipeline: false,   // 提纲检查点默认暂停；勾上后六阶段一口气跑完
};

export function loadStudioSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (!raw || typeof raw !== 'object') return clone(DFLT);
    const ws = raw.webSearch && typeof raw.webSearch === 'object' ? raw.webSearch : {};
    return {
      webSearch: {
        provider: WEB_PROVIDERS.includes(ws.provider) ? ws.provider : DFLT.webSearch.provider,
        apiKey: typeof ws.apiKey === 'string' ? ws.apiKey.slice(0, 400) : '',
        endpoint: typeof ws.endpoint === 'string' ? ws.endpoint.slice(0, 400) : '',
      },
      autoPipeline: raw.autoPipeline === true,
    };
  } catch (e) { return clone(DFLT); }
}

export function saveStudioSettings(cfg) {
  try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) { /* 存不下就下次回默认 */ }
}

function clone(o) { return JSON.parse(JSON.stringify(o)); }
