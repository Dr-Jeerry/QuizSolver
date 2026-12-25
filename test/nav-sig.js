'use strict';
/**
 * 翻页判定回归测试：验证修复「questionSignature slice(0,400) 假阴性」+ 新增 currentQuestionNo。
 * 旧 bug：指纹只截取页头 400 字符，题干在 400 字符之后 → 翻页后指纹不变 → 误判「没翻页」。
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

// 页头 500 字符稳定文本（标题/导航），之后才是题干 —— 旧代码只截前 400 字符，抓不到题干
const HEADER = 'A'.repeat(500);
const pageHtml = (q) => `
<div class="page-header">${HEADER}</div>
<div class="answer-sheet">
  <div class="answer-sheet-item done"><div class="answer-sheet-item-text">6</div></div>
  <div class="answer-sheet-item current"><div class="answer-sheet-item-text">7</div></div>
  <div class="answer-sheet-item"><div class="answer-sheet-item-text">8</div></div>
</div>
<div class="question_text">${q}</div>`;

(async () => {
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.setContent(pageHtml('第一题的题干内容'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(200);
    await ensureActions(page);

    // 1) currentQuestionNo 读取答题卡 .current 题号
    const no = await page.evaluate(() => globalThis.__quizActions.currentQuestionNo());
    check('currentQuestionNo 返回 7', no === 7, 'no=' + no);

    // 2) 题干在 400 字符之后，改题干 → 指纹必须变化（旧代码这里会假阴性）
    const sig1 = await page.evaluate(() => globalThis.__quizActions.questionSignature());
    await page.evaluate(() => { document.querySelector('.question_text').textContent = '第二题的题干内容'; });
    await page.waitForTimeout(50);
    const sig2 = await page.evaluate(() => globalThis.__quizActions.questionSignature());
    check('改题干后指纹变化（修复 slice(0,400) 假阴性）', sig1 !== sig2, sig1 + ' vs ' + sig2);

    // 3) 作答区变化不影响指纹（选中/填入不会误判成翻页）
    const sig3 = await page.evaluate(() => globalThis.__quizActions.questionSignature());
    await page.evaluate(() => {
      const inp = document.createElement('input'); inp.type = 'text'; inp.value = '我的作答';
      document.body.appendChild(inp);
    });
    await page.waitForTimeout(50);
    const sig4 = await page.evaluate(() => globalThis.__quizActions.questionSignature());
    check('填入答案不改变指纹', sig3 === sig4, sig3 + ' vs ' + sig4);

    // 4) 倒计时变化不影响指纹
    await page.evaluate(() => {
      const t = document.createElement('div'); t.className = 'timer'; t.textContent = '09:59';
      document.body.appendChild(t);
    });
    await page.waitForTimeout(50);
    const sig5 = await page.evaluate(() => globalThis.__quizActions.questionSignature());
    await page.evaluate(() => { document.querySelector('.timer').textContent = '09:58'; });
    await page.waitForTimeout(50);
    const sig6 = await page.evaluate(() => globalThis.__quizActions.questionSignature());
    check('倒计时变化不改变指纹', sig5 === sig6, sig5 + ' vs ' + sig6);
  } finally {
    await closeBrowser(handle);
  }
  console.log(`\n翻页判定测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
