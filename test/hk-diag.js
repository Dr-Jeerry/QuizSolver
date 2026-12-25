'use strict';
/**
 * 好课平台诊断：加载真实保存的 HTML，验证 page-actions 各函数对真实 DOM 的识别结果。
 * 目的：找到「下一题」识别/点击失效的真正原因。
 */
const { launchBrowser, closeBrowser, ensureActions } = require('../src/browser');
const path = require('path');

function cfg() {
  return {
    baseURL: 'http://127.0.0.1:1/v1', apiKey: 'mock', model: 'mock', visionModel: '',
    temperature: 0.2, maxTokens: 800, timeoutMs: 30000, headless: true,
    browserChannel: 'msedge', userDataDir: '', autoClick: true, autoSubmit: false,
    waitAfterLoadMs: 500, maxScreenshotHeight: 6000, port: 0,
  };
}

const HTML_PATH = 'D:\\code\\claudefold\\quizsolver\\同济大学-好课平台.html';

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.goto('file:///' + HTML_PATH.replace(/\\/g, '/'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(800);

    const domFacts = await page.evaluate(() => {
      const q = (s) => document.querySelectorAll(s);
      const buttons = Array.from(q('button')).map((b) => ({
        cls: b.className, text: (b.innerText || '').replace(/\s+/g, ' ').trim(),
        disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
        visible: !!(b.offsetWidth || b.offsetHeight),
      }));
      const items = Array.from(q('.answer-sheet-item')).map((it) => ({
        cls: it.className, text: (it.textContent || '').replace(/\s+/g, '').trim(),
      }));
      return {
        buttonCount: buttons.length,
        buttons,
        answerSheetItemCount: items.length,
        answerSheetItems: items,
        currentItem: (document.querySelector('.answer-sheet-item.current') || {}).textContent,
      };
    });
    console.log('=== DOM 事实 ===');
    console.log('按钮数:', domFacts.buttonCount);
    for (const b of domFacts.buttons) console.log('  按钮:', JSON.stringify(b));
    console.log('答题卡 item 数:', domFacts.answerSheetItemCount);
    for (const it of domFacts.answerSheetItems.slice(0, 20)) console.log('  item:', JSON.stringify(it));
    console.log('current item 文本:', JSON.stringify(domFacts.currentItem));

    await ensureActions(page);

    const r = await page.evaluate(() => {
      const A = globalThis.__quizActions;
      return {
        currentQuestionNo: A.currentQuestionNo(),
        questionSignature: A.questionSignature(),
        collectClickable: A.collectClickable().map((c) => ({ kind: c.kind, text: c.text, disabled: c.disabled })),
        locateNext: A.locateNext({ allowSubmit: false, targetNo: 8 }),
      };
    });
    console.log('\n=== page-actions 结果 ===');
    console.log('currentQuestionNo =', r.currentQuestionNo);
    console.log('questionSignature =', r.questionSignature);
    console.log('collectClickable 候选:');
    for (const c of r.collectClickable) console.log('  ', JSON.stringify(c));
    console.log('locateNext =', JSON.stringify(r.locateNext));
  } finally {
    await closeBrowser(handle);
  }
})().catch((e) => {
  console.error('\n✗ 诊断失败：', e.message);
  process.exit(1);
});
