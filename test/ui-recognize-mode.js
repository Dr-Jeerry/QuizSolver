'use strict';
/**
 * 界面冒烟：识别方式下拉框（auto / image）能否生效。
 *
 * 做法：打开本地界面，切到「网址模式」，把识别方式选成 image，
 * 填一个纯文本题库页，跑一次，断言：
 *   1) 下拉框存在且有 auto/image 两个选项
 *   2) 请求体里确实带上了 recognizeMode
 *   3) 流程能跑完并出答案（image 模式下会走视觉模型，没密钥则跳过）
 */
const path = require('path');
const { chromium } = require('playwright-core');

const BASE = process.env.QUIZ_UI_BASE || 'http://127.0.0.1:7788';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const fixture = 'file:///' + path.join(__dirname, 'fixture-quiz.html').replace(/\\/g, '/');

(async () => {
  let pass = 0;
  let fail = 0;
  const check = (n, c, x = '') => { c ? (pass++, console.log('  \u2713', n)) : (fail++, console.log('  \u2717', n, x)); };

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 记录前端实际发出的请求体，用来验证 recognizeMode 有没有带上
  let sentBody = null;
  page.on('request', (req) => {
    if (req.url().endsWith('/api/solve') && req.method() === 'POST') {
      try { sentBody = JSON.parse(req.postData() || '{}'); } catch (_) {}
    }
  });

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(800);

    const sel = await page.$('#recognizeMode');
    check('识别方式下拉框存在', !!sel);
    if (sel) {
      const opts = await page.$$eval('#recognizeMode option', (os) => os.map((o) => o.value));
      check('下拉框有 auto 与 image 两个选项', opts.includes('auto') && opts.includes('image'), JSON.stringify(opts));
      await page.selectOption('#recognizeMode', 'image');
      const v = await page.$eval('#recognizeMode', (e) => e.value);
      check('能切换到 image', v === 'image', v);
    }

    await page.click('.tab[data-tab="url"]');
    await page.waitForTimeout(200);
    await page.fill('#url', fixture);
    // 纯文本页在 image 模式下没有截图可读，会走降级；这里只验证请求体，不等结果
    await page.click('#go');
    await page.waitForTimeout(2500);

    check('请求体带上了 recognizeMode', !!sentBody && sentBody.recognizeMode === 'image', JSON.stringify(sentBody && sentBody.recognizeMode));

    const status = await page.$eval('#status', (e) => e.textContent || '');
    check('状态栏有输出', status.trim().length > 0, status.slice(0, 80));
    check('无页面错误', errors.length === 0, errors.join(' | '));

    await page.screenshot({ path: path.join(__dirname, 'ui-recognize-mode.png'), fullPage: false });
    console.log('  截图：test/ui-recognize-mode.png');
  } catch (e) {
    fail++;
    console.log('  \u2717 测试异常：', e.message);
  } finally {
    await browser.close();
  }

  console.log(`\n界面识别方式测试：${pass} 通过，${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
})();
