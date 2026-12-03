/* PaperLite · 研究工作台 PDF 文本抽取（浏览器侧编排）
 *
 * 为什么放 src/workspace/ 而不是 components/：test/pdfHardening.mjs 钉死了
 * App.jsx 与 src/components/ 下所有 getDocument 调用点必须走 pdfOptions 且
 * 数量固定——知识库抽取是第三个调用方，放在那里就得改那条测试的清单；
 * 放在这里，调用点契约保持「渲染两处、各走各的」不变。
 *
 * 复用 src/pdf.js 的 loadPdfLibrary/pdfOptions（worker 同源、CSP 兼容）；
 * 抽完必须 task.destroy()——每个任务各持一个 worker，不还就泄漏。
 * 文本行/块的纯逻辑在 kbExtract.js，这里只管逐页喂数据。
 */
import { loadPdfLibrary, pdfOptions } from '../pdf.js';

export const KB_PDF_MAX_PAGES = 300;

/**
 * @param data Uint8Array | ArrayBuffer  PDF 字节
 * @param onPassword (cb) => void  可选；加密 PDF 的取密码回调（同步地把密码交给 cb）
 * @returns [{page, items:[{str, hasEOL}]}]  每页的原始片段，交给 kbExtract.pdfPagesToChunks
 * 超过 KB_PDF_MAX_PAGES 的页只计数不抽取（页数上限与 PDF 阅读器的索引口径一致）。
 */
export async function extractPdfPages(data, { signal, onPassword } = {}) {
  const lib = await loadPdfLibrary();
  const task = lib.getDocument(pdfOptions({ data, onPassword }));
  const doc = await task.promise;
  const pages = [];
  try {
    const total = doc.numPages;
    const max = Math.min(total, KB_PDF_MAX_PAGES);
    for (let i = 1; i <= max; i++) {
      if (signal && signal.aborted) throw new Error('cancelled');
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      pages.push({ page: i, items: (tc.items || []).filter(it => it && typeof it.str === 'string') });
      // 逐页让出主线程：百页级文献一次性抽完会把输入卡死几秒
      if (i % 8 === 0) await new Promise(r => setTimeout(r, 0));
    }
    return { pages, numPages: total, truncated: total > max };
  } finally {
    task.destroy();
  }
}
