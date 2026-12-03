/* PaperLite · 初稿流水线编排（六阶段，每阶段一轮 runAgentLoop）
 *
 * 为什么不做成一个带 6 步 plan 的超大 agent 轮次：每阶段的系统提示、交付物、
 * 完成判定都不同，合在一轮里「模型自己走完六步」意味着中途不可控——提纲错了
 * 后面全错。编排层在每次 runAgentLoop 之间校验交付物（真实文件、真实检查），
 * 提纲后默认插一个用户检查点；每阶段状态落 studio.json，失败可单阶段重跑。
 *
 * plan:false：阶段目标本身就是计划，再让模型先写一份 plan 是双重开销；
 * approval 由调用方透传（工作台语境下通常 'auto'，写白名单已在执行器层兜住）。
 * 纯逻辑：channel/execute/readFile 全部注入，Node 用 mock SSE 可测。
 */
import * as ctx from '../context.js';
import { tr, getLang } from '../i18n.js';
import { runAgentLoop } from './agentRuntime.js';
import { STAGE_IDS } from './studioStore.js';

export const STAGES = [
  { id: 'outline', labelKey: 'rs.stage.outline', msgKey: 'rs.stageMsg.outline', deliverable: 'research/outline.md' },
  { id: 'lit', labelKey: 'rs.stage.lit', msgKey: 'rs.stageMsg.lit', deliverable: 'draft/references.bib' },
  { id: 'figs', labelKey: 'rs.stage.figs', msgKey: 'rs.stageMsg.figs', deliverable: 'research/figures.md' },
  { id: 'write', labelKey: 'rs.stage.write', msgKey: 'rs.stageMsg.write', deliverable: 'draft/main.tex' },
  { id: 'refine', labelKey: 'rs.stage.refine', msgKey: 'rs.stageMsg.refine', deliverable: 'research/annotations.md' },
  { id: 'compile', labelKey: 'rs.stage.compile', msgKey: 'rs.stageMsg.compile', deliverable: 'research/compile-report.md' },
];

export const stageDef = id => STAGES.find(s => s.id === id) || null;

/**
 * 交付物判定（真实文件、真实内容特征）。返回 null = 通过，否则 = 失败原因键。
 * @param readFile (path) => Promise<string|null>
 */
export async function checkDeliverable(id, readFile, { figs = true } = {}) {
  const def = stageDef(id);
  if (!def) return 'rs.badStage';
  const text = await readFile(def.deliverable);
  switch (id) {
    case 'outline': return (text && text.trim()) ? null : 'rs.deliverMissing';
    case 'lit': return (text && text.includes('@')) ? null : 'rs.deliverMissing';
    case 'figs': return figs ? ((text && text.trim()) ? null : 'rs.deliverMissing') : null;
    case 'write': return (text && /\\documentclass/.test(text)) ? null : 'rs.deliverMissing';
    case 'refine': return (text && text.trim()) ? null : 'rs.deliverMissing';
    case 'compile': return (text && text.trim()) ? null : 'rs.deliverMissing';
    default: return 'rs.badStage';
  }
}

/**
 * 跑一个阶段。@returns {ok, answer, usage, reason?}
 * @param opts {{
 *   id, channel, execute, readFile,
 *   brief,                 // 研究简报（元数据，见 useStudio.buildBrief）
 *   lang, numPolicy, figs,
 *   approval?, maxSteps?, keepResults?,
 *   signal?, onMessage?, onTask?,
 * }}
 */
export async function runStage(opts) {
  const L = getLang();
  const def = stageDef(opts.id);
  if (!def) return { ok: false, reason: 'rs.badStage' };
  const numPolicy = tr(L, opts.numPolicy === 'simulate' ? 'rs.numPolicy.simulate' : 'rs.numPolicy.pending');
  const system = tr(L, 'rs.pipelineSystem', { lang: opts.lang === 'zh' ? '中文' : 'English', numPolicy });
  const budget = ctx.inputBudget(opts.channel);
  const turn = [{ role: 'user', content: tr(L, 'rs.stagePrompt.' + opts.id) }];
  try {
    const r = await runAgentLoop({
      channel: opts.channel,
      messages: turn,
      system,
      docHeader: tr(L, 'rs.briefHeader'),
      doc: opts.brief || '',
      summaryHeader: '',
      budget,
      maxSteps: opts.maxSteps,
      keepResults: opts.keepResults,
      execute: opts.execute,
      approval: opts.approval || 'auto',
      plan: false,
      onTask: opts.onTask,
      // runAgentLoop 无条件调用 onUpdate：没有下游时给空函数而不是 undefined
      onUpdate: opts.onMessage ? list => opts.onMessage(opts.id, list) : () => {},
      signal: opts.signal,
    });
    // 流被掐断时 answer 是半截，交付物多半没落盘——如实判失败
    if (r.incomplete) return { ok: false, reason: 'rs.deliverMissing', answer: r.answer, usage: r.usage };
    const miss = await checkDeliverable(opts.id, opts.readFile, { figs: opts.figs !== false });
    if (miss) return { ok: false, reason: miss, answer: r.answer, usage: r.usage };
    return { ok: true, answer: r.answer, usage: r.usage };
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;   // 取消由编排层统一处理
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

/**
 * 顺序跑多阶段。
 * @param opts {{
 *   ids: string[],                 // 要跑的阶段（重跑单阶段传一个；续跑传剩余的）
 *   channel, execute, readFile,
 *   brief, spec,                   // spec = manifest（venue/evidenceMode/lang/numberPolicy/figs）
 *   approval?, maxSteps?, keepResults?,
 *   signal?,
 *   onStage (id, status, detail?),  // status: running | done | failed | checkpoint | aborted
 *   onMessage (stageId, messages)?,
 *   onTask (task)?,
 * }}
 * @returns {completed: string[], failed: {id, reason} | null, aborted: boolean}
 */
export async function runPipeline(opts) {
  const completed = [];
  for (let i = 0; i < opts.ids.length; i++) {
    const id = opts.ids[i];
    if (opts.signal && opts.signal.aborted) { opts.onStage && opts.onStage(id, 'aborted'); return { completed, failed: null, aborted: true }; }
    opts.onStage && opts.onStage(id, 'running');
    let r;
    try {
      r = await runStage({
        id, channel: opts.channel, execute: opts.execute, readFile: opts.readFile,
        brief: opts.brief, lang: opts.spec.lang, numPolicy: opts.spec.numberPolicy, figs: opts.spec.figs !== false,
        approval: opts.approval, maxSteps: opts.maxSteps, keepResults: opts.keepResults,
        signal: opts.signal, onMessage: opts.onMessage, onTask: opts.onTask,
      });
    } catch (e) {
      // AbortError：编排层不打断后续（调用方拿到 aborted 自己决定）
      opts.onStage && opts.onStage(id, 'aborted');
      return { completed, failed: null, aborted: true };
    }
    if (!r.ok) {
      opts.onStage && opts.onStage(id, 'failed', r.reason);
      return { completed, failed: { id, reason: r.reason }, aborted: false };
    }
    completed.push(id);
    opts.onStage && opts.onStage(id, 'done');
  }
  return { completed, failed: null, aborted: false };
}
