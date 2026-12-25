'use strict';
/**
 * 答题卡导航兜底测试：好课平台没有「下一题」按钮，用答题卡题号翻页。
 * 验证 advancePage / locateNext 在无「下一题」按钮时能点中「当前题号」后面的题号。
 */
const assert = require('assert');
const { launchBrowser, closeBrowser, ensureActions } = require('../src/browser');

let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

function cfg() {
  return {
    baseURL: 'http://127.0.0.1:1/v1', apiKey: 'mock', model: 'mock', visionModel: '',
    temperature: 0.2, maxTokens: 800, timeoutMs: 5000, headless: true,
    browserChannel: 'msedge', userDataDir: '', autoClick: true, autoSubmit: false,
    waitAfterLoadMs: 200, maxScreenshotHeight: 6000, port: 0,
  };
}

const SHEET_HTML = `
<div class="answer-sheet">
  <div class="answer-sheet-content-title">简答题（9题90分）</div>
  <div class="answer-sheet-content">
    <div class="answer-sheet-item done"><div class="answer-sheet-item-text">6</div></div>
    <div class="answer-sheet-item current"><div class="answer-sheet-item-text">7</div></div>
    <div class="answer-sheet-item"><div class="answer-sheet-item-text">8</div></div>
    <div class="answer-sheet-item"><div class="answer-sheet-item-text">9</div></div>
  </div>
</div>
<div class="question_text">（10分）当前第 7 题的题干内容。</div>`;

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.setContent(SHEET_HTML, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(200);

    // 给每个题号挂 click 监听，记录被点的是哪个
    await page.evaluate(() => {
      document.querySelectorAll('.answer-sheet-item').forEach((it) => {
        it.addEventListener('click', () => { it.dataset.clicked = it.querySelector('.answer-sheet-item-text').textContent; });
      });
    });

    await ensureActions(page);

    // 1) advancePage 走答题卡兜底
    const adv = await page.evaluate(() => globalThis.__quizActions.advancePage({}));
    console.log('  advancePage =', JSON.stringify(adv));
    check('advancePage 返回 clicked=true', adv.clicked === true, JSON.stringify(adv));
    check('advancePage kind=next', adv.kind === 'next', JSON.stringify(adv));
    check('advancePage 文本=答题卡8', adv.text === '答题卡8', JSON.stringify(adv));
    const clicked = await page.evaluate(() => document.querySelector('.answer-sheet-item[data-clicked]')?.dataset.clicked);
    check('点中的是题号 8', clicked === '8', 'clicked=' + clicked);

    // 2) locateNext 也走答题卡兜底
    const loc = await page.evaluate(() => globalThis.__quizActions.locateNext({}));
    console.log('  locateNext =', JSON.stringify(loc));
    check('locateNext found=true', loc.found === true, JSON.stringify(loc));
    check('locateNext kind=next', loc.kind === 'next', JSON.stringify(loc));
    check('locateNext 文本=答题卡8', loc.text === '答题卡8', JSON.stringify(loc));
    check('locateNext 返回坐标 point', loc.point && typeof loc.point.x === 'number', JSON.stringify(loc));
  } finally {
    await closeBrowser(handle);
  }
  console.log(`\n答题卡导航测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
