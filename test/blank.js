'use strict';
/**
 * 填空题自动作答测试（改动1）：
 *   1) 混合整卷（选择题 + 填空题）里，填空题文本框被正确填入答案文本；
 *   2) 选择题仍能照常点中（证明 choice 与 blank 两条游标互不干扰）；
 *   3) 一题多空时，答案按顿号/分号拆开，逐个填入对应文本框；
 *   4) essay 式（一题一个 textarea，题干多个空）：多空答案拼进同一个框，用分号连接。
 */
const assert = require('assert');
const { launchBrowser, closeBrowser, ensureActions } = require('../src/browser');

const BASE = 'http://127.0.0.1:7788/test-site/';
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
  const handle = await launchBrowser(cfg());
  try {
    const page = handle.context.pages()[0] || (await handle.context.newPage());

    // ---- 1. 混合整卷：1 道选择 + 2 道填空 ----
    await page.goto(BASE + 'paper-mixed.html', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);
    await ensureActions(page);

    const choice = { label: 'A', text: '北京' };
    const answers = [
      { index: 1, type: 'choice', multi: false, answer: 'A', answerText: '北京', options: [choice, { label: 'B', text: '上海' }, { label: 'C', text: '广州' }, { label: 'D', text: '深圳' }] },
      { index: 6, type: 'blank', answer: '12', answerText: '12' },
      { index: 10, type: 'blank', answer: '米', answerText: '米' },
    ];

    const res = await page.evaluate((list) => globalThis.__quizActions.clickInPage(list), answers);
    const vals = await page.evaluate(() => ({
      q1: document.querySelector('input[name=q1]:checked') && document.querySelector('input[name=q1]:checked').value,
      q6: document.querySelector('input[name=q6]') && document.querySelector('input[name=q6]').value,
      q10: document.querySelector('input[name=q10]') && document.querySelector('input[name=q10]').value,
    }));

    check('填空 q6 已填入 "12"', vals.q6 === '12', String(vals.q6));
    check('填空 q10 已填入 "米"', vals.q10 === '米', String(vals.q10));
    check('选择 q1 仍能点中 A', vals.q1 === 'A', String(vals.q1));
    check('两道填空结果 how=blank-filled', res.filter((r) => r.how === 'blank-filled').length === 2, JSON.stringify(res.map((r) => r.how)));
    check('填空题结果 clicked=true', res.filter((r) => r.how === 'blank-filled').every((r) => r.clicked));

    // ---- 2. 一题多空：顿号/分号拆分 ----
    await page.setContent(
      '<div class="question"><div class="q-head">填空</div>'
      + '<div class="stem">牛顿第一定律又称 <input type="text" name="b1" placeholder="空1"> 定律；力的国际单位是 <input type="text" name="b2" placeholder="空2">。</div>'
      + '</div>',
      { waitUntil: 'domcontentloaded' }
    );
    await page.waitForTimeout(200);
    await ensureActions(page);

    const res2 = await page.evaluate(
      (list) => globalThis.__quizActions.clickInPage(list),
      [{ index: 1, type: 'blank', answer: '惯性；牛顿', answerText: '惯性；牛顿' }]
    );
    const vals2 = await page.evaluate(() => ({
      b1: document.querySelector('input[name=b1]').value,
      b2: document.querySelector('input[name=b2]').value,
    }));
    check('多空第 1 空填入 "惯性"', vals2.b1 === '惯性', String(vals2.b1));
    check('多空第 2 空填入 "牛顿"', vals2.b2 === '牛顿', String(vals2.b2));
    check('多空结果 how=blank-filled 且 clicked', res2[0].how === 'blank-filled' && res2[0].clicked, JSON.stringify(res2[0]));

    // ---- 3. essay 式：一题一个 textarea，多空答案拼进同一个框（Canvas essay 结构）----
    await page.setContent(
      '<div class="display_question question" id="question_344525">'
      + '<div class="question_text">（填空题）循环的效率分别为 η1=____________；η2=____________；η3=____________。</div>'
      + '<textarea name="question_344525"></textarea>'
      + '</div>',
      { waitUntil: 'domcontentloaded' }
    );
    await page.waitForTimeout(200);
    await ensureActions(page);

    const res3 = await page.evaluate(
      (list) => globalThis.__quizActions.clickInPage(list),
      [{ index: 1, type: 'blank', answer: '2/3、1/3、1/2', answerText: '2/3、1/3、1/2' }]
    );
    const val3 = await page.evaluate(() => document.querySelector('textarea[name="question_344525"]').value);
    check('essay 多空拼入同一 textarea（分号连接）', val3 === '2/3；1/3；1/2', String(val3));
    check('essay 结果 how=blank-filled 且 clicked', res3[0].how === 'blank-filled' && res3[0].clicked, JSON.stringify(res3[0]));
  } finally {
    await closeBrowser(handle);
  }

  console.log(`\n填空题自动作答测试：${passed} 通过，0 失败\n`);
})().catch((e) => {
  console.error('\n✗ 测试失败：', e.message);
  process.exit(1);
});
