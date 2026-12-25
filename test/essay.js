'use strict';
/**
 * 大题（解答题）功能测试：
 *   1) normalizeQuestions 能识别并保留 essay 类型（与 blank/choice 并存）；
 *   2) 自动作答：essay 的整段解答（含解题过程、多行）填入 textarea，且不当作选择题去点选；
 *   3) 无 textarea 时返回 essay-no-input（不误填）。
 */
const assert = require('assert');
const { launchBrowser, closeBrowser, ensureActions } = require('../src/browser');
const { normalizeQuestions } = require('../src/llm');

let passed = 0;
const check = (name, cond, extra) => {
  if (!cond) throw new Error('断言失败：' + name + (extra ? ' —— ' + extra : ''));
  passed++;
  console.log('  ✓ ' + name);
};

function cfg() {
  return {
    baseURL: 'http://127.0.0.1:1/v1',
    apiKey: 'mock',
    model: 'mock',
    visionModel: '',
    temperature: 0.2,
    maxTokens: 800,
    timeoutMs: 5000,
    headless: true,
    browserChannel: 'msedge',
    userDataDir: '',
    autoClick: true,
    autoSubmit: false,
    waitAfterLoadMs: 200,
    maxScreenshotHeight: 6000,
    port: 0,
  };
}

(async () => {
  // ---- 1. normalizeQuestions 类型判定 ----
  const nq = normalizeQuestions([
    { stem: '求 f(x)=x² 在 [0,1] 上的定积分。', type: 'essay', answer: '1/3', options: [] },
    { stem: '中国的首都是？', type: 'choice', answer: 'A', options: [{ label: 'A', text: '北京' }, { label: 'B', text: '上海' }] },
    { stem: '牛顿第一定律又称____定律。', type: 'blank', answer: '惯性', options: [] },
  ]);
  check('essay 类型保留', nq.some((q) => q.type === 'essay'));
  check('blank 类型保留', nq.some((q) => q.type === 'blank'));
  check('choice 类型保留', nq.some((q) => q.type === 'choice'));
  check('essay 无 options 仍通过 filter', nq.find((q) => q.type === 'essay').options.length === 0);

  // ---- 2. essay 自动作答：整段解答填入 textarea ----
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());
    await page.setContent(
      '<div class="display_question question" id="question_1">'
      + '<div class="question_text">（10分）求函数 f(x)=x² 在 [0,1] 上的定积分。</div>'
      + '<textarea name="question_1"></textarea>'
      + '</div>',
      { waitUntil: 'domcontentloaded' }
    );
    await page.waitForTimeout(200);
    await ensureActions(page);

    const solution = '∫₀¹ x² dx = x³/3 |₀¹ = 1/3\n所以定积分为 1/3。';
    const res = await page.evaluate(
      (list) => globalThis.__quizActions.clickInPage(list),
      [{ index: 1, type: 'essay', answer: solution, answerText: solution, options: [] }]
    );
    const val = await page.evaluate(() => document.querySelector('textarea[name="question_1"]').value);

    check('大题解答填入 textarea', val === solution, JSON.stringify(val));
    check('essay 结果 how=essay-filled 且 clicked', res[0].how === 'essay-filled' && res[0].clicked, JSON.stringify(res[0]));
    check('essay 结果不产生选项点选', res[0].labels.length === 0 && res[0].wantLabels.length === 0);

    // ---- 3. 无 textarea 时返回 essay-no-input ----
    await page.setContent(
      '<div class="display_question question" id="question_2"><div class="question_text">证明题。</div></div>',
      { waitUntil: 'domcontentloaded' }
    );
    await page.waitForTimeout(200);
    await ensureActions(page);
    const res2 = await page.evaluate(
      (list) => globalThis.__quizActions.clickInPage(list),
      [{ index: 1, type: 'essay', answer: '略', answerText: '略', options: [] }]
    );
    check('无输入框时 how=essay-no-input 且 clicked=false', res2[0].how === 'essay-no-input' && !res2[0].clicked, JSON.stringify(res2[0]));
  } finally {
    await closeBrowser(handle);
  }

  console.log(`\n大题（解答题）测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
